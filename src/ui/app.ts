import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface QuotaBucket {
  id: string;
  name: string;
  description: string | null;
  window: string;
  remainingFraction: number | null;
  resetTime: string | null;
}

interface QuotaGroup {
  name: string;
  description: string | null;
  buckets: QuotaBucket[];
}

interface AccountSnapshot {
  email: string;
  label: string;
  authMethod: string | null;
  checkedAt: string;
  usageOk: boolean;
  usageError: string | null;
  usageDescription: string | null;
  rawSummary: string | null;
  groups: QuotaGroup[];
  isActive: boolean;
}

interface SwitchJob {
  id: number;
  status:
    | 'idle'
    | 'logging_out'
    | 'waiting_browser'
    | 'refreshing'
    | 'completed'
    | 'failed'
    | 'cancelled';
  mode: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  authUrl: string | null;
  previousEmail: string | null;
  targetEmail: string | null;
  newEmail: string | null;
  message: string;
}

interface DashboardPayload {
  serverTime: string;
  agyVersion: string | null;
  dataFile: string;
  needsBackgroundRefresh?: boolean;
  active: {
    signedIn: boolean;
    email: string | null;
    label: string;
    authMethod: string | null;
    statusText: string;
    checkedAt: string;
    usageOk: boolean;
    usageError: string | null;
    usageDescription: string | null;
    rawSummary: string | null;
    groups: QuotaGroup[];
  };
  accounts: AccountSnapshot[];
  switchJob: SwitchJob;
}

const app = new App({ name: 'AGY Usage & IDs', version: '1.0.0' }, {});

let state: DashboardPayload | null = null;
let hostTimeZone: string | undefined = undefined;
let canOpenLinks = false;
let isLoadingInitial = true;
let isRefreshing = false;
let isMutating = false;
let showSwitchConfirm = false;
let editingEmail: string | null = null;
let confirmingDeleteEmail: string | null = null;
let dismissedJobId = 0;
let livePollEnabled = true;
let uiError: string | null = null;

let pollTimer: number | null = null;
let isPolling = false;
let liveUsageTimer: number | null = null;
const LIVE_POLL_MS = 60_000;

const rootEl = document.getElementById('app')!;

