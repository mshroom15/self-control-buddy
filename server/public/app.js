'use strict';

const state = {
  user: null,
  needsSetup: false,
  fcmEnabled: false,
  devices: [],
  selectedDeviceId: null,
  activeTab: 'overview',
  deviceDetail: null,
  usage: null,
  snapshots: [],
  history: [],
  alerts: [],
  ws: null,
  countdownTimer: null,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function esc(str) {
  const div = document.createElement('div');
  div.textContent = str == null ? '' : String(str);
  return div.innerHTML;
}

function formatDuration(ms) {
  const totalMin = Math.round((ms || 0) / 60000);
  if (totalMin < 1) return '<1m';
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function formatRelative(ts) {
  if (!ts) return 'Never';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

function toast(message, isError = false) {
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = message;
  $('#toast-root').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

async function api(path, options = {}) {
  const opts = {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  };
  if (opts.body && typeof opts.body !== 'string') {
    opts.body = JSON.stringify(opts.body);
  }
  const resp = await fetch(path, opts);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `Request failed (${resp.status})`);
  }
  return data;
}

// ---------- Auth ----------
async function init() {
  bindEvents();
  try {
    const status = await api('/api/auth/status');
    state.needsSetup = status.needsSetup;
    if (status.authenticated && status.user) {
      state.user = status.user;
      showApp();
    } else {
      showAuth(status.needsSetup);
    }
  } catch (err) {
    showAuth(false);
    toast(err.message, true);
  }
}

function showAuth(needsSetup) {
  $('#auth-view').classList.remove('hidden');
  $('#app-view').classList.add('hidden');
  state.needsSetup = needsSetup;
  $('#auth-heading').textContent = needsSetup ? 'Create partner account' : 'Sign in';
  $('#auth-subtitle').textContent = needsSetup
    ? 'Set up the accountability partner login. Only this account can unlock devices or change rules.'
    : 'Manage paired devices, Eco/Active power modes, app limits, and remote lockouts.';
  $('#auth-name-group').classList.toggle('hidden', !needsSetup);
  $('#auth-submit').textContent = needsSetup ? 'Create account' : 'Sign in';
  $('#auth-error').classList.add('hidden');
}

async function showApp() {
  $('#auth-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');
  $('#user-name').textContent = state.user.displayName || state.user.email;
  connectDashboardWs();
  await loadSummary();
}

function connectDashboardWs() {
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws/dashboard`);
  state.ws = ws;

  ws.onopen = () => {
    $('#ws-status').textContent = 'Dashboard live';
    $('#ws-status').style.color = 'var(--eco)';
  };
  ws.onclose = () => {
    $('#ws-status').textContent = 'Reconnecting…';
    $('#ws-status').style.color = 'var(--ink-muted)';
    if (state.user) setTimeout(connectDashboardWs, 4000);
  };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      handleWsEvent(msg);
    } catch {}
  };
}

function handleWsEvent(msg) {
  if (msg.type === 'device_paired' || msg.type === 'device_removed') {
    loadSummary();
  } else if (msg.type === 'device_updated' && msg.device) {
    const idx = state.devices.findIndex((d) => d.id === msg.device.id);
    if (idx !== -1) state.devices[idx] = { ...state.devices[idx], ...msg.device };
    else state.devices.push(msg.device);
    renderDeviceList();
    if (state.selectedDeviceId === msg.device.id && state.deviceDetail) {
      state.deviceDetail.device = { ...state.deviceDetail.device, ...msg.device };
      renderTopbar();
      renderOverview();
    }
  } else if (msg.type === 'snapshot_created' && msg.deviceId === state.selectedDeviceId) {
    toast('New screen snapshot received');
    loadSnapshots();
  } else if (msg.type === 'command_updated' && msg.deviceId === state.selectedDeviceId) {
    if (msg.status === 'failed') toast(msg.resultMessage || 'Command failed on device', true);
  }
}

// ---------- Data loading ----------
async function loadSummary() {
  const data = await api('/api/dashboard/summary');
  state.fcmEnabled = data.fcmEnabled;
  state.devices = data.devices || [];

  const badge = $('#nav-alert-badge');
  badge.textContent = String(data.unackAlertCount || 0);
  badge.classList.toggle('hidden', !data.unackAlertCount);

  if (state.devices.length === 0) {
    state.selectedDeviceId = null;
    $('#no-device-state').classList.remove('hidden');
    $('#device-workspace').classList.add('hidden');
    renderDeviceList();
    return;
  }

  $('#no-device-state').classList.add('hidden');
  $('#device-workspace').classList.remove('hidden');

  if (!state.selectedDeviceId || !state.devices.some((d) => d.id === state.selectedDeviceId)) {
    state.selectedDeviceId = state.devices[0].id;
  }

  renderDeviceList();
  await loadSelectedDevice();
}

async function loadSelectedDevice() {
  if (!state.selectedDeviceId) return;
  const id = state.selectedDeviceId;
  const [detail, usage, snapshots, history, alerts] = await Promise.all([
    api(`/api/dashboard/devices/${id}`),
    api(`/api/dashboard/devices/${id}/usage`),
    api(`/api/dashboard/devices/${id}/snapshots`),
    api(`/api/dashboard/devices/${id}/history?type=${encodeURIComponent($('#history-filter').value)}`),
    api('/api/dashboard/alerts'),
  ]);

  state.deviceDetail = detail;
  state.usage = usage;
  state.snapshots = snapshots.snapshots || [];
  state.history = history.events || [];
  state.alerts = alerts.alerts || [];

  const badge = $('#nav-alert-badge');
  badge.textContent = String(state.alerts.length);
  badge.classList.toggle('hidden', state.alerts.length === 0);

  renderTopbar();
  renderOverview();
  renderAppRules();
  renderDomainRules();
  renderSnapshots();
  renderActivity();
  renderSettings();
}

async function loadSnapshots() {
  if (!state.selectedDeviceId) return;
  const res = await api(`/api/dashboard/devices/${state.selectedDeviceId}/snapshots`);
  state.snapshots = res.snapshots || [];
  renderSnapshots();
}

async function loadHistory() {
  if (!state.selectedDeviceId) return;
  const filter = $('#history-filter').value;
  const res = await api(`/api/dashboard/devices/${state.selectedDeviceId}/history?type=${encodeURIComponent(filter)}`);
  state.history = res.events || [];
  renderActivity();
}

// ---------- Rendering ----------
function renderDeviceList() {
  const root = $('#device-list');
  if (state.devices.length === 0) {
    root.innerHTML = `<div class="muted small" style="padding:4px;">No devices yet</div>`;
    return;
  }
  root.innerHTML = state.devices
    .map((d) => {
      const dotClass = d.isLocked ? 'dot-locked' : d.powerMode === 'active' ? 'dot-active' : 'dot-eco';
      const bat = d.batteryLevel != null ? `${d.batteryLevel}%${d.isCharging ? '⚡' : ''}` : '—';
      const selected = d.id === state.selectedDeviceId ? 'selected' : '';
      return `
        <button class="device-item ${selected}" data-device-id="${esc(d.id)}" type="button">
          <div class="device-item-info">
            <div class="device-item-name">${esc(d.name)}</div>
            <div class="device-item-meta">
              <span class="dot ${dotClass}"></span>
              <span>${d.isLocked ? 'Locked' : d.powerMode === 'active' ? 'Active' : 'Eco'} · ${bat}</span>
            </div>
          </div>
        </button>
      `;
    })
    .join('');

  root.querySelectorAll('.device-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedDeviceId = btn.dataset.deviceId;
      $('.sidebar').classList.remove('open');
      renderDeviceList();
      loadSelectedDevice();
    });
  });
}

function renderTopbar() {
  const d = state.deviceDetail?.device;
  if (!d) return;

  $('#device-title').textContent = d.name;
  const bat = d.batteryLevel != null ? `${d.batteryLevel}% battery${d.isCharging ? ' (charging)' : ''}` : 'Battery unknown';
  const modelPart = d.model ? `${d.model} · ` : '';
  $('#device-meta').textContent = `${modelPart}${bat} · Last seen ${formatRelative(d.lastSeenAt)}`;

  const pill = $('#device-status-pill');
  if (d.powerMode === 'active') {
    pill.textContent = d.realtimeConnected ? 'Active · Live' : 'Active · Waking';
    pill.className = 'status-pill status-active';
  } else {
    pill.textContent = `Eco · every ${d.ecoSyncMinutes}m`;
    pill.className = 'status-pill status-eco';
  }

  $('#device-lock-pill').classList.toggle('hidden', !d.isLocked);
  $('#btn-mode-eco').classList.toggle('active', d.powerMode !== 'active');
  $('#btn-mode-active').classList.toggle('active', d.powerMode === 'active');

  const lockBtn = $('#btn-toggle-lock');
  if (d.isLocked) {
    lockBtn.textContent = 'Unlock device';
    lockBtn.className = 'btn btn-secondary';
  } else {
    lockBtn.textContent = 'Lock device';
    lockBtn.className = 'btn btn-danger';
  }

  updateActiveBanner(d);
}

function updateActiveBanner(device) {
  if (state.countdownTimer) {
    clearInterval(state.countdownTimer);
    state.countdownTimer = null;
  }
  const banner = $('#active-banner');
  if (device.powerMode !== 'active' || !device.activeUntil) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');

  const tick = () => {
    const rem = device.activeUntil - Date.now();
    if (rem <= 0) {
      $('#active-countdown').textContent = 'Reverting to Eco Mode…';
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
      setTimeout(() => loadSelectedDevice(), 1500);
      return;
    }
    const mins = Math.floor(rem / 60000);
    const secs = Math.floor((rem % 60000) / 1000);
    $('#active-countdown').textContent = `Auto-revert to Eco in ${mins}:${String(secs).padStart(2, '0')}`;
  };
  tick();
  state.countdownTimer = setInterval(tick, 1000);
}

function renderOverview() {
  const d = state.deviceDetail?.device;
  const policy = state.deviceDetail?.policy;
  const usage = state.usage;
  if (!d || !policy || !usage) return;

  const blockedApps = policy.appRules.filter((r) => r.blocked).length;
  const blockedDomains = policy.domainRules.filter((r) => r.blocked).length;

  $('#kpi-screen-time').textContent = formatDuration(usage.totalMs);
  $('#kpi-screen-sub').textContent = `${usage.apps.length} apps recorded today`;

  $('#kpi-rules').textContent = `${blockedApps + blockedDomains}`;
  $('#kpi-rules-sub').textContent = `${blockedApps} apps · ${blockedDomains} websites blocked`;

  $('#kpi-battery').textContent = d.batteryLevel != null ? `${d.batteryLevel}%` : '—';
  $('#kpi-battery-sub').textContent =
    d.powerMode === 'active'
      ? 'Active Mode (higher battery use)'
      : `Eco Mode · batch every ${d.ecoSyncMinutes}m`;

  $('#kpi-last-app').textContent = d.currentAppLabel || d.currentAppPackage || 'None yet';
  $('#kpi-last-app-sub').textContent = d.currentUrl ? d.currentUrl : `Last sync ${formatRelative(d.lastSeenAt)}`;

  // 7-day trend bars
  const maxTrend = Math.max(1, ...usage.trend.map((t) => t.totalMs));
  $('#trend-chart').innerHTML = usage.trend
    .map((t, idx) => {
      const pct = Math.max(4, Math.round((t.totalMs / maxTrend) * 100));
      const dayLabel = new Date(`${t.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' });
      return `
        <div class="trend-col ${idx === usage.trend.length - 1 ? 'today' : ''}" title="${t.date}: ${formatDuration(t.totalMs)}">
          <span class="trend-val">${formatDuration(t.totalMs)}</span>
          <div class="trend-bar-track">
            <div class="trend-bar" style="height:${pct}%"></div>
          </div>
          <span class="trend-day">${dayLabel}</span>
        </div>
      `;
    })
    .join('');

  // Permissions checklist (platform-aware for Android vs macOS)
  const isMac = d.platform === 'macos';
  const perms = d.permissions || {};
  const permItems = isMac
    ? [
        ['Hosts Guard (/etc/hosts)', perms.hostsGuard],
        ['Root LaunchDaemon', perms.launchDaemon],
        ['GUI Session Agent', perms.sessionAgent],
        ['Screen Recording', perms.screenRecording],
        ['Browser Automation', perms.automationOk],
        ['Standard Account Guard', perms.standardAccount],
      ]
    : [
        ['Usage Access', perms.usageAccess],
        ['Accessibility', perms.accessibility],
        ['Lock Overlay', perms.overlay],
        ['DNS VPN Filter', perms.vpn],
        ['Battery Exempt', perms.batteryExempt],
        ['Device Admin / Owner', perms.deviceOwner || perms.deviceAdmin],
      ];
  const pkgInput = $('#app-pkg-input');
  if (pkgInput) {
    pkgInput.placeholder = isMac
      ? 'Bundle ID (e.g. com.hnc.Discord)'
      : 'Package name (e.g. com.instagram.android)';
  }
  $('#permissions-list').innerHTML = permItems
    .map(([label, ok]) => {
      const statusHtml = ok
        ? `<span class="perm-ok">Active</span>`
        : ok === false
          ? `<span class="perm-warn">Off</span>`
          : `<span class="muted small">Pending</span>`;
      return `<div class="perm-item"><span>${esc(label)}</span>${statusHtml}</div>`;
    })
    .join('');

  // Top apps today
  const blockedMap = new Map(policy.appRules.map((r) => [r.packageName, r.blocked]));
  const maxApp = Math.max(1, ...usage.apps.map((a) => a.foregroundMs));
  if (usage.apps.length === 0) {
    $('#top-apps-list').innerHTML = `<p class="muted small">No app usage synced for today yet.</p>`;
  } else {
    $('#top-apps-list').innerHTML = usage.apps
      .slice(0, 10)
      .map((a) => {
        const pct = Math.max(3, Math.round((a.foregroundMs / maxApp) * 100));
        const isBlocked = blockedMap.get(a.packageName) === true;
        return `
          <div class="usage-row">
            <div class="usage-name">
              <div class="usage-app-label">${esc(a.appLabel || a.packageName)}</div>
              <div class="usage-app-pkg">${esc(a.packageName)}</div>
            </div>
            <div class="usage-track">
              <div class="usage-fill ${isBlocked ? 'blocked' : ''}" style="width:${pct}%"></div>
            </div>
            <div class="usage-time">${formatDuration(a.foregroundMs)}</div>
            <button class="btn btn-sm ${isBlocked ? 'btn-secondary' : 'btn-danger-outline'}" data-quick-app="${esc(a.packageName)}" data-quick-label="${esc(a.appLabel || a.packageName)}" data-quick-block="${isBlocked ? '0' : '1'}" type="button">
              ${isBlocked ? 'Unblock' : 'Block'}
            </button>
          </div>
        `;
      })
      .join('');

    $('#top-apps-list').querySelectorAll('[data-quick-app]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/dashboard/devices/${d.id}/app-rules`, {
          method: 'POST',
          body: {
            packageName: btn.dataset.quickApp,
            appLabel: btn.dataset.quickLabel,
            blocked: btn.dataset.quickBlock === '1',
          },
        });
        toast(btn.dataset.quickBlock === '1' ? `${btn.dataset.quickLabel} blocked` : `${btn.dataset.quickLabel} unblocked`);
        await loadSelectedDevice();
      });
    });
  }
}

