'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const SNAPSHOTS_DIR = path.join(DATA_DIR, 'snapshots');
const DB_PATH = path.join(DATA_DIR, 'buddy.sqlite');

fs.mkdirSync(SNAPSHOTS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
`);

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'controller',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pairing_codes (
      code TEXT PRIMARY KEY,
      device_name TEXT,
      platform TEXT NOT NULL DEFAULT 'android',
      created_by INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_by_device_id TEXT,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'android',
      os_version TEXT NOT NULL DEFAULT '',
      app_version TEXT NOT NULL DEFAULT '',
      token_hash TEXT NOT NULL UNIQUE,
      fcm_token TEXT,
      battery_level INTEGER,
      is_charging INTEGER NOT NULL DEFAULT 0,
      power_mode TEXT NOT NULL DEFAULT 'eco' CHECK (power_mode IN ('eco', 'active')),
      active_until INTEGER,
      eco_sync_minutes INTEGER NOT NULL DEFAULT 45,
      eco_wifi_only INTEGER NOT NULL DEFAULT 0,
      is_locked INTEGER NOT NULL DEFAULT 0,
      lock_message TEXT NOT NULL DEFAULT 'Device locked by your accountability partner.',
      locked_at INTEGER,
      current_app_package TEXT,
      current_app_label TEXT,
      current_url TEXT,
      permissions_json TEXT NOT NULL DEFAULT '{}',
      release_code_hash TEXT,
      rules_version INTEGER NOT NULL DEFAULT 1,
      last_seen_at INTEGER,
      last_eco_sync_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      package_name TEXT NOT NULL,
      app_label TEXT NOT NULL DEFAULT '',
      blocked INTEGER NOT NULL DEFAULT 1,
      daily_limit_minutes INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (device_id, package_name),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS domain_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      domain TEXT NOT NULL,
      blocked INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (device_id, domain),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS usage_daily (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      date TEXT NOT NULL,
      package_name TEXT NOT NULL,
      app_label TEXT NOT NULL DEFAULT '',
      foreground_ms INTEGER NOT NULL DEFAULT 0,
      launch_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      UNIQUE (device_id, date, package_name),
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS history_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      target TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER,
      blocked INTEGER NOT NULL DEFAULT 0,
      occurred_at INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_history_device_time
      ON history_events(device_id, occurred_at DESC);

    CREATE INDEX IF NOT EXISTS idx_usage_device_date
      ON usage_daily(device_id, date DESC);

    CREATE TABLE IF NOT EXISTS commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'completed', 'failed', 'expired')),
      result_message TEXT,
      created_by INTEGER,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      completed_at INTEGER,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_commands_device_status
      ON commands(device_id, status, created_at ASC);

    CREATE TABLE IF NOT EXISTS snapshots (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      command_id INTEGER,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
      size_bytes INTEGER NOT NULL,
      active_app TEXT,
      captured_at INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE,
      FOREIGN KEY (command_id) REFERENCES commands(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_device_time
      ON snapshots(device_id, captured_at DESC);

    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_id TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
      code TEXT NOT NULL,
      message TEXT NOT NULL,
      acknowledged INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_alerts_unack
      ON alerts(acknowledged, created_at DESC);
  `);
}

initSchema();

function nowMs() {
  return Date.now();
}

function todayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalizeDomain(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let value = raw.trim().toLowerCase();
  value = value.replace(/^https?:\/\//, '');
  value = value.split('/')[0].split('?')[0].split('#')[0];
  value = value.replace(/:\d+$/, '');
  value = value.replace(/^\.+|\.+$/g, '');
  if (value.startsWith('www.')) value = value.slice(4);
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(value)) return '';
  return value;
}

function expireActiveModes() {
  const now = nowMs();
  const rows = db.prepare(`
    SELECT id FROM devices
    WHERE power_mode = 'active' AND active_until IS NOT NULL AND active_until <= ?
  `).all(now);

  if (rows.length === 0) return [];

  const update = db.prepare(`
    UPDATE devices
    SET power_mode = 'eco', active_until = NULL, rules_version = rules_version + 1
    WHERE id = ?
  `);

  for (const row of rows) {
    update.run(row.id);
  }
  return rows.map((r) => r.id);
}

function getDevicePolicy(deviceId) {
  const device = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(deviceId);
  if (!device) return null;

  const appRules = db.prepare(`
    SELECT package_name, app_label, blocked, daily_limit_minutes, updated_at
    FROM app_rules WHERE device_id = ? ORDER BY package_name ASC
  `).all(deviceId);

  const domainRules = db.prepare(`
    SELECT domain, blocked, updated_at
    FROM domain_rules WHERE device_id = ? ORDER BY domain ASC
  `).all(deviceId);

  return {
    deviceId: device.id,
    rulesVersion: device.rules_version,
    powerMode: device.power_mode,
    activeUntil: device.active_until,
    ecoSyncMinutes: device.eco_sync_minutes,
    ecoWifiOnly: Boolean(device.eco_wifi_only),
    isLocked: Boolean(device.is_locked),
    lockMessage: device.lock_message,
    appRules: appRules.map((r) => ({
      packageName: r.package_name,
      appLabel: r.app_label,
      blocked: Boolean(r.blocked),
      dailyLimitMinutes: r.daily_limit_minutes,
      updatedAt: r.updated_at,
    })),
    domainRules: domainRules.map((r) => ({
      domain: r.domain,
      blocked: Boolean(r.blocked),
      updatedAt: r.updated_at,
    })),
    serverTime: nowMs(),
  };
}

function formatDeviceRow(row) {
  if (!row) return null;
  let permissions = {};
  try {
    permissions = JSON.parse(row.permissions_json || '{}');
  } catch {
    permissions = {};
  }
  const now = nowMs();
  const isActive = row.power_mode === 'active' && (!row.active_until || row.active_until > now);
  const expectedIntervalMs = isActive ? 2 * 60 * 1000 : Math.max(row.eco_sync_minutes * 2, 90) * 60 * 1000;
  const stale = row.last_seen_at ? now - row.last_seen_at > expectedIntervalMs : false;

  return {
    id: row.id,
    name: row.name,
    model: row.model,
    platform: row.platform,
    osVersion: row.os_version,
    appVersion: row.app_version,
    hasFcm: Boolean(row.fcm_token),
    batteryLevel: row.battery_level,
    isCharging: Boolean(row.is_charging),
    powerMode: isActive ? 'active' : 'eco',
    activeUntil: isActive ? row.active_until : null,
    ecoSyncMinutes: row.eco_sync_minutes,
    ecoWifiOnly: Boolean(row.eco_wifi_only),
    isLocked: Boolean(row.is_locked),
    lockMessage: row.lock_message,
    lockedAt: row.locked_at,
    currentAppPackage: row.current_app_package,
    currentAppLabel: row.current_app_label,
    currentUrl: row.current_url,
    permissions,
    rulesVersion: row.rules_version,
    lastSeenAt: row.last_seen_at,
    lastEcoSyncAt: row.last_eco_sync_at,
    stale,
    createdAt: row.created_at,
  };
}

module.exports = {
  db,
  DATA_DIR,
  SNAPSHOTS_DIR,
  DB_PATH,
  nowMs,
  todayKey,
  normalizeDomain,
  expireActiveModes,
  getDevicePolicy,
  formatDeviceRow,
};
