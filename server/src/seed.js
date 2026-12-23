'use strict';

/**
 * Optional demo seed script.
 * Adds two realistic devices (Honor phone + Samsung tablet) with sample usage,
 * rules, history events, and one alert so the friend dashboard can be previewed immediately.
 * Usage: npm run seed
 */

const crypto = require('node:crypto');
const { db, nowMs, todayKey } = require('./db');
const { hashToken, hashPassword } = require('./auth');

const now = nowMs();

// Create demo friend account only if no users exist yet
const userCount = db.prepare(`SELECT COUNT(*) AS count FROM users`).get().count;
if (userCount === 0) {
  db.prepare(`
    INSERT INTO users (email, display_name, password_hash, role, created_at)
    VALUES (?, ?, ?, 'controller', ?)
  `).run('partner@example.com', 'Alex (Partner)', hashPassword('buddy-demo-123'), now);
  console.log('Seeded demo login -> partner@example.com / buddy-demo-123');
}

const existingDevices = db.prepare(`SELECT COUNT(*) AS count FROM devices`).get().count;
if (existingDevices > 0) {
  console.log('Devices already exist; skipping device seed.');
  process.exit(0);
}

const honorId = 'demo-honor-magic6';
const samsungId = 'demo-samsung-tabs9';

db.prepare(`
  INSERT INTO devices (
    id, name, model, platform, os_version, app_version, token_hash,
    battery_level, is_charging, power_mode, eco_sync_minutes, is_locked,
    current_app_package, current_app_label, permissions_json,
    last_seen_at, last_eco_sync_at, created_at
  ) VALUES (?, ?, ?, 'android', ?, '1.0.0', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
`).run(
  honorId,
  'Honor Phone',
  'HONOR Magic6 Pro',
  'Android 15 (MagicOS 9)',
  hashToken(crypto.randomBytes(24).toString('hex')),
  78,
  0,
  'eco',
  45,
  'com.android.chrome',
  'Chrome',
  JSON.stringify({ usageAccess: true, accessibility: true, overlay: true, vpn: true, batteryExempt: true, deviceAdmin: true, deviceOwner: false }),
  now - 14 * 60 * 1000,
  now - 14 * 60 * 1000,
  now - 5 * 86400 * 1000
);

db.prepare(`
  INSERT INTO devices (
    id, name, model, platform, os_version, app_version, token_hash,
    battery_level, is_charging, power_mode, eco_sync_minutes, is_locked,
    current_app_package, current_app_label, permissions_json,
    last_seen_at, last_eco_sync_at, created_at
  ) VALUES (?, ?, ?, 'android', ?, '1.0.0', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
`).run(
  samsungId,
  'Samsung Tablet',
  'Galaxy Tab S9',
  'Android 14 (One UI 6.1)',
  hashToken(crypto.randomBytes(24).toString('hex')),
  92,
  1,
  'eco',
  60,
  'com.google.android.youtube',
  'YouTube',
  JSON.stringify({ usageAccess: true, accessibility: true, overlay: true, vpn: true, batteryExempt: false, deviceAdmin: true, deviceOwner: false }),
  now - 38 * 60 * 1000,
  now - 38 * 60 * 1000,
  now - 4 * 86400 * 1000
);

// Sample app & domain rules
const insertAppRule = db.prepare(`
  INSERT INTO app_rules (device_id, package_name, app_label, blocked, daily_limit_minutes, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
insertAppRule.run(honorId, 'com.instagram.android', 'Instagram', 1, 20, now, now);
insertAppRule.run(honorId, 'com.zhiliaoapp.musically', 'TikTok', 1, null, now, now);
insertAppRule.run(honorId, 'com.google.android.youtube', 'YouTube', 0, 45, now, now);
insertAppRule.run(samsungId, 'com.netflix.mediaclient', 'Netflix', 0, 60, now, now);

const insertDomainRule = db.prepare(`
  INSERT INTO domain_rules (device_id, domain, blocked, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?)
`);
insertDomainRule.run(honorId, 'reddit.com', 1, now, now);
insertDomainRule.run(honorId, 'x.com', 1, now, now);
insertDomainRule.run(honorId, 'tiktok.com', 1, now, now);
insertDomainRule.run(samsungId, 'reddit.com', 1, now, now);

// Sample usage for today and past 6 days
const insertUsage = db.prepare(`
  INSERT INTO usage_daily (device_id, date, package_name, app_label, foreground_ms, launch_count, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);

const honorApps = [
  ['com.google.android.youtube', 'YouTube', 54, 9],
  ['com.android.chrome', 'Chrome', 38, 16],
  ['com.whatsapp', 'WhatsApp', 29, 24],
  ['com.instagram.android', 'Instagram', 21, 7],
  ['md.obsidian', 'Obsidian', 44, 5],
];
const samsungApps = [
  ['md.obsidian', 'Obsidian', 68, 6],
  ['com.google.android.youtube', 'YouTube', 42, 4],
  ['com.samsung.android.app.notes', 'Samsung Notes', 35, 8],
  ['com.android.chrome', 'Chrome', 22, 5],
];

for (let i = 0; i < 7; i++) {
  const d = new Date();
  d.setDate(d.getDate() - i);
  const key = todayKey(d);
  const factor = i === 0 ? 1 : 0.65 + (i % 3) * 0.25;
  for (const [pkg, label, mins, launches] of honorApps) {
    insertUsage.run(honorId, key, pkg, label, Math.round(mins * factor * 60000), Math.max(1, Math.round(launches * factor)), now);
  }
  for (const [pkg, label, mins, launches] of samsungApps) {
    insertUsage.run(samsungId, key, pkg, label, Math.round(mins * factor * 60000), Math.max(1, Math.round(launches * factor)), now);
  }
}

// History events
const insertEvt = db.prepare(`
  INSERT INTO history_events (device_id, event_type, target, label, duration_ms, blocked, occurred_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`);
insertEvt.run(honorId, 'app', 'com.android.chrome', 'Chrome', 480000, 0, now - 14 * 60 * 1000);
insertEvt.run(honorId, 'web', 'github.com', 'github.com', null, 0, now - 18 * 60 * 1000);
insertEvt.run(honorId, 'block', 'reddit.com', 'Blocked via DNS VPN', null, 1, now - 25 * 60 * 1000);
insertEvt.run(honorId, 'block', 'com.instagram.android', 'Instagram', null, 1, now - 52 * 60 * 1000);
insertEvt.run(honorId, 'app', 'md.obsidian', 'Obsidian', 1520000, 0, now - 95 * 60 * 1000);
insertEvt.run(honorId, 'web', 'news.ycombinator.com', 'news.ycombinator.com', null, 0, now - 120 * 60 * 1000);

insertEvt.run(samsungId, 'app', 'com.samsung.android.app.notes', 'Samsung Notes', 1200000, 0, now - 40 * 60 * 1000);
insertEvt.run(samsungId, 'app', 'com.google.android.youtube', 'YouTube', 900000, 0, now - 75 * 60 * 1000);
insertEvt.run(samsungId, 'block', 'reddit.com', 'Blocked via DNS VPN', null, 1, now - 110 * 60 * 1000);

// Alert
db.prepare(`
  INSERT INTO alerts (device_id, severity, code, message, created_at)
  VALUES (?, 'warning', 'BATTERY_OPT_ACTIVE', 'Battery optimization is enabled on Samsung Tablet — One UI may pause Eco check-ins.', ?)
`).run(samsungId, now - 35 * 60 * 1000);

console.log('Seeded demo devices (Honor Phone + Samsung Tablet), rules, usage, history, and alert.');