function renderAppRules() {
  const rules = state.deviceDetail?.policy?.appRules || [];
  const tbody = $('#app-rules-tbody');
  if (rules.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="muted small">No app rules configured yet. Add a package above or click a preset.</td></tr>`;
    return;
  }
  tbody.innerHTML = rules
    .map(
      (r) => `
      <tr>
        <td><strong>${esc(r.appLabel || r.packageName)}</strong></td>
        <td class="mono small muted">${esc(r.packageName)}</td>
        <td>${r.dailyLimitMinutes != null ? `${r.dailyLimitMinutes} min/day` : '—'}</td>
        <td><span class="status-pill ${r.blocked ? 'status-locked' : 'status-eco'}">${r.blocked ? 'Blocked' : 'Allowed'}</span></td>
        <td class="right">
          <div class="row-actions">
            <button class="btn btn-sm btn-secondary" data-toggle-app="${esc(r.packageName)}" data-label="${esc(r.appLabel)}" data-limit="${r.dailyLimitMinutes ?? ''}" data-next="${r.blocked ? '0' : '1'}" type="button">${r.blocked ? 'Unblock' : 'Block'}</button>
            <button class="btn btn-sm btn-ghost" data-del-app="${esc(r.packageName)}" type="button">Delete</button>
          </div>
        </td>
      </tr>
    `
    )
    .join('');

  tbody.querySelectorAll('[data-toggle-app]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/dashboard/devices/${state.selectedDeviceId}/app-rules`, {
        method: 'POST',
        body: {
          packageName: btn.dataset.toggleApp,
          appLabel: btn.dataset.label,
          dailyLimitMinutes: btn.dataset.limit === '' ? null : Number(btn.dataset.limit),
          blocked: btn.dataset.next === '1',
        },
      });
      await loadSelectedDevice();
    });
  });

  tbody.querySelectorAll('[data-del-app]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/dashboard/devices/${state.selectedDeviceId}/app-rules/${encodeURIComponent(btn.dataset.delApp)}`, {
        method: 'DELETE',
      });
      await loadSelectedDevice();
    });
  });
}

