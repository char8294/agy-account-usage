import { execFile } from 'node:child_process';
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
const CACHE_FRESH_MS = 15_000;
const SWITCH_STALE_MS = 10 * 60 * 1000;

// Guard against recursive MCP startup: `agy usage --json` boots an embedded language server
// that loads installed plugins (including this server). When spawned inside our own `agy` call,
// skip background warm-up and state mutations so we never recurse or leave child processes behind.
const IS_NESTED_SUBPROCESS = process.env.AGY_USAGE_PLUGIN_NESTED === '1';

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
const SWITCH_STATE_FILE = path.join(DATA_DIR, 'switch-state.json');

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

function spawnArgsForAgy(args) {
  if (AGY_BIN.endsWith('.mjs') || AGY_BIN.endsWith('.js')) {
    return { command: process.execPath, args: [AGY_BIN, ...args] };
  }
  return { command: AGY_BIN, args };
}

async function runAgy(args, timeoutMs = 20000) {
  const spec = spawnArgsForAgy(args);
  try {
    const { stdout, stderr } = await execFileAsync(spec.command, spec.args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, AGY_USAGE_PLUGIN_NESTED: '1' },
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

async function fetchLoginStatusOnly() {
  const statusRes = await runAgy(['login', '--status'], 12000);
  const statusCombined = [statusRes.stdout, statusRes.stderr].filter(Boolean).join('\n');
  return parseLoginStatus(statusCombined, statusRes.ok);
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

function redactSensitiveText(text) {
  return String(text || '')
    .replace(/(ya29\.|1\/\/|AIza|eyJ)[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/([?&](?:code|state|token|access_token|refresh_token|id_token)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
}

async function fetchActiveStatusAndUsage() {
  const [version, login] = await Promise.all([getAgyVersion(), fetchLoginStatusOnly()]);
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

  const usageRes = await runAgy(['usage', '--json'], 25000);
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
      usageError: redactSensitiveText(
        (usageRes.stderr || usageRes.stdout || 'Failed to read agy usage').trim(),
      ),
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
      : redactSensitiveText(
          String(parsed?.error || parsed?.response || usageRes.stderr || 'Usage unavailable').trim(),
        ),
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

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function writeStore(store) {
  await writeJsonAtomic(SNAPSHOTS_FILE, store);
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
let refreshEpoch = 0;
let inFlightRefresh = null; // { epoch: number, promise: Promise<{ active, store }> }

function bumpRefreshEpoch({ clearActive = false, signedOutStatus = null } = {}) {
  refreshEpoch += 1;
  if (clearActive) {
    lastActiveState = {
      agyVersion: cachedAgyVersion,
      checkedAt: new Date().toISOString(),
      signedIn: false,
      email: null,
      authMethod: null,
      statusText: signedOutStatus || 'Signed out',
      usageOk: false,
      usageError: null,
      usageDescription: null,
      rawSummary: null,
      groups: [],
    };
    lastRefreshedAtMs = 0;
  }
}

function runDeduplicatedRefresh() {
  if (inFlightRefresh && inFlightRefresh.epoch === refreshEpoch) {
    return inFlightRefresh.promise;
  }

  const epoch = refreshEpoch;
  const promise = (async () => {
    try {
      const active = await fetchActiveStatusAndUsage();
      if (epoch !== refreshEpoch) {
        const store = await readStore();
        return { active: lastActiveState || active, store };
      }
      lastActiveState = active;
      lastRefreshedAtMs = Date.now();
      const store = await saveActiveSnapshot(active);
      return { active, store };
    } finally {
      if (inFlightRefresh && inFlightRefresh.promise === promise) {
        inFlightRefresh = null;
      }
    }
  })();

  inFlightRefresh = { epoch, promise };
  return promise;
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

let switchJob = {
  id: 0,
  status: 'idle', // idle | logging_out | awaiting_app_signin | refreshing | completed | failed | cancelled
  mode: null,
  startedAt: null,
  updatedAt: null,
  previousEmail: null,
  targetEmail: null,
  newEmail: null,
  sameAccountWarning: false,
  message: '',
};

function isSwitchBusyStatus(status) {
  return (
    status === 'logging_out' ||
    status === 'awaiting_app_signin' ||
    status === 'refreshing'
  );
}

function getPublicSwitchJob() {
  return {
    id: switchJob.id,
    status: switchJob.status,
    mode: switchJob.mode,
    startedAt: switchJob.startedAt,
    updatedAt: switchJob.updatedAt,
    authUrl: null,
    previousEmail: switchJob.previousEmail,
    targetEmail: switchJob.targetEmail,
    newEmail: switchJob.newEmail,
    sameAccountWarning: Boolean(switchJob.sameAccountWarning),
    message: switchJob.message,
  };
}

async function persistSwitchState() {
  if (IS_NESTED_SUBPROCESS) return;
  try {
    await writeJsonAtomic(SWITCH_STATE_FILE, {
      id: switchJob.id,
      status: switchJob.status,
      mode: switchJob.mode,
      startedAt: switchJob.startedAt,
      updatedAt: switchJob.updatedAt,
      previousEmail: switchJob.previousEmail,
      targetEmail: switchJob.targetEmail,
      newEmail: switchJob.newEmail,
      sameAccountWarning: Boolean(switchJob.sameAccountWarning),
      message: switchJob.message,
    });
  } catch {
    // Best-effort state persistence
  }
}

async function cleanupLegacyLoginLogs() {
  if (IS_NESTED_SUBPROCESS) return;
  try {
    const entries = await fs.readdir(DATA_DIR);
    await Promise.all(
      entries
        .filter((name) => /^switch-login-\d+\.log$/.test(name))
        .map((name) => fs.unlink(path.join(DATA_DIR, name)).catch(() => {})),
    );
  } catch {
    // Data dir may not exist yet
  }
}

async function reconcileSwitchState() {
  if (switchJob.status !== 'awaiting_app_signin' && switchJob.status !== 'logging_out') {
    return;
  }

  const startedMs = Date.parse(switchJob.startedAt || '');
  if (Number.isFinite(startedMs) && Date.now() - startedMs > SWITCH_STALE_MS) {
    switchJob = {
      ...switchJob,
      status: 'idle',
      updatedAt: new Date().toISOString(),
      sameAccountWarning: false,
      message: '',
    };
    await persistSwitchState();
    return;
  }

  const login = await fetchLoginStatusOnly();
  if (!login.signedIn || !login.email) {
    bumpRefreshEpoch({ clearActive: true, signedOutStatus: login.rawText });
    return;
  }

  // User signed in via Antigravity App's native Sign-In screen (or external terminal `agy login`).
  const jobId = switchJob.id;
  const previousEmail = switchJob.previousEmail;
  const targetEmail = switchJob.targetEmail;

  switchJob = {
    ...switchJob,
    status: 'refreshing',
    updatedAt: new Date().toISOString(),
    message: 'กำลังดึงข้อมูล Usage ของบัญชีใหม่...',
  };
  await persistSwitchState();

  bumpRefreshEpoch();
  try {
    const { active } = await runDeduplicatedRefresh();
    if (switchJob.id !== jobId) return;

    const resolvedEmail = active.email || login.email;
    const sameAccount =
      previousEmail && resolvedEmail.toLowerCase() === previousEmail.toLowerCase();

    switchJob = {
      ...switchJob,
      status: 'completed',
      updatedAt: new Date().toISOString(),
      newEmail: resolvedEmail,
      sameAccountWarning: Boolean(sameAccount),
      message: sameAccount
        ? `ยังเป็นบัญชีเดิม (${resolvedEmail}) — หากต้องการเปลี่ยนเป็น ${targetEmail || 'บัญชีอื่น'} ให้กด Switch อีกครั้ง`
        : `สลับบัญชีเรียบร้อยแล้ว: ${resolvedEmail}`,
    };
    await persistSwitchState();
  } catch (err) {
    if (switchJob.id !== jobId) return;
    switchJob = {
      ...switchJob,
      status: 'failed',
      updatedAt: new Date().toISOString(),
      sameAccountWarning: false,
      message: `ดึงข้อมูล Usage หลังล็อกอินไม่สำเร็จ: ${err.message}`,
    };
    await persistSwitchState();
  }
}

async function restoreSwitchStateOnStartup() {
  if (IS_NESTED_SUBPROCESS) return;
  await cleanupLegacyLoginLogs();

  try {
    const raw = await fs.readFile(SWITCH_STATE_FILE, 'utf8');
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') return;

    const savedStatus =
      saved.status === 'waiting_browser' ? 'awaiting_app_signin' : String(saved.status || 'idle');

    switchJob = {
      id: typeof saved.id === 'number' ? saved.id : 0,
      status: savedStatus,
      mode: saved.mode || null,
      startedAt: saved.startedAt || null,
      updatedAt: saved.updatedAt || null,
      previousEmail: saved.previousEmail || null,
      targetEmail: saved.targetEmail || null,
      newEmail: saved.newEmail || null,
      sameAccountWarning: Boolean(saved.sameAccountWarning),
      message: typeof saved.message === 'string' ? saved.message : '',
    };

    if (
      switchJob.status === 'awaiting_app_signin' ||
      switchJob.status === 'logging_out' ||
      switchJob.status === 'refreshing'
    ) {
      await reconcileSwitchState();
    } else if (
      switchJob.status === 'completed' ||
      switchJob.status === 'failed' ||
      switchJob.status === 'cancelled'
    ) {
      const updatedMs = Date.parse(switchJob.updatedAt || switchJob.startedAt || '');
      if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > 2 * 60 * 1000) {
        switchJob = {
          ...switchJob,
          status: 'idle',
          sameAccountWarning: false,
          message: '',
        };
        await persistSwitchState();
      }
    }
  } catch {
    // Missing or unreadable switch state starts clean
  }
}

async function buildDashboardPayload({
  refresh = true,
  instant = false,
  allowCached = false,
} = {}) {
  let active = lastActiveState;
  let store;
  let needsBackgroundRefresh = false;

  const busySwitching = isSwitchBusyStatus(switchJob.status);

  if (instant && !refresh) {
    store = await readStore();
    const isStale = !active || Date.now() - lastRefreshedAtMs > CACHE_FRESH_MS;
    if (!active) {
      active = buildFallbackActiveFromStore(store);
    }
    if (isStale && !busySwitching) {
      needsBackgroundRefresh = true;
      void runDeduplicatedRefresh().catch(() => {});
    }
  } else if (busySwitching && switchJob.status !== 'refreshing') {
    store = await readStore();
    if (!active) {
      active = buildFallbackActiveFromStore(store);
    }
  } else if (allowCached && active && Date.now() - lastRefreshedAtMs < CACHE_FRESH_MS) {
    store = await readStore();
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
    switchJob: getPublicSwitchJob(),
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

// Why logout-only handoff (no spawned `agy login` subprocess):
// Antigravity's language server intentionally terminates every plugin MCP server's process tree
// ~5 seconds after `agy logout` clears the keyring. Any `agy login` HTTP callback listener spawned
// inside the MCP server tree gets killed before the user finishes choosing an account in Chrome,
// stranding Chrome on an unreachable `http://localhost:<port>/auth/callback` page.
// Instead, running `agy logout` cleanly transitions Antigravity Desktop App directly to its own
// built-in Sign-In screen, whose OAuth callback listener never dies and updates both App + CLI.
async function startOfficialSwitchFlow(mode = 'switch', targetEmail = null) {
  await reconcileSwitchState();

  const jobId = switchJob.id + 1;
  const now = new Date().toISOString();
  const cleanTarget = targetEmail ? String(targetEmail).trim() : null;

  const liveBefore = await fetchLoginStatusOnly();
  const previousEmail = liveBefore.signedIn ? liveBefore.email : null;
  const shouldLogout = liveBefore.signedIn && mode !== 'login_only';

  switchJob = {
    id: jobId,
    status: shouldLogout ? 'logging_out' : 'awaiting_app_signin',
    mode: shouldLogout ? 'switch' : 'login_only',
    startedAt: now,
    updatedAt: now,
    previousEmail,
    targetEmail: cleanTarget,
    newEmail: null,
    sameAccountWarning: false,
    message: shouldLogout
      ? 'กำลังออกจากระบบผ่านคำสั่งทางการ agy logout...'
      : 'พร้อมเข้าสู่ระบบผ่านหน้า Sign in ของ Antigravity App แล้ว',
  };
  bumpRefreshEpoch();
  await persistSwitchState();

  if (shouldLogout) {
    const logoutRes = await runAgy(['logout'], 15000);
    if (!logoutRes.ok) {
      const afterErr = await fetchLoginStatusOnly();
      if (afterErr.signedIn) {
        switchJob = {
          ...switchJob,
          status: 'failed',
          updatedAt: new Date().toISOString(),
          message: `คำสั่ง agy logout ไม่สำเร็จ: ${redactSensitiveText((logoutRes.stderr || logoutRes.stdout).trim())}`,
        };
        await persistSwitchState();
        return await buildDashboardPayload({ refresh: false });
      }
    }
    bumpRefreshEpoch({ clearActive: true, signedOutStatus: 'Signed out' });
  }

  switchJob = {
    ...switchJob,
    status: 'awaiting_app_signin',
    updatedAt: new Date().toISOString(),
    message: cleanTarget
      ? `ออกจากระบบแล้ว — กด Continue with Google บนหน้า Sign in ของ Antigravity เพื่อเลือก ${cleanTarget}`
      : 'ออกจากระบบแล้ว — กด Continue with Google บนหน้า Sign in ของ Antigravity เพื่อเลือกบัญชีใหม่',
  };
  await persistSwitchState();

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
    await reconcileSwitchState();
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
    inputSchema: {
      allowCached: z
        .boolean()
        .optional()
        .describe('If true, reuse a recent (<15s) result and skip polling while switching.'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async (args = {}) => {
    await reconcileSwitchState();
    const payload = await buildDashboardPayload({
      refresh: true,
      allowCached: Boolean(args?.allowCached),
    });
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
      'Run official agy logout so Antigravity App opens its native Sign-In screen safely without storing or swapping tokens.',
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
      content: [{ type: 'text', text: payload.switchJob.message || 'Signed out' }],
      structuredContent: payload,
    };
  },
);

registerAppTool(
  server,
  'get_switch_status',
  {
    title: 'Check official switch status',
    description: 'Check whether the user has finished signing into the new account.',
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async () => {
    await reconcileSwitchState();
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
        switchJob: getPublicSwitchJob(),
      },
    };
  },
);

registerAppTool(
  server,
  'cancel_official_switch',
  {
    title: 'Dismiss pending switch notice',
    description: 'Reset pending switch state back to idle.',
    inputSchema: {},
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['app'],
      },
    },
  },
  async () => {
    switchJob = {
      ...switchJob,
      status: 'cancelled',
      updatedAt: new Date().toISOString(),
      sameAccountWarning: false,
      message: 'ปิดสถานะรอสลับบัญชีแล้ว',
    };
    await persistSwitchState();
    const payload = await buildDashboardPayload({ refresh: true });
    return {
      content: [{ type: 'text', text: 'Dismissed switch notice' }],
      structuredContent: payload,
    };
  },
);

await restoreSwitchStateOnStartup();

const transport = new StdioServerTransport();
await server.connect(transport);

// Non-blocking warm-up right after connecting unless nested inside `agy usage` or mid-switch.
if (!IS_NESTED_SUBPROCESS && !isSwitchBusyStatus(switchJob.status)) {
  void runDeduplicatedRefresh().catch(() => {});
}
