import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

const APP_URI = 'ui://agy-account-usage/dashboard.html';
const SWITCH_TIMEOUT_MS = 3 * 60 * 1000;

function parseDataDirArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
    if (arg.startsWith('--data_dir=')) {
      return arg.slice('--data_dir='.length);
    }
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'agy-account-usage');
}

const DATA_DIR = parseDataDirArg(process.argv.slice(2));
const SNAPSHOTS_FILE = path.join(DATA_DIR, 'accounts.json');

function resolveAgyBin() {
  if (process.env.AGY_BIN && fsSync.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const candidate = path.join(localAppData, 'agy', 'bin', 'agy.exe');
    if (fsSync.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'agy';
}

const AGY_BIN = resolveAgyBin();

async function runAgy(args, timeoutMs = 20000) {
  try {
    const { stdout, stderr } = await execFileAsync(AGY_BIN, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (err) {
    return {
      ok: false,
      code: typeof err?.code === 'number' ? err.code : 1,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || 'Unknown error'),
    };
  }
}

let cachedAgyVersion = null;
async function getAgyVersion() {
  if (cachedAgyVersion) return cachedAgyVersion;
  const res = await runAgy(['--version'], 8000);
  if (res.ok && res.stdout.trim()) {
    cachedAgyVersion = res.stdout.trim().split(/\r?\n/)[0].trim();
  }
  return cachedAgyVersion;
}

function parseLoginStatus(rawOutput, exitOk) {
  const clean = (rawOutput || '').replace(/\r/g, '').trim();
  if (!exitOk && !/signed in as/i.test(clean)) {
    return {
      signedIn: false,
      email: null,
      authMethod: null,
      rawText: clean || 'Not signed in',
    };
  }

  const match = clean.match(/Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?/i);
  if (match) {
    return {
      signedIn: true,
      email: match[1].replace(/[.,;]+$/, ''),
      authMethod: match[2] ? match[2].trim() : 'Google Account',
      rawText: clean,
    };
  }

  if (exitOk && clean) {
    return {
      signedIn: true,
      email: clean,
      authMethod: 'Account',
      rawText: clean,
    };
  }

  return {
    signedIn: false,
    email: null,
    authMethod: null,
    rawText: clean || 'Not signed in',
  };
}

function extractJsonObject(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeGroups(rawGroups) {
  if (!Array.isArray(rawGroups)) return [];
  return rawGroups.map((group) => ({
    name: String(group?.name || 'Models'),
    description: group?.description ? String(group.description) : null,
    buckets: Array.isArray(group?.buckets)
      ? group.buckets.map((bucket) => {
          const frac =
            typeof bucket?.remaining_fraction === 'number' &&
            Number.isFinite(bucket.remaining_fraction)
              ? Math.max(0, Math.min(1, bucket.remaining_fraction))
              : null;
          return {
            id: String(bucket?.id || bucket?.name || 'bucket'),
            name: String(bucket?.name || 'Limit'),
            description: bucket?.description ? String(bucket.description) : null,
            window: bucket?.window ? String(bucket.window) : 'unknown',
            remainingFraction: frac,
            resetTime: bucket?.reset_time ? String(bucket.reset_time) : null,
          };
        })
      : [],
  }));
}

async function fetchActiveStatusAndUsage() {
  // Run version, login status, and usage in parallel to cut CLI wall time in half.
  const [version, statusRes, usageRes] = await Promise.all([
    getAgyVersion(),
    runAgy(['login', '--status'], 12000),
    runAgy(['usage', '--json'], 25000),
  ]);

  const statusCombined = [statusRes.stdout, statusRes.stderr].filter(Boolean).join('\n');
  const login = parseLoginStatus(statusCombined, statusRes.ok);
  const checkedAt = new Date().toISOString();

  if (!login.signedIn) {
    return {
      agyVersion: version,
      checkedAt,
      signedIn: false,
      email: null,
      authMethod: null,
      statusText: login.rawText,
      usageOk: false,
      usageError: null,
      usageDescription: null,
      rawSummary: null,
      groups: [],
    };
  }

  const parsed = extractJsonObject(usageRes.stdout);

  if (!usageRes.ok && !parsed) {
    return {
      agyVersion: version,
      checkedAt,
      signedIn: true,
      email: login.email,
      authMethod: login.authMethod,
      statusText: login.rawText,
      usageOk: false,
      usageError: (usageRes.stderr || usageRes.stdout || 'Failed to read agy usage').trim(),
      usageDescription: null,
      rawSummary: null,
      groups: [],
    };
  }

  const commandData = parsed?.command?.data || parsed?.data || null;
  const groups = normalizeGroups(commandData?.groups);
  const usageDescription = commandData?.description ? String(commandData.description) : null;
  const rawSummary = parsed?.response ? String(parsed.response).trim() : null;
  const statusOk = !parsed?.status || String(parsed.status).toUpperCase() === 'SUCCESS';

  return {
    agyVersion: version,
    checkedAt,
    signedIn: true,
    email: login.email,
    authMethod: login.authMethod,
    statusText: login.rawText,
    usageOk: statusOk,
    usageError: statusOk
      ? null
      : String(parsed?.error || parsed?.response || usageRes.stderr || 'Usage unavailable').trim(),
    usageDescription,
    rawSummary,
    groups,
  };
}

// Local store holds ONLY non-sensitive display metadata (email, nickname, last-seen % and reset timestamps).
// NEVER stores OAuth tokens, cookies, passwords, or keyring material.
async function readStore() {
  try {
    const raw = await fs.readFile(SNAPSHOTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.accounts && typeof parsed.accounts === 'object') {
      return { version: 1, accounts: parsed.accounts };
    }
  } catch {
    // Missing or unreadable file starts clean
  }
  return { version: 1, accounts: {} };
}

async function writeStore(store) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmpPath = `${SNAPSHOTS_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(store, null, 2), 'utf8');
  await fs.rename(tmpPath, SNAPSHOTS_FILE);
}

async function saveActiveSnapshot(activeInfo) {
  const store = await readStore();
  if (activeInfo.signedIn && activeInfo.email) {
    const key = activeInfo.email.toLowerCase();
    const existing = store.accounts[key] || {};
    store.accounts[key] = {
      email: activeInfo.email,
      label: typeof existing.label === 'string' ? existing.label : '',
      authMethod: activeInfo.authMethod || existing.authMethod || 'Google Account',
      checkedAt: activeInfo.checkedAt,
      usageOk: activeInfo.usageOk,
      usageError: activeInfo.usageError,
      usageDescription: activeInfo.usageDescription || existing.usageDescription || null,
      rawSummary: activeInfo.rawSummary || existing.rawSummary || null,
      groups: activeInfo.groups.length > 0 ? activeInfo.groups : existing.groups || [],
    };
    await writeStore(store);
  }
  return store;
}

function sortAccounts(accountsMap, activeEmail) {
  const activeKey = activeEmail ? activeEmail.toLowerCase() : null;
  return Object.values(accountsMap)
    .filter((entry) => entry && entry.email)
    .map((entry) => ({
      ...entry,
      isActive: activeKey !== null && entry.email.toLowerCase() === activeKey,
    }))
    .sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return String(b.checkedAt || '').localeCompare(String(a.checkedAt || ''));
    });
}

let lastActiveState = null;
let lastRefreshedAtMs = 0;
let inFlightRefresh = null;
const CACHE_FRESH_MS = 15_000;

function runDeduplicatedRefresh() {
  if (!inFlightRefresh) {
    inFlightRefresh = (async () => {
      try {
        const active = await fetchActiveStatusAndUsage();
        lastActiveState = active;
        lastRefreshedAtMs = Date.now();
        const store = await saveActiveSnapshot(active);
        return { active, store };
      } finally {
        inFlightRefresh = null;
      }
    })();
  }
  return inFlightRefresh;
}

function buildFallbackActiveFromStore(store) {
  const sorted = sortAccounts(store.accounts, null);
  const latest = sorted[0];
  if (!latest) {
    return {
      agyVersion: cachedAgyVersion,
      checkedAt: new Date().toISOString(),
      signedIn: false,
      email: null,
      authMethod: null,
      statusText: 'Loading...',
      usageOk: false,
      usageError: null,
      usageDescription: null,
      rawSummary: null,
      groups: [],
    };
  }
  return {
    agyVersion: cachedAgyVersion,
    checkedAt: latest.checkedAt,
    signedIn: true,
    email: latest.email,
    authMethod: latest.authMethod || 'Google OAuth',
    statusText: `Cached: ${latest.email}`,
    usageOk: latest.usageOk ?? true,
    usageError: latest.usageError || null,
    usageDescription: latest.usageDescription || null,
    rawSummary: latest.rawSummary || null,
    groups: latest.groups || [],
  };
}

let activeSwitchProcess = null;
let activeSwitchTimer = null;
let switchJob = {
  id: 0,
  status: 'idle', // idle | logging_out | waiting_browser | refreshing | completed | failed | cancelled
  mode: null,
  startedAt: null,
  updatedAt: null,
  authUrl: null,
  previousEmail: null,
  targetEmail: null,
  newEmail: null,
  message: '',
};

function clearSwitchHandles() {
  if (activeSwitchTimer) {
    clearTimeout(activeSwitchTimer);
    activeSwitchTimer = null;
  }
  activeSwitchProcess = null;
}

function cancelPendingSwitch(reason = 'ยกเลิกการสลับบัญชีแล้ว') {
  const proc = activeSwitchProcess;
  clearSwitchHandles();
  if (proc && !proc.killed) {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }
  if (
    switchJob.status === 'logging_out' ||
    switchJob.status === 'waiting_browser' ||
    switchJob.status === 'refreshing'
  ) {
    switchJob = {
      ...switchJob,
      status: 'cancelled',
      updatedAt: new Date().toISOString(),
      message: reason,
    };
  }
}

process.on('exit', () => {
  if (activeSwitchProcess && !activeSwitchProcess.killed) {
    try {
      activeSwitchProcess.kill();
    } catch {
      // ignore
    }
  }
});

function extractFirstUrl(text) {
  const match = String(text || '').match(/https:\/\/[^\s"'<>]+/i);
  if (!match) return null;
  return match[0].replace(/[.,;)\]]+$/, '');
}

async function buildDashboardPayload({ refresh = true, instant = false } = {}) {
  let active = lastActiveState;
  let store;
  let needsBackgroundRefresh = false;

  if (instant && !refresh) {
    store = await readStore();
    const isStale = !active || Date.now() - lastRefreshedAtMs > CACHE_FRESH_MS;
    if (!active) {
      active = buildFallbackActiveFromStore(store);
    }
    if (isStale) {
      needsBackgroundRefresh = true;
      // Kick off pre-warm in background so UI's follow-up refresh attaches to the same promise.
      void runDeduplicatedRefresh().catch(() => {});
    }
  } else if (refresh || !active) {
    const res = await runDeduplicatedRefresh();
    active = res.active;
    store = res.store;
  } else {
    store = await readStore();
  }

  const accounts = sortAccounts(store.accounts, active.signedIn ? active.email : null);
  const activeSnapshot =
    active.signedIn && active.email ? accounts.find((a) => a.isActive) || null : null;

  return {
    serverTime: new Date().toISOString(),
    agyVersion: active.agyVersion || cachedAgyVersion,
    dataFile: SNAPSHOTS_FILE,
    needsBackgroundRefresh,
    active: {
      signedIn: active.signedIn,
      email: active.email,
      label: activeSnapshot?.label || '',
      authMethod: active.authMethod,
      statusText: active.statusText,
      checkedAt: active.checkedAt,
      usageOk: active.usageOk,
      usageError: active.usageError,
      usageDescription: active.usageDescription,
      rawSummary: active.rawSummary,
      groups: active.groups,
    },
    accounts,
    switchJob: { ...switchJob },
  };
}

function formatTextSummary(payload) {
  const lines = [];
  if (!payload.active.signedIn) {
    lines.push('Antigravity CLI: ยังไม่ได้ล็อกอิน (Signed out)');
  } else {
    const labelPart = payload.active.label ? ` [${payload.active.label}]` : '';
    lines.push(
      `Active account: ${payload.active.email}${labelPart} (${payload.active.authMethod || 'Google OAuth'})`,
    );
    if (payload.active.groups.length > 0) {
      for (const group of payload.active.groups) {
        for (const bucket of group.buckets) {
          const pct =
            bucket.remainingFraction !== null
              ? `${Math.round(bucket.remainingFraction * 100)}%`
              : 'N/A';
          const reset = bucket.resetTime ? ` (resets ${bucket.resetTime})` : '';
          lines.push(`- ${group.name} / ${bucket.name}: ${pct}${reset}`);
        }
      }
    } else if (payload.active.usageError) {
      lines.push(`- Usage info: ${payload.active.usageError}`);
    }
  }
  lines.push(`Tracked local snapshots (no tokens stored): ${payload.accounts.length} account(s).`);
  return lines.join('\n');
}

async function startOfficialSwitchFlow(mode = 'switch', targetEmail = null) {
  if (
    switchJob.status === 'logging_out' ||
    switchJob.status === 'waiting_browser' ||
    switchJob.status === 'refreshing'
  ) {
    return await buildDashboardPayload({ refresh: false });
  }

  const jobId = switchJob.id + 1;
  const now = new Date().toISOString();
  const previousEmail = lastActiveState?.signedIn ? lastActiveState.email : null;
  const cleanTarget = targetEmail ? String(targetEmail).trim() : null;

  switchJob = {
    id: jobId,
    status: mode === 'switch' ? 'logging_out' : 'waiting_browser',
    mode,
    startedAt: now,
    updatedAt: now,
    authUrl: null,
    previousEmail,
    targetEmail: cleanTarget,
    newEmail: null,
    message:
      mode === 'switch'
        ? 'กำลังออกจากระบบผ่านคำสั่งทางการ agy logout...'
        : 'กำลังเปิดหน้าล็อกอิน Google ผ่านคำสั่งทางการ agy login...',
  };

  if (mode === 'switch') {
    const logoutRes = await runAgy(['logout'], 15000);
    if (!logoutRes.ok) {
      switchJob = {
        ...switchJob,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        message: `คำสั่ง agy logout ไม่สำเร็จ: ${(logoutRes.stderr || logoutRes.stdout).trim()}`,
      };
      return await buildDashboardPayload({ refresh: false });
    }
  }

  switchJob = {
    ...switchJob,
    status: 'waiting_browser',
    updatedAt: new Date().toISOString(),
    message:
      'เปิดหน้าล็อกอิน Google ทางการในเบราว์เซอร์แล้ว กรุณาเลือกบัญชีและยืนยันสิทธิ์ให้เสร็จสิ้น...',
  };

  let outputBuffer = '';
  const child = spawn(AGY_BIN, ['login'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  activeSwitchProcess = child;

  const inspectChunk = (chunk) => {
    const text = String(chunk || '');
    outputBuffer = (outputBuffer + text).slice(-4000);
    if (!switchJob.authUrl) {
      const url = extractFirstUrl(outputBuffer);
      if (url) {
        switchJob = {
          ...switchJob,
          authUrl: url,
          updatedAt: new Date().toISOString(),
        };
      }
    }
  };

  child.stdout?.on('data', inspectChunk);
  child.stderr?.on('data', inspectChunk);

  activeSwitchTimer = setTimeout(() => {
    if (switchJob.id === jobId && switchJob.status === 'waiting_browser') {
      cancelPendingSwitch('หมดเวลารอล็อกอิน (3 นาที) หากต้องการเปลี่ยนบัญชีให้กดเริ่มใหม่อีกครั้ง');
      switchJob = {
        ...switchJob,
        status: 'failed',
        updatedAt: new Date().toISOString(),
      };
    }
  }, SWITCH_TIMEOUT_MS);

  child.on('error', (err) => {
    if (switchJob.id !== jobId) return;
    clearSwitchHandles();
    switchJob = {
      ...switchJob,
      status: 'failed',
      updatedAt: new Date().toISOString(),
      message: `ไม่สามารถรันคำสั่ง agy login ได้: ${err.message}`,
    };
  });

  child.on('close', async (code) => {
    if (switchJob.id !== jobId) return;
    const wasCancelled = switchJob.status === 'cancelled';
    clearSwitchHandles();
    if (wasCancelled) return;

    if (code === 0) {
      switchJob = {
        ...switchJob,
        status: 'refreshing',
        updatedAt: new Date().toISOString(),
        message: 'ยืนยันตัวตนสำเร็จ! กำลังดึงข้อมูล Usage ของบัญชีใหม่...',
      };
      try {
        const refreshed = await buildDashboardPayload({ refresh: true });
        if (switchJob.id !== jobId) return;
        switchJob = {
          ...switchJob,
          status: 'completed',
          updatedAt: new Date().toISOString(),
          newEmail: refreshed.active.email,
          message: refreshed.active.email
            ? `สลับบัญชีเรียบร้อยแล้ว: ${refreshed.active.email}`
            : 'ล็อกอินเสร็จสิ้นแล้ว',
        };
      } catch (err) {
        if (switchJob.id !== jobId) return;
        switchJob = {
          ...switchJob,
          status: 'failed',
          updatedAt: new Date().toISOString(),
          message: `ล็อกอินสำเร็จแต่ดึง Usage ไม่ได้: ${err.message}`,
        };
      }
    } else {
      const detail = outputBuffer.trim().split(/\r?\n/).slice(-3).join(' ').trim();
      try {
        await buildDashboardPayload({ refresh: true });
      } catch {
        // ignore secondary refresh error
      }
      if (switchJob.id !== jobId) return;
      switchJob = {
        ...switchJob,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        message: detail
          ? `การล็อกอินไม่สำเร็จ (code ${code}): ${detail}`
          : `การล็อกอินถูกปิดหรือยกเลิกก่อนเสร็จสิ้น (code ${code})`,
      };
    }
  });

  return await buildDashboardPayload({ refresh: false });
}

let cachedHtmlText = null;
let cachedHtmlMtimeMs = 0;

async function readAppHtml() {
  const htmlPath =
    process.env.AGY_USAGE_APP_HTML || path.join(PLUGIN_ROOT, 'dist', 'dashboard.html');
  const stat = await fs.stat(htmlPath);
  if (cachedHtmlText && cachedHtmlMtimeMs === stat.mtimeMs) {
    return cachedHtmlText;
  }
  cachedHtmlText = await fs.readFile(htmlPath, 'utf8');
  cachedHtmlMtimeMs = stat.mtimeMs;
  return cachedHtmlText;
}

const server = new McpServer(
  {
    name: 'agy-account-usage',
    version: '1.0.0',
  },
  {
    capabilities: {
      resources: {},
      tools: {},
    },
  },
);

registerAppResource(
  server,
  'AGY Usage & Accounts Dashboard',
  APP_URI,
  {
    description:
      'Interactive ToS-safe Antigravity quota dashboard, multi-account reset-time tracker (no tokens stored), and official Google OAuth switcher.',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
      'com.google.antigravity/ui': {
        scrollable: false,
      },
    },
  },
  async () => {
    const html = await readAppHtml();
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
            'com.google.antigravity/ui': {
              scrollable: false,
            },
          },
        },
      ],
    };
  },
);

registerAppTool(
  server,
  'open_usage_dashboard',
  {
    title: 'AGY Usage & IDs',
    description:
      'Open the Antigravity Usage & Accounts dashboard showing live remaining model quota, reset countdowns (5-hour and weekly), non-sensitive multi-account reset snapshots, and an official Google OAuth account switcher.',
    inputSchema: {
      forceRefresh: z
        .boolean()
        .optional()
        .describe('Set true to wait for a fresh live agy usage call before returning.'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'AGY Usage & IDs' },
          { type: 'global', title: 'AGY Usage & IDs' },
        ],
      },
    },
  },
  async (args = {}) => {
    const payload = args?.forceRefresh
      ? await buildDashboardPayload({ refresh: true })
      : await buildDashboardPayload({ refresh: false, instant: true });
    return {
      content: [{ type: 'text', text: formatTextSummary(payload) }],
      structuredContent: payload,
    };
  },
);

registerAppTool(
  server,
  'refresh_active_usage',
  {
    title: 'Refresh active AGY usage',
    description: 'Run official agy login --status and agy usage --json and update local snapshot.',
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async () => {
    const payload = await buildDashboardPayload({ refresh: true });
    return {
      content: [{ type: 'text', text: formatTextSummary(payload) }],
      structuredContent: payload,
    };
  },
);

registerAppTool(
  server,
  'update_account_label',
  {
    title: 'Update account display label',
    description: 'Save a friendly nickname/label for a tracked account in local plugin data.',
    inputSchema: {
      email: z.string().min(1),
      label: z.string().max(60),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async ({ email, label }) => {
    const store = await readStore();
    const key = email.trim().toLowerCase();
    if (store.accounts[key]) {
      store.accounts[key].label = label.trim();
      await writeStore(store);
    }
    const payload = await buildDashboardPayload({ refresh: false });
    return {
      content: [{ type: 'text', text: `Updated label for ${email}` }],
      structuredContent: payload,
    };
  },
);

registerAppTool(
  server,
  'remove_account_snapshot',
  {
    title: 'Remove account snapshot',
    description: 'Remove an account snapshot from local history (does not affect Google auth).',
    inputSchema: {
      email: z.string().min(1),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async ({ email }) => {
    const store = await readStore();
    const key = email.trim().toLowerCase();
    delete store.accounts[key];
    await writeStore(store);
    const payload = await buildDashboardPayload({ refresh: false });
    return {
      content: [{ type: 'text', text: `Removed local snapshot for ${email}` }],
      structuredContent: payload,
    };
  },
);

registerAppTool(
  server,
  'start_official_switch',
  {
    title: 'Start official Google OAuth switch',
    description:
      'Run official agy logout and agy login (or agy login only) to switch Google account safely without storing or swapping tokens.',
    inputSchema: {
      mode: z.enum(['switch', 'login_only']).optional(),
      targetEmail: z.string().max(200).optional(),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async (args = {}) => {
    const payload = await startOfficialSwitchFlow(
      args?.mode || 'switch',
      args?.targetEmail || null,
    );
    return {
      content: [{ type: 'text', text: payload.switchJob.message || 'Switch initiated' }],
      structuredContent: payload,
    };
  },
);

registerAppTool(
  server,
  'get_switch_status',
  {
    title: 'Check official switch status',
    description: 'Poll the current official agy login flow status.',
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async () => {
    if (
      switchJob.status === 'completed' ||
      switchJob.status === 'failed' ||
      switchJob.status === 'cancelled'
    ) {
      const payload = await buildDashboardPayload({ refresh: false });
      return {
        content: [{ type: 'text', text: switchJob.message || switchJob.status }],
        structuredContent: payload,
      };
    }
    return {
      content: [{ type: 'text', text: switchJob.message || switchJob.status }],
      structuredContent: {
        serverTime: new Date().toISOString(),
        switchJob: { ...switchJob },
      },
    };
  },
);

registerAppTool(
  server,
  'cancel_official_switch',
  {
    title: 'Cancel pending official switch',
    description: 'Cancel an in-progress official agy login browser flow.',
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async () => {
    cancelPendingSwitch('ยกเลิกการล็อกอินแล้ว');
    const payload = await buildDashboardPayload({ refresh: true });
    return {
      content: [{ type: 'text', text: 'Cancelled pending login' }],
      structuredContent: payload,
    };
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);

// Non-blocking warm-up right after connecting so the first click opens with fresh data instantly.
void runDeduplicatedRefresh().catch(() => {});