function renderDomainRules() {
  const rules = state.deviceDetail?.policy?.domainRules || [];
  const tbody = $('#domain-rules-tbody');
  if (rules.length === 0) {
    tbody.innerHTML = `<tr><td colspan="3" class="muted small">No website rules configured yet.</td></tr>`;
    return;
  }
  tbody.innerHTML = rules
    .map(
      (r) => `
      <tr>
        <td class="mono">${esc(r.domain)}</td>
        <td><span class="status-pill ${r.blocked ? 'status-locked' : 'status-eco'}">${r.blocked ? 'Blocked' : 'Allowed'}</span></td>
        <td class="right">
          <div class="row-actions">
            <button class="btn btn-sm btn-secondary" data-toggle-dom="${esc(r.domain)}" data-next="${r.blocked ? '0' : '1'}" type="button">${r.blocked ? 'Unblock' : 'Block'}</button>
            <button class="btn btn-sm btn-ghost" data-del-dom="${esc(r.domain)}" type="button">Delete</button>
          </div>
        </td>
      </tr>
    `
    )
    .join('');

  tbody.querySelectorAll('[data-toggle-dom]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/dashboard/devices/${state.selectedDeviceId}/domain-rules`, {
        method: 'POST',
        body: { domain: btn.dataset.toggleDom, blocked: btn.dataset.next === '1' },
      });
      await loadSelectedDevice();
    });
  });

  tbody.querySelectorAll('[data-del-dom]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/dashboard/devices/${state.selectedDeviceId}/domain-rules/${encodeURIComponent(btn.dataset.delDom)}`, {
        method: 'DELETE',
      });
      await loadSelectedDevice();
    });
  });
}