function applyHostContext(ctx: ReturnType<App['getHostContext']>) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
  if (ctx.timeZone) {
    hostTimeZone = ctx.timeZone;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderRing(fraction: number | null, size = 15): string {
  const f = fraction === null ? 0 : Math.max(0, Math.min(1, fraction));
  const stroke = 2;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const filled = f >= 0.999 ? c : Math.max(f > 0 ? 1.5 : 0, f * c);
  const color =
    f < 0.1
      ? 'var(--ring-red)'
      : f < 0.28
        ? 'var(--ring-amber)'
        : 'var(--ring-green)';

  return `<svg class="ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true">
    <circle cx="${size / 2}" cy="${size / 2}" r="${r.toFixed(2)}" fill="none" stroke="var(--ring-track)" stroke-width="${stroke}"/>
    ${
      filled > 0
        ? `<circle cx="${size / 2}" cy="${size / 2}" r="${r.toFixed(2)}" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${filled.toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})"/>`
        : ''
    }
  </svg>`;
}

function pctToneClass(fraction: number | null): string {
  if (fraction === null) return '';
  if (fraction < 0.1) return 'pct-low';
  if (fraction < 0.28) return 'pct-warn';
  return '';
}

function formatPctNum(fraction: number | null): string {
  if (fraction === null) return '—';
  const pct = fraction * 100;
  if (pct >= 99.95) return '100%';
  if (pct <= 0.05) return '0%';
  return `${Math.round(pct)}%`;
}

function shortGroupName(name: string): string {
  if (/gemini/i.test(name)) return 'Gemini';
  if (/claude|gpt/i.test(name)) return 'Claude/GPT';
  return name;
}

function formatCompactDuration(resetIso: string, nowMs: number): { expired: boolean; text: string } {
  const target = Date.parse(resetIso);
  if (!Number.isFinite(target)) return { expired: false, text: resetIso };
  const diffMs = target - nowMs;
  if (diffMs <= 0) return { expired: true, text: 'Ready' };

  const totalSec = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  if (days > 0) return { expired: false, text: `${days}d ${hours}h` };
  if (hours > 0) return { expired: false, text: `${hours}h ${mins}m` };
  if (mins > 0) return { expired: false, text: `${mins}m ${secs}s` };
  return { expired: false, text: `${secs}s` };
}

function getDateKey(date: Date): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: hostTimeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function formatLocalClockTooltip(resetIso: string, nowMs: number): string {
  const target = new Date(resetIso);
  if (Number.isNaN(target.getTime())) return resetIso;
  const now = new Date(nowMs);

  let hm: string;
  try {
    hm = new Intl.DateTimeFormat('th-TH', {
      timeZone: hostTimeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(target);
  } catch {
    hm = target.toTimeString().slice(0, 5);
  }

  if (getDateKey(target) === getDateKey(now)) {
    return `Resets today ${hm}`;
  }
  try {
    const d = new Intl.DateTimeFormat('th-TH', {
      timeZone: hostTimeZone,
      day: 'numeric',
      month: 'short',
    }).format(target);
    return `Resets ${d} ${hm}`;
  } catch {
    return `Resets ${hm}`;
  }
}

function formatShortAge(iso: string, nowMs: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const sec = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (sec < 60) return 'now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function isSwitchActive(job?: SwitchJob | null): boolean {
  if (!job) return false;
  return (
    job.status === 'logging_out' ||
    job.status === 'waiting_browser' ||
    job.status === 'refreshing'
  );
}

function stopSwitchPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function ensureSwitchPolling() {
  if (isSwitchActive(state?.switchJob)) {
    if (pollTimer === null) {
      pollTimer = window.setInterval(async () => {
        if (isPolling) return;
        isPolling = true;
        try {
          const result = await app.callServerTool({
            name: 'get_switch_status',
            arguments: {},
          });
          const sc = result?.structuredContent as Partial<DashboardPayload> | undefined;
          if (sc) {
            if (sc.active && sc.accounts) {
              state = sc as DashboardPayload;
            } else if (state && sc.switchJob) {
              state = { ...state, switchJob: sc.switchJob };
            }
            if (!isSwitchActive(state?.switchJob)) {
              stopSwitchPolling();
            }
            render();
          }
        } catch {
          // retry next tick
        } finally {
          isPolling = false;
        }
      }, 2000);
    }
  } else {
    stopSwitchPolling();
  }
}

function syncLiveUsagePolling() {
  if (liveUsageTimer !== null) {
    clearInterval(liveUsageTimer);
    liveUsageTimer = null;
  }
  if (livePollEnabled) {
    liveUsageTimer = window.setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        !isRefreshing &&
        !isMutating &&
        !editingEmail &&
        !confirmingDeleteEmail &&
        !isSwitchActive(state?.switchJob) &&
        state?.active.signedIn
      ) {
        void handleRefresh(true);
      }
    }, LIVE_POLL_MS);
  }
}

async function handleRefresh(silent = false) {
  if (isRefreshing) return;
  isRefreshing = true;
  uiError = null;
  render();
  try {
    const res = await app.callServerTool({
      name: 'refresh_active_usage',
      arguments: {},
    });
    if (res?.structuredContent) {
      state = res.structuredContent as unknown as DashboardPayload;
      isLoadingInitial = false;
    }
  } catch (err) {
    if (!silent) {
      uiError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    isRefreshing = false;
    ensureSwitchPolling();
    render();
  }
}

async function handleStartSwitch(mode: 'switch' | 'login_only', targetEmail?: string) {
  if (isMutating || isSwitchActive(state?.switchJob)) return;
  isMutating = true;
  showSwitchConfirm = false;
  editingEmail = null;
  confirmingDeleteEmail = null;
  uiError = null;
  render();
  try {
    const args: Record<string, unknown> = { mode };
    if (targetEmail) args.targetEmail = targetEmail;
    const res = await app.callServerTool({
      name: 'start_official_switch',
      arguments: args,
    });
    if (res?.structuredContent) {
      state = res.structuredContent as unknown as DashboardPayload;
      dismissedJobId = 0;
    }
  } catch (err) {
    uiError = err instanceof Error ? err.message : String(err);
  } finally {
    isMutating = false;
    ensureSwitchPolling();
    render();
  }
}

async function handleCancelSwitch() {
  if (isMutating) return;
  isMutating = true;
  uiError = null;
  render();
  try {
    const res = await app.callServerTool({
      name: 'cancel_official_switch',
      arguments: {},
    });
    if (res?.structuredContent) {
      state = res.structuredContent as unknown as DashboardPayload;
    }
  } catch (err) {
    uiError = err instanceof Error ? err.message : String(err);
  } finally {
    isMutating = false;
    ensureSwitchPolling();
    render();
  }
}

async function handleSaveLabel(email: string, label: string) {
  if (isMutating) return;
  isMutating = true;
  uiError = null;
  try {
    const res = await app.callServerTool({
      name: 'update_account_label',
      arguments: { email, label },
    });
    if (res?.structuredContent) {
      state = res.structuredContent as unknown as DashboardPayload;
    }
    editingEmail = null;
  } catch (err) {
    uiError = err instanceof Error ? err.message : String(err);
  } finally {
    isMutating = false;
    render();
  }
}

async function handleRemoveSnapshot(email: string) {
  if (isMutating) return;
  isMutating = true;
  uiError = null;
  try {
    const res = await app.callServerTool({
      name: 'remove_account_snapshot',
      arguments: { email },
    });
    if (res?.structuredContent) {
      state = res.structuredContent as unknown as DashboardPayload;
    }
    confirmingDeleteEmail = null;
  } catch (err) {
    uiError = err instanceof Error ? err.message : String(err);
  } finally {
    isMutating = false;
    render();
  }
}

function updateLiveCountdowns() {
  const nowMs = Date.now();
  rootEl.querySelectorAll<HTMLElement>('[data-reset-iso]').forEach((node) => {
    const iso = node.dataset.resetIso;
    if (!iso) return;
    const d = formatCompactDuration(iso, nowMs);
    node.textContent = d.expired ? 'Ready' : d.text;
    node.classList.toggle('pct-ready', d.expired);
  });

  rootEl.querySelectorAll<HTMLElement>('[data-age-iso]').forEach((node) => {
    const iso = node.dataset.ageIso;
    if (iso) node.textContent = formatShortAge(iso, nowMs);
  });
}

function renderSwitchNotice(): string {
  const job = state?.switchJob;
  if (!job || job.status === 'idle') return '';
  if (!isSwitchActive(job) && job.id === dismissedJobId) return '';

  const active = isSwitchActive(job);
  const cls =
    job.status === 'completed'
      ? 'notice notice-ok'
      : job.status === 'failed'
        ? 'notice notice-err'
        : 'notice';

  const targetSuffix = job.targetEmail ? ` → ${job.targetEmail}` : '';
  const msg =
    job.status === 'waiting_browser'
      ? `Waiting for Google Sign-In${targetSuffix}`
      : job.status === 'logging_out'
        ? `Signing out${targetSuffix}...`
        : job.status === 'refreshing'
          ? 'Signed in · refreshing usage...'
          : job.status === 'completed'
            ? `Switched to ${job.newEmail || 'new account'}`
            : job.message || job.status;

  return `
    <div class="${cls}">
      <div class="notice-row">
        <p class="notice-text">${escapeHtml(msg)}</p>
        ${!active ? `<button class="btn btn-ghost btn-xs" data-action="dismiss-job">✕</button>` : ''}
      </div>
      ${
        active && job.targetEmail
          ? `<p class="notice-sub">เลือกบัญชี <strong>${escapeHtml(job.targetEmail)}</strong> บนหน้า Google ในเบราว์เซอร์</p>`
          : ''
      }
      ${
        job.status === 'completed'
          ? `<p class="notice-sub">หากแอปด้านนอกยังแสดงบัญชีเดิม ให้สลับที่ Settings &gt; Account หรือรีสตาร์ทแอป</p>`
          : ''
      }
      ${
        active
          ? `<div class="notice-actions">
              ${
                job.authUrl && canOpenLinks
                  ? `<button class="btn btn-primary btn-xs" data-action="open-auth-url" data-url="${escapeHtml(job.authUrl)}">Open sign-in</button>`
                  : ''
              }
              <button class="btn btn-xs" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>Check now</button>
              <button class="btn btn-danger btn-xs" data-action="cancel-switch" ${isMutating ? 'disabled' : ''}>Cancel</button>
            </div>`
          : ''
      }
    </div>
  `;
}

function renderSwitchConfirm(): string {
  if (!showSwitchConfirm) return '';
  const signedIn = state?.active.signedIn;
  return `
    <div class="notice">
      <p class="notice-text">${
        signedIn
          ? 'Sign out and open official Google Sign-In?'
          : 'Open official Google Sign-In in browser?'
      }</p>
      <p class="notice-sub">ใช้คำสั่งทางการ ${signedIn ? 'agy logout + ' : ''}agy login · ไม่เก็บ Token</p>
      <div class="notice-actions">
        <button class="btn btn-primary btn-xs" data-action="confirm-switch" data-mode="${signedIn ? 'switch' : 'login_only'}" ${isMutating ? 'disabled' : ''}>Continue</button>
        <button class="btn btn-ghost btn-xs" data-action="close-switch-confirm">Cancel</button>
      </div>
    </div>
  `;
}

function findBucket(group: QuotaGroup | undefined, win: '5h' | 'weekly'): QuotaBucket | undefined {
  if (!group) return undefined;
  const buckets = group.buckets || [];
  if (win === '5h') {
    return buckets.find((b) => b.window === '5h' || /five\s*hour/i.test(b.name));
  }
  return buckets.find((b) => b.window === 'weekly' || /week/i.test(b.name));
}

function renderMatrixCell(
  label: string,
  bucket: QuotaBucket | undefined,
  isRight: boolean,
  isActiveAccount: boolean,
  nowMs: number,
): string {
  if (!bucket) {
    return isRight ? `<div class="cell-empty">—</div>` : `<div></div>`;
  }

  const frac = bucket.remainingFraction;
  const hasReset = Boolean(bucket.resetTime);
  const dur = hasReset ? formatCompactDuration(bucket.resetTime!, nowMs) : null;
  const isReadySnapshot = !isActiveAccount && dur?.expired;

  const displayFrac = isReadySnapshot ? 1 : frac;
  const valText = isReadySnapshot ? 'Ready' : formatPctNum(frac);
  const valCls = isReadySnapshot ? 'pct-ready' : pctToneClass(frac);
  const timeText = hasReset && !isReadySnapshot && dur ? dur.text : '';
  const tooltip = hasReset
    ? `${label} · ${formatLocalClockTooltip(bucket.resetTime!, nowMs)}`
    : `${label} · ${valText}`;

  return `
    <div class="matrix-cell ${isRight ? 'matrix-cell-right' : ''}" title="${escapeHtml(tooltip)}">
      <span class="cell-label">${escapeHtml(label)}</span>
      ${renderRing(displayFrac, 15)}
      <span class="cell-pct ${valCls}">${escapeHtml(valText)}</span>
      <span class="cell-time ${hasReset && dur?.expired ? 'pct-ready' : ''}" ${
        hasReset && !isReadySnapshot
          ? `data-reset-iso="${escapeHtml(bucket.resetTime!)}"`
          : ''
      }>${escapeHtml(timeText)}</span>
    </div>
  `;
}

function renderAccountUsageMatrix(acc: AccountSnapshot, nowMs: number): string {
  const groups = acc.groups || [];
  if (groups.length === 0) {
    const fallback = acc.usageError || acc.rawSummary;
    return fallback ? `<div class="muted-empty" style="padding-left:14px;">${escapeHtml(fallback)}</div>` : '';
  }

  const geminiGroup = groups.find((g) => /gemini/i.test(g.name)) || groups[0];
  const otherGroups = groups.filter((g) => g !== geminiGroup);
  const otherPrimary = otherGroups[0];
  const leftName = shortGroupName(geminiGroup.name);
  const rightName = otherPrimary ? shortGroupName(otherPrimary.name) : '';

  const g5h = findBucket(geminiGroup, '5h');
  const gWk = findBucket(geminiGroup, 'weekly');
  const o5h = findBucket(otherPrimary, '5h');
  const oWk = findBucket(otherPrimary, 'weekly');

  return `
    <div class="usage-matrix">
      ${renderMatrixCell(`${leftName} 5h`, g5h, false, acc.isActive, nowMs)}
      ${renderMatrixCell(rightName ? `${rightName} 5h` : '', o5h, true, acc.isActive, nowMs)}
      ${renderMatrixCell(`${leftName} Week`, gWk, false, acc.isActive, nowMs)}
      ${renderMatrixCell(rightName ? `${rightName} Week` : '', oWk, true, acc.isActive, nowMs)}
    </div>
  `;
}

function renderAccounts(nowMs: number): string {
  const accounts = state?.accounts || [];
  if (accounts.length === 0) {
    return `<div class="muted-empty">No tracked accounts yet.</div>`;
  }

  const switchBusy = isSwitchActive(state?.switchJob);

  const rows = accounts
    .map((acc) => {
      const isEditing = editingEmail === acc.email;
      const isDeleting = confirmingDeleteEmail === acc.email;

      const labelHtml = isEditing
        ? `<form class="inline-form" data-form="edit-label" data-email="${escapeHtml(acc.email)}">
            <input class="input" type="text" name="label" maxlength="40" placeholder="Label" value="${escapeHtml(acc.label || '')}" />
            <button class="btn btn-primary btn-xs" type="submit" ${isMutating ? 'disabled' : ''}>Save</button>
            <button class="btn btn-ghost btn-xs" type="button" data-action="cancel-edit-label">✕</button>
          </form>`
        : acc.label
          ? `<span class="tag">${escapeHtml(acc.label)}</span>`
          : '';

      const opsHtml = isEditing
        ? ''
        : isDeleting
          ? `<button class="btn btn-danger btn-xs" data-action="confirm-delete" data-email="${escapeHtml(acc.email)}" ${isMutating ? 'disabled' : ''}>Delete</button>
             <button class="btn btn-ghost btn-xs" data-action="cancel-delete">Cancel</button>`
          : `${
              !acc.isActive
                ? `<button class="btn btn-switch" data-action="quick-switch" data-email="${escapeHtml(acc.email)}" ${switchBusy || isMutating ? 'disabled' : ''} title="สลับไปบัญชี ${escapeHtml(acc.email)} ผ่าน Google Sign-In">Switch ↗</button>`
                : ''
            }
             <span class="section-meta" data-age-iso="${escapeHtml(acc.checkedAt)}">${escapeHtml(formatShortAge(acc.checkedAt, nowMs))}</span>
             <button class="btn btn-ghost btn-xs" data-action="start-edit-label" data-email="${escapeHtml(acc.email)}" title="Edit label">✎</button>
             ${
               !acc.isActive
                 ? `<button class="btn btn-ghost btn-xs" data-action="ask-delete" data-email="${escapeHtml(acc.email)}" title="Remove snapshot">✕</button>`
                 : ''
             }`;

      return `
        <div class="acc-item ${acc.isActive ? 'acc-item-active' : ''}">
          <div class="acc-top">
            <div class="acc-id">
              <span class="dot ${acc.isActive ? 'dot-on' : 'dot-off'}"></span>
              <span class="acc-email ${acc.isActive ? '' : 'acc-email-dim'}">${escapeHtml(acc.email)}</span>
              ${labelHtml}
            </div>
            <div class="acc-ops">${opsHtml}</div>
          </div>
          ${renderAccountUsageMatrix(acc, nowMs)}
        </div>
      `;
    })
    .join('');

  return `<div class="acc-list">${rows}</div>`;
}

function render() {
  const nowMs = Date.now();

  if (isLoadingInitial && !state) {
    rootEl.innerHTML = `
      <div class="shell">
        <div class="loading">
          <svg class="spin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
            <path d="M21 12a9 9 0 1 1-6.219-8.56" stroke-linecap="round"/>
          </svg>
          <span>Loading...</span>
        </div>
      </div>
    `;
    return;
  }

  const active = state?.active;
  const switchBusy = isSwitchActive(state?.switchJob);

  rootEl.innerHTML = `
    <div class="shell">
      <header class="header">
        <div class="header-left">
          <h1 class="header-title">AGY Accounts</h1>
          <span class="count-pill">${state?.accounts.length || 0}</span>
          ${!active?.signedIn ? `<span class="tag">Signed out</span>` : ''}
        </div>
        <div class="header-actions">
          <button class="live-pill ${livePollEnabled ? 'live-pill-on' : ''}" data-action="toggle-live" title="อัปเดต Usage บัญชีปัจจุบันอัตโนมัติทุก 60 วินาที">
            <span class="live-dot-tiny"></span>
            ${livePollEnabled ? 'Live 60s' : 'Paused'}
          </button>
          <button class="btn btn-ghost" data-action="refresh" title="Refresh" ${isRefreshing || switchBusy ? 'disabled' : ''}>
            <svg class="${isRefreshing ? 'spin' : ''}" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12a9 9 0 1 1-2.64-6.36"/>
              <polyline points="21 3 21 9 15 9"/>
            </svg>
          </button>
          <button class="btn" data-action="open-switch-confirm" ${switchBusy || isMutating ? 'disabled' : ''}>
            ${active?.signedIn ? '+ Switch' : 'Sign in'}
          </button>
        </div>
      </header>

      ${
        uiError
          ? `<div class="notice notice-err">
              <div class="notice-row">
                <p class="notice-text">${escapeHtml(uiError)}</p>
                <button class="btn btn-ghost btn-xs" data-action="clear-error">✕</button>
              </div>
            </div>`
          : ''
      }

      ${renderSwitchConfirm()}
      ${renderSwitchNotice()}

      ${renderAccounts(nowMs)}

      <div class="footnote">Official agy CLI · No tokens stored</div>
    </div>
  `;
}

rootEl.addEventListener('click', (event) => {
  const rawTarget = event.target as HTMLElement | null;
  if (rawTarget?.closest('input')) return;
  const target = rawTarget?.closest<HTMLElement>('[data-action]');
  if (!target) return;

  switch (target.dataset.action) {
    case 'refresh':
      void handleRefresh();
      break;
    case 'toggle-live':
      livePollEnabled = !livePollEnabled;
      syncLiveUsagePolling();
      render();
      break;
    case 'quick-switch': {
      const email = target.dataset.email;
      const mode = state?.active.signedIn ? 'switch' : 'login_only';
      void handleStartSwitch(mode, email);
      break;
    }
    case 'open-switch-confirm':
      showSwitchConfirm = !showSwitchConfirm;
      render();
      break;
    case 'close-switch-confirm':
      showSwitchConfirm = false;
      render();
      break;
    case 'confirm-switch': {
      const mode = target.dataset.mode === 'login_only' ? 'login_only' : 'switch';
      void handleStartSwitch(mode);
      break;
    }
    case 'cancel-switch':
      void handleCancelSwitch();
      break;
    case 'open-auth-url': {
      const url = target.dataset.url;
      if (url && canOpenLinks) void app.openLink({ url });
      break;
    }
    case 'dismiss-job':
      if (state?.switchJob) dismissedJobId = state.switchJob.id;
      render();
      break;
    case 'clear-error':
      uiError = null;
      render();
      break;
    case 'start-edit-label':
      editingEmail = target.dataset.email || null;
      confirmingDeleteEmail = null;
      render();
      rootEl.querySelector<HTMLInputElement>('input[name="label"]')?.focus();
      break;
    case 'cancel-edit-label':
      editingEmail = null;
      render();
      break;
    case 'ask-delete':
      confirmingDeleteEmail = target.dataset.email || null;
      editingEmail = null;
      render();
      break;
    case 'cancel-delete':
      confirmingDeleteEmail = null;
      render();
      break;
    case 'confirm-delete': {
      const email = target.dataset.email;
      if (email) void handleRemoveSnapshot(email);
      break;
    }
  }
});

rootEl.addEventListener('submit', (event) => {
  const form = (event.target as HTMLElement | null)?.closest<HTMLFormElement>(
    'form[data-form="edit-label"]',
  );
  if (!form) return;
  event.preventDefault();
  const email = form.dataset.email;
  const input = form.querySelector<HTMLInputElement>('input[name="label"]');
  if (email && input) void handleSaveLabel(email, input.value);
});

app.ontoolinput = () => {
  if (!state) {
    isLoadingInitial = true;
    render();
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    const payload = result.structuredContent as unknown as DashboardPayload;
    state = payload;
    isLoadingInitial = false;
    ensureSwitchPolling();
    render();
    if (payload.needsBackgroundRefresh && !isRefreshing && !isSwitchActive(payload.switchJob)) {
      void handleRefresh(true);
    }
  }
};

app.ontoolcancelled = () => {
  isLoadingInitial = false;
  isRefreshing = false;
  render();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

window.setInterval(updateLiveCountdowns, 1000);
syncLiveUsagePolling();

document.addEventListener('visibilitychange', () => {
  if (
    document.visibilityState === 'visible' &&
    livePollEnabled &&
    !isRefreshing &&
    !isMutating &&
    !editingEmail &&
    !confirmingDeleteEmail &&
    !isSwitchActive(state?.switchJob) &&
    state?.active.signedIn
  ) {
    void handleRefresh(true);
  }
});

render();

async function init() {
  try {
    await app.connect();
    applyHostContext(app.getHostContext());
    canOpenLinks = Boolean(app.getHostCapabilities()?.openLinks);

    window.setTimeout(() => {
      if (!state && !isRefreshing) {
        void handleRefresh();
      }
    }, 2500);
  } catch (err) {
    isLoadingInitial = false;
    uiError = err instanceof Error ? err.message : String(err);
    render();
  }
}

void init();