function renderSnapshots() {
  const grid = $('#snapshots-grid');
  if (state.snapshots.length === 0) {
    grid.innerHTML = `<p class="muted small">No snapshots captured yet. Click "Request snapshot" (delivered instantly in Active Mode or via optional FCM wake-up).</p>`;
    return;
  }
  grid.innerHTML = state.snapshots
    .map(
      (s) => `
      <article class="snap-card">
        <img class="snap-thumb" src="${esc(s.url)}" alt="Snapshot from ${new Date(s.capturedAt).toLocaleString()}" data-snap-url="${esc(s.url)}" data-snap-cap="${esc(`${new Date(s.capturedAt).toLocaleString()}${s.activeApp ? ` · ${s.activeApp}` : ''}`)}" />
        <div class="snap-meta">
          <div>
            <div><strong>${esc(s.activeApp || 'Screen')}</strong></div>
            <div class="muted small">${formatRelative(s.capturedAt)} · ${Math.round(s.sizeBytes / 1024)} KB</div>
          </div>
          <button class="btn btn-sm btn-ghost" data-del-snap="${esc(s.id)}" type="button">Delete</button>
        </div>
      </article>
    `
    )
    .join('');

  grid.querySelectorAll('[data-snap-url]').forEach((img) => {
    img.addEventListener('click', () => {
      $('#lightbox-img').src = img.dataset.snapUrl;
      $('#lightbox-caption').textContent = img.dataset.snapCap;
      $('#lightbox-modal').classList.remove('hidden');
    });
  });
  grid.querySelectorAll('[data-del-snap]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/dashboard/snapshots/${btn.dataset.delSnap}`, { method: 'DELETE' });
      await loadSnapshots();
    });
  });
}

function renderActivity() {
  const alertsRoot = $('#alerts-list');
  if (state.alerts.length === 0) {
    alertsRoot.innerHTML = `<p class="muted small">No active tamper or battery alerts.</p>`;
  } else {
    alertsRoot.innerHTML = state.alerts
      .map(
        (a) => `
        <div class="alert-card ${a.severity === 'critical' ? 'critical' : ''}">
          <div>
            <strong>${esc(a.deviceName)}</strong> — ${esc(a.message)}
            <div class="muted small">${formatRelative(a.createdAt)}</div>
          </div>
          <button class="btn btn-sm btn-secondary" data-ack-alert="${a.id}" type="button">Acknowledge</button>
        </div>
      `
      )
      .join('');
    alertsRoot.querySelectorAll('[data-ack-alert]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/api/dashboard/alerts/${btn.dataset.ackAlert}/ack`, { method: 'POST' });
        await loadSelectedDevice();
      });
    });
  }

  const historyRoot = $('#history-list');
  if (state.history.length === 0) {
    historyRoot.innerHTML = `<p class="muted small">No history events recorded yet.</p>`;
  } else {
    historyRoot.innerHTML = state.history
      .map((e) => {
        const tagClass = e.eventType === 'block' || e.blocked ? 'tag-block' : e.eventType === 'web' ? 'tag-web' : '';
        return `
          <div class="history-row">
            <div class="history-main">
              <span class="tag ${tagClass}">${esc(e.eventType)}</span>
              <div>
                <div><strong>${esc(e.label || e.target)}</strong></div>
                <div class="mono small muted">${esc(e.target)}</div>
              </div>
            </div>
            <div class="muted small right">
              ${e.durationMs ? `${formatDuration(e.durationMs)} · ` : ''}${formatRelative(e.occurredAt)}
            </div>
          </div>
        `;
      })
      .join('');
  }
}

function renderSettings() {
  const d = state.deviceDetail?.device;
  if (!d) return;
  $('#setting-name').value = d.name;
  $('#setting-eco-interval').value = String(d.ecoSyncMinutes);
  $('#setting-wifi-only').checked = Boolean(d.ecoWifiOnly);
  $('#release-code-box').classList.add('hidden');
  $('#fcm-status-text').textContent = state.fcmEnabled
    ? 'FCM instant wake-up push is enabled on this server — Eco Mode devices wake instantly on urgent commands.'
    : 'FCM push is not configured (optional). Eco Mode delivers commands on the scheduled batch check-in, and Active Mode uses a live WebSocket.';
}

// ---------- Actions ----------
async function setPowerMode(mode, durationMinutes = 15) {
  if (!state.selectedDeviceId) return;
  const res = await api(`/api/dashboard/devices/${state.selectedDeviceId}/power-mode`, {
    method: 'POST',
    body: { mode, durationMinutes },
  });
  state.deviceDetail.device = res.device;
  const idx = state.devices.findIndex((d) => d.id === res.device.id);
  if (idx !== -1) state.devices[idx] = res.device;
  renderDeviceList();
  renderTopbar();
  renderOverview();

  const how =
    res.delivery === 'websocket'
      ? 'delivered live'
      : res.delivery === 'fcm_push'
        ? 'sent via push wake-up'
        : 'queued for next check-in';
  toast(mode === 'active' ? `Active Mode (${durationMinutes}m) ${how}` : `Switched to Eco Mode (${how})`);
}

async function requestSnapshot() {
  if (!state.selectedDeviceId) return;
  const res = await api(`/api/dashboard/devices/${state.selectedDeviceId}/snapshot`, { method: 'POST' });
  const msg =
    res.delivery === 'websocket'
      ? 'Snapshot requested live — waiting for upload…'
      : res.delivery === 'fcm_push'
        ? 'Wake push sent — snapshot will appear shortly'
        : 'Snapshot queued (will run on next check-in or switch to Active Mode)';
  toast(msg);
  switchTab('snapshots');
}

function switchTab(tab) {
  state.activeTab = tab;
  $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.tab === tab));
  $$('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== `tab-${tab}`));
  $('.sidebar').classList.remove('open');
}

// ---------- Event listeners ----------
function bindEvents() {
  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#auth-error').classList.add('hidden');
    try {
      const endpoint = state.needsSetup ? '/api/auth/setup' : '/api/auth/login';
      const body = {
        email: $('#auth-email').value.trim(),
        password: $('#auth-password').value,
      };
      if (state.needsSetup) body.displayName = $('#auth-name').value.trim();
      const res = await api(endpoint, { method: 'POST', body });
      state.user = res.user;
      await showApp();
    } catch (err) {
      $('#auth-error').textContent = err.message;
      $('#auth-error').classList.remove('hidden');
    }
  });

  $('#btn-logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    state.user = null;
    if (state.ws) try { state.ws.close(); } catch {}
    showAuth(false);
  });

  $$('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('#mobile-menu-open').addEventListener('click', () => $('.sidebar').classList.add('open'));
  $('#mobile-menu-close').addEventListener('click', () => $('.sidebar').classList.remove('open'));

  // Power mode controls
  $('#btn-mode-eco').addEventListener('click', () => setPowerMode('eco'));
  $('#btn-mode-active').addEventListener('click', () => {
    const mins = Number($('#active-duration-select').value) || 15;
    setPowerMode('active', mins);
  });
  $('#btn-extend-active').addEventListener('click', () => {
    const mins = Number($('#active-duration-select').value) || 15;
    setPowerMode('active', mins);
  });
  $('#btn-return-eco').addEventListener('click', () => setPowerMode('eco'));

  // Lock / Unlock
  $('#btn-toggle-lock').addEventListener('click', async () => {
    const d = state.deviceDetail?.device;
    if (!d) return;
    if (d.isLocked) {
      const res = await api(`/api/dashboard/devices/${d.id}/lock`, { method: 'POST', body: { locked: false } });
      state.deviceDetail.device = res.device;
      renderTopbar();
      toast(`Device unlocked (${res.delivery.replaceAll('_', ' ')})`);
    } else {
      $('#lock-modal').classList.remove('hidden');
    }
  });

  $('#lock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await api(`/api/dashboard/devices/${state.selectedDeviceId}/lock`, {
      method: 'POST',
      body: { locked: true, message: $('#lock-message-input').value.trim() },
    });
    $('#lock-modal').classList.add('hidden');
    state.deviceDetail.device = res.device;
    renderTopbar();
    toast(`Device lock command sent (${res.delivery.replaceAll('_', ' ')})`);
  });

  // Snapshots & sync
  $('#btn-quick-snapshot').addEventListener('click', requestSnapshot);
  $('#btn-take-snapshot').addEventListener('click', requestSnapshot);
  $('#btn-sync-now').addEventListener('click', async () => {
    const res = await api(`/api/dashboard/devices/${state.selectedDeviceId}/sync-now`, { method: 'POST' });
    toast(`Sync requested (${res.delivery.replaceAll('_', ' ')})`);
  });

  // Pairing modal
  const openPair = () => {
    $('#pair-result').classList.add('hidden');
    $('#pair-device-name').value = '';
    $('#pair-modal').classList.remove('hidden');
  };
  $('#btn-open-pair').addEventListener('click', openPair);
  $('#btn-empty-pair').addEventListener('click', openPair);

  $('#pair-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await api('/api/dashboard/pairing-codes', {
      method: 'POST',
      body: {
        deviceName: $('#pair-device-name').value.trim(),
        platform: $('#pair-platform').value,
      },
    });
    $('#pair-code-display').textContent = res.code;
    $('#pair-result').classList.remove('hidden');
  });

  // App rules
  $('#app-rule-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api(`/api/dashboard/devices/${state.selectedDeviceId}/app-rules`, {
        method: 'POST',
        body: {
          packageName: $('#app-pkg-input').value.trim(),
          appLabel: $('#app-label-input').value.trim(),
          dailyLimitMinutes: $('#app-limit-input').value === '' ? null : Number($('#app-limit-input').value),
          blocked: true,
        },
      });
      $('#app-rule-form').reset();
      toast('App rule saved');
      await loadSelectedDevice();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Domain rules
  $('#domain-rule-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api(`/api/dashboard/devices/${state.selectedDeviceId}/domain-rules`, {
        method: 'POST',
        body: { domain: $('#domain-input').value.trim(), blocked: true },
      });
      $('#domain-input').value = '';
      toast('Domain rule saved');
      await loadSelectedDevice();
    } catch (err) {
      toast(err.message, true);
    }
  });

  // Presets
  $$('[data-preset]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/dashboard/devices/${state.selectedDeviceId}/presets/${btn.dataset.preset}`, {
        method: 'POST',
      });
      toast('Preset applied');
      await loadSelectedDevice();
    });
  });

  // History filter & alerts refresh
  $('#history-filter').addEventListener('change', loadHistory);
  $('#btn-refresh-alerts').addEventListener('click', loadSelectedDevice);

  // Settings
  $('#device-settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api(`/api/dashboard/devices/${state.selectedDeviceId}`, {
      method: 'PATCH',
      body: {
        name: $('#setting-name').value.trim(),
        ecoSyncMinutes: Number($('#setting-eco-interval').value),
        ecoWifiOnly: $('#setting-wifi-only').checked,
      },
    });
    toast('Device settings saved');
    await loadSummary();
  });

  $('#btn-gen-release').addEventListener('click', async () => {
    const res = await api(`/api/dashboard/devices/${state.selectedDeviceId}/release-code`, { method: 'POST' });
    $('#release-code-box').textContent = res.releaseCode;
    $('#release-code-box').classList.remove('hidden');
  });

  $('#btn-delete-device').addEventListener('click', async () => {
    const name = state.deviceDetail?.device?.name || 'this device';
    if (!confirm(`Remove ${name} and delete all its usage logs and snapshots?`)) return;
    await api(`/api/dashboard/devices/${state.selectedDeviceId}`, { method: 'DELETE' });
    toast('Device removed');
    state.selectedDeviceId = null;
    await loadSummary();
  });

  // Close modals
  $$('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => $(`#${btn.dataset.closeModal}`).classList.add('hidden'));
  });
  $$('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });
}

init();
