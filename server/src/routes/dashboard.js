'use strict';

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const {
  db,
  SNAPSHOTS_DIR,
  nowMs,
  todayKey,
  normalizeDomain,
  expireActiveModes,
  getDevicePolicy,
  formatDeviceRow,
} = require('../db');
const { requireController, generatePairingCode, hashToken } = require('../auth');
const { isFcmEnabled, sendWakePush } = require('../fcm');

function createDashboardRouter(hub) {
  const router = express.Router();
  router.use(requireController);

  async function dispatchCommand(device, type, payload, createdBy, wakeImmediately = true) {
    const now = nowMs();
    const result = db.prepare(`
      INSERT INTO commands (device_id, type, payload_json, status, created_by, created_at)
      VALUES (?, ?, ?, 'pending', ?, ?)
    `).run(device.id, type, JSON.stringify(payload || {}), createdBy, now);
    const commandId = Number(result.lastInsertRowid);

    const commandObj = {
      id: commandId,
      type,
      payload: payload || {},
      createdAt: now,
    };

    let delivery = 'queued_for_sync';

    // 1. Try live WebSocket if device is connected (Active Mode)
    const wsSent = hub.sendToDevice(device.id, { type: 'command', command: commandObj });
    if (wsSent) {
      db.prepare(`UPDATE commands SET status = 'sent', delivered_at = ? WHERE id = ?`).run(now, commandId);
      delivery = 'websocket';
    } else if (wakeImmediately && device.fcm_token) {
      // 2. Otherwise try optional silent FCM push wake-up (zero idle battery drain)
      const pushRes = await sendWakePush(device.fcm_token, {
        action: 'COMMAND',
        commandId: String(commandId),
        commandType: type,
      });
      if (pushRes.sent) {
        db.prepare(`UPDATE commands SET status = 'sent', delivered_at = ? WHERE id = ?`).run(now, commandId);
        delivery = 'fcm_push';
      }
    }

    hub.broadcastToDashboards({
      type: 'command_created',
      deviceId: device.id,
      command: { ...commandObj, status: delivery === 'queued_for_sync' ? 'pending' : 'sent', delivery },
    });

    return { commandId, delivery };
  }

  function bumpRulesVersion(deviceId) {
    db.prepare(`UPDATE devices SET rules_version = rules_version + 1 WHERE id = ?`).run(deviceId);
  }

  function requireDeviceExists(req, res) {
    expireActiveModes();
    const device = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(req.params.id);
    if (!device) {
      res.status(404).json({ error: 'Device not found' });
      return null;
    }
    return device;
  }

  // System summary
  router.get('/summary', (req, res) => {
    expireActiveModes();
    const devices = db.prepare(`SELECT * FROM devices ORDER BY created_at ASC`).all();
    const today = todayKey();
    const totalUsageRow = db.prepare(`
      SELECT COALESCE(SUM(foreground_ms), 0) AS total_ms FROM usage_daily WHERE date = ?
    `).get(today);
    const unackAlerts = db.prepare(`SELECT COUNT(*) AS count FROM alerts WHERE acknowledged = 0`).get();

    const formatted = devices.map((d) => {
      const usageRow = db.prepare(`
        SELECT COALESCE(SUM(foreground_ms), 0) AS total_ms FROM usage_daily WHERE device_id = ? AND date = ?
      `).get(d.id, today);
      return {
        ...formatDeviceRow(d),
        realtimeConnected: hub.isDeviceConnected(d.id),
        todayScreenTimeMs: usageRow.total_ms,
      };
    });

    res.json({
      fcmEnabled: isFcmEnabled(),
      today,
      totalTodayMs: totalUsageRow.total_ms,
      deviceCount: devices.length,
      lockedCount: formatted.filter((d) => d.isLocked).length,
      activeModeCount: formatted.filter((d) => d.powerMode === 'active').length,
      unackAlertCount: unackAlerts.count,
      devices: formatted,
    });
  });

  // Pairing codes
  router.get('/pairing-codes', (req, res) => {
    const now = nowMs();
    const codes = db.prepare(`
      SELECT code, device_name, platform, created_at, expires_at, used_by_device_id
      FROM pairing_codes
      WHERE expires_at > ? OR used_by_device_id IS NOT NULL
      ORDER BY created_at DESC LIMIT 15
    `).all(now);
    res.json({ codes });
  });

  router.post('/pairing-codes', (req, res) => {
    const deviceName = String(req.body?.deviceName || '').trim().slice(0, 60) || 'New Device';
    const platform = req.body?.platform === 'macos' ? 'macos' : 'android';
    const code = generatePairingCode();
    const now = nowMs();
    const expiresAt = now + 15 * 60 * 1000;

    db.prepare(`
      INSERT INTO pairing_codes (code, device_name, platform, created_by, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(code, deviceName, platform, req.user.id, now, expiresAt);

    res.status(201).json({ code, deviceName, platform, expiresAt });
  });

  // Device detail
  router.get('/devices/:id', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const policy = getDevicePolicy(device.id);
    const today = todayKey();
    const todayUsage = db.prepare(`
      SELECT package_name, app_label, foreground_ms, launch_count
      FROM usage_daily WHERE device_id = ? AND date = ?
      ORDER BY foreground_ms DESC
    `).all(device.id, today);

    const recentCommands = db.prepare(`
      SELECT id, type, payload_json, status, result_message, created_at, delivered_at, completed_at
      FROM commands WHERE device_id = ? ORDER BY created_at DESC LIMIT 15
    `).all(device.id).map((c) => ({
      ...c,
      payload: JSON.parse(c.payload_json || '{}'),
    }));

    const unackAlerts = db.prepare(`
      SELECT * FROM alerts WHERE device_id = ? AND acknowledged = 0 ORDER BY created_at DESC LIMIT 10
    `).all(device.id);

    res.json({
      device: {
        ...formatDeviceRow(device),
        realtimeConnected: hub.isDeviceConnected(device.id),
      },
      policy,
      todayUsage: todayUsage.map((u) => ({
        packageName: u.package_name,
        appLabel: u.app_label || u.package_name,
        foregroundMs: u.foreground_ms,
        launchCount: u.launch_count,
      })),
      recentCommands,
      unackAlerts,
    });
  });

  router.patch('/devices/:id', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 60) : device.name;
    const ecoSyncMinutes =
      typeof req.body?.ecoSyncMinutes === 'number'
        ? Math.max(15, Math.min(180, Math.round(req.body.ecoSyncMinutes)))
        : device.eco_sync_minutes;
    const ecoWifiOnly =
      typeof req.body?.ecoWifiOnly === 'boolean' ? (req.body.ecoWifiOnly ? 1 : 0) : device.eco_wifi_only;

    db.prepare(`
      UPDATE devices
      SET name = ?, eco_sync_minutes = ?, eco_wifi_only = ?, rules_version = rules_version + 1
      WHERE id = ?
    `).run(name || device.name, ecoSyncMinutes, ecoWifiOnly, device.id);

    const updated = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(device.id);
    const payload = { ...formatDeviceRow(updated), realtimeConnected: hub.isDeviceConnected(device.id) };
    hub.broadcastToDashboards({ type: 'device_updated', device: payload });
    hub.sendToDevice(device.id, { type: 'policy_updated', policy: getDevicePolicy(device.id) });

    res.json({ device: payload });
  });

  router.delete('/devices/:id', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const snaps = db.prepare(`SELECT filename FROM snapshots WHERE device_id = ?`).all(device.id);
    for (const s of snaps) {
      const fp = path.join(SNAPSHOTS_DIR, s.filename);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }
    hub.disconnectDevice(device.id, 'device_removed');
    db.prepare(`DELETE FROM devices WHERE id = ?`).run(device.id);
    hub.broadcastToDashboards({ type: 'device_removed', deviceId: device.id });
    res.json({ ok: true });
  });

  // Power Mode toggle (Eco vs Active)
  router.post('/devices/:id/power-mode', async (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const mode = req.body?.mode === 'active' ? 'active' : 'eco';
    const durationMinutes = Math.max(5, Math.min(120, Number(req.body?.durationMinutes) || 15));
    const activeUntil = mode === 'active' ? nowMs() + durationMinutes * 60 * 1000 : null;

    db.prepare(`
      UPDATE devices
      SET power_mode = ?, active_until = ?, rules_version = rules_version + 1
      WHERE id = ?
    `).run(mode, activeUntil, device.id);

    const updated = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(device.id);
    let delivery = 'queued_for_sync';

    if (mode === 'active') {
      const cmd = await dispatchCommand(
        updated,
        'SET_POWER_MODE',
        { mode: 'active', activeUntil, durationMinutes },
        req.user.id,
        true
      );
      delivery = cmd.delivery;
    } else {
      // Switching to Eco immediately closes any open realtime socket to save battery
      const cmd = await dispatchCommand(updated, 'SET_POWER_MODE', { mode: 'eco', activeUntil: null }, req.user.id, false);
      delivery = cmd.delivery;
      hub.disconnectDevice(device.id, 'switched_to_eco');
    }

    const formatted = { ...formatDeviceRow(updated), realtimeConnected: hub.isDeviceConnected(device.id) };
    hub.broadcastToDashboards({ type: 'device_updated', device: formatted });
    res.json({ device: formatted, delivery });
  });

  // Remote Lock / Unlock Device
  router.post('/devices/:id/lock', async (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const locked = Boolean(req.body?.locked);
    const message =
      String(req.body?.message || '').trim().slice(0, 200) ||
      device.lock_message ||
      'Device locked by your accountability partner.';

    db.prepare(`
      UPDATE devices
      SET is_locked = ?, lock_message = ?, locked_at = ?, rules_version = rules_version + 1
      WHERE id = ?
    `).run(locked ? 1 : 0, message, locked ? nowMs() : null, device.id);

    const updated = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(device.id);
    const cmd = await dispatchCommand(
      updated,
      locked ? 'LOCK_DEVICE' : 'UNLOCK_DEVICE',
      { message },
      req.user.id,
      true
    );

    const formatted = { ...formatDeviceRow(updated), realtimeConnected: hub.isDeviceConnected(device.id) };
    hub.broadcastToDashboards({ type: 'device_updated', device: formatted });
    res.json({ device: formatted, delivery: cmd.delivery });
  });

  // Trigger instant policy sync
  router.post('/devices/:id/sync-now', async (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const cmd = await dispatchCommand(device, 'SYNC_NOW', {}, req.user.id, true);
    res.json(cmd);
  });

  // Request on-demand screen snapshot
  router.post('/devices/:id/snapshot', async (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const cmd = await dispatchCommand(device, 'TAKE_SNAPSHOT', { requestedAt: nowMs() }, req.user.id, true);
    res.json(cmd);
  });

  // Generate one-time emergency uninstall / release code controlled by friend
  router.post('/devices/:id/release-code', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const code = `${generatePairingCode()}-${generatePairingCode().slice(0, 3)}`;
    db.prepare(`UPDATE devices SET release_code_hash = ? WHERE id = ?`).run(hashToken(code), device.id);
    res.json({ releaseCode: code });
  });

  // App rules
  router.get('/devices/:id/app-rules', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;
    const rules = db.prepare(`
      SELECT id, package_name AS packageName, app_label AS appLabel, blocked, daily_limit_minutes AS dailyLimitMinutes, updated_at AS updatedAt
      FROM app_rules WHERE device_id = ? ORDER BY blocked DESC, app_label ASC, package_name ASC
    `).all(device.id).map((r) => ({ ...r, blocked: Boolean(r.blocked) }));
    res.json({ rules });
  });

  router.post('/devices/:id/app-rules', async (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const packageName = String(req.body?.packageName || '').trim();
    const appLabel = String(req.body?.appLabel || '').trim().slice(0, 80) || packageName;
    const blocked = req.body?.blocked !== false;
    const dailyLimitMinutes =
      req.body?.dailyLimitMinutes === null || req.body?.dailyLimitMinutes === '' || req.body?.dailyLimitMinutes === undefined
        ? null
        : Math.max(0, Math.min(1440, Math.round(Number(req.body.dailyLimitMinutes))));

    if (!packageName || packageName.length > 160 || /\s/.test(packageName)) {
      return res.status(400).json({ error: 'Valid package name is required (e.g. com.instagram.android).' });
    }

    const now = nowMs();
    db.prepare(`
      INSERT INTO app_rules (device_id, package_name, app_label, blocked, daily_limit_minutes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id, package_name) DO UPDATE SET
        app_label = excluded.app_label,
        blocked = excluded.blocked,
        daily_limit_minutes = excluded.daily_limit_minutes,
        updated_at = excluded.updated_at
    `).run(device.id, packageName, appLabel, blocked ? 1 : 0, dailyLimitMinutes, now, now);

    bumpRulesVersion(device.id);
    const policy = getDevicePolicy(device.id);
    hub.sendToDevice(device.id, { type: 'policy_updated', policy });
    res.status(201).json({ policy });
  });

  router.delete('/devices/:id/app-rules/:packageName', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;
    db.prepare(`DELETE FROM app_rules WHERE device_id = ? AND package_name = ?`).run(
      device.id,
      req.params.packageName
    );
    bumpRulesVersion(device.id);
    const policy = getDevicePolicy(device.id);
    hub.sendToDevice(device.id, { type: 'policy_updated', policy });
    res.json({ policy });
  });

  // Domain / Website rules
  router.get('/devices/:id/domain-rules', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;
    const rules = db.prepare(`
      SELECT id, domain, blocked, updated_at AS updatedAt
      FROM domain_rules WHERE device_id = ? ORDER BY blocked DESC, domain ASC
    `).all(device.id).map((r) => ({ ...r, blocked: Boolean(r.blocked) }));
    res.json({ rules });
  });

  router.post('/devices/:id/domain-rules', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const domain = normalizeDomain(req.body?.domain);
    const blocked = req.body?.blocked !== false;
    if (!domain) {
      return res.status(400).json({ error: 'Please enter a valid domain (e.g. reddit.com).' });
    }

    const now = nowMs();
    db.prepare(`
      INSERT INTO domain_rules (device_id, domain, blocked, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(device_id, domain) DO UPDATE SET
        blocked = excluded.blocked,
        updated_at = excluded.updated_at
    `).run(device.id, domain, blocked ? 1 : 0, now, now);

    bumpRulesVersion(device.id);
    const policy = getDevicePolicy(device.id);
    hub.sendToDevice(device.id, { type: 'policy_updated', policy });
    res.status(201).json({ policy });
  });

  router.delete('/devices/:id/domain-rules/:domain', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;
    db.prepare(`DELETE FROM domain_rules WHERE device_id = ? AND domain = ?`).run(
      device.id,
      normalizeDomain(req.params.domain) || req.params.domain
    );
    bumpRulesVersion(device.id);
    const policy = getDevicePolicy(device.id);
    hub.sendToDevice(device.id, { type: 'policy_updated', policy });
    res.json({ policy });
  });

  // Quick rule presets
  router.post('/devices/:id/presets/:preset', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;
    const now = nowMs();
    const preset = req.params.preset;

    const isMac = device.platform === 'macos';
    const presets = {
      'block-social': {
        apps: isMac
          ? [
              ['com.hnc.Discord', 'Discord'],
              ['net.whatsapp.WhatsApp', 'WhatsApp'],
              ['ru.keepcoder.Telegram', 'Telegram'],
            ]
          : [
              ['com.instagram.android', 'Instagram'],
              ['com.zhiliaoapp.musically', 'TikTok'],
              ['com.twitter.android', 'X / Twitter'],
              ['com.reddit.frontpage', 'Reddit'],
              ['com.facebook.katana', 'Facebook'],
            ],
        domains: ['instagram.com', 'tiktok.com', 'x.com', 'twitter.com', 'reddit.com', 'facebook.com'],
      },
      'block-video': {
        apps: isMac
          ? [
              ['com.apple.TV', 'Apple TV'],
              ['com.spotify.client', 'Spotify'],
              ['com.netflix.Netflix', 'Netflix'],
            ]
          : [
              ['com.google.android.youtube', 'YouTube'],
              ['com.netflix.mediaclient', 'Netflix'],
              ['tv.twitch.android.app', 'Twitch'],
            ],
        domains: ['youtube.com', 'netflix.com', 'twitch.tv'],
      },
    };

    if (preset === 'unlock-all') {
      db.prepare(`UPDATE app_rules SET blocked = 0, updated_at = ? WHERE device_id = ?`).run(now, device.id);
      db.prepare(`UPDATE domain_rules SET blocked = 0, updated_at = ? WHERE device_id = ?`).run(now, device.id);
    } else if (presets[preset]) {
      const insertApp = db.prepare(`
        INSERT INTO app_rules (device_id, package_name, app_label, blocked, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?)
        ON CONFLICT(device_id, package_name) DO UPDATE SET blocked = 1, updated_at = excluded.updated_at
      `);
      for (const [pkg, label] of presets[preset].apps) {
        insertApp.run(device.id, pkg, label, now, now);
      }
      const insertDomain = db.prepare(`
        INSERT INTO domain_rules (device_id, domain, blocked, created_at, updated_at)
        VALUES (?, ?, 1, ?, ?)
        ON CONFLICT(device_id, domain) DO UPDATE SET blocked = 1, updated_at = excluded.updated_at
      `);
      for (const domain of presets[preset].domains) {
        insertDomain.run(device.id, domain, now, now);
      }
    } else {
      return res.status(400).json({ error: 'Unknown preset' });
    }

    bumpRulesVersion(device.id);
    const policy = getDevicePolicy(device.id);
    hub.sendToDevice(device.id, { type: 'policy_updated', policy });
    res.json({ policy });
  });

  // Usage analytics (daily breakdown + 7-day history)
  router.get('/devices/:id/usage', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || ''))
      ? String(req.query.date)
      : todayKey();

    const apps = db.prepare(`
      SELECT package_name AS packageName, app_label AS appLabel, foreground_ms AS foregroundMs, launch_count AS launchCount
      FROM usage_daily WHERE device_id = ? AND date = ?
      ORDER BY foreground_ms DESC
    `).all(device.id, date);

    const trend = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = todayKey(d);
      const row = db.prepare(`
        SELECT COALESCE(SUM(foreground_ms), 0) AS total_ms FROM usage_daily WHERE device_id = ? AND date = ?
      `).get(device.id, key);
      trend.push({ date: key, totalMs: row.total_ms });
    }

    const totalMs = apps.reduce((sum, a) => sum + a.foregroundMs, 0);
    res.json({ date, totalMs, apps, trend });
  });

  // History log
  router.get('/devices/:id/history', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const limit = Math.max(10, Math.min(200, Number(req.query.limit) || 80));
    const typeFilter = ['app', 'web', 'block', 'system'].includes(req.query.type) ? req.query.type : null;

    const events = typeFilter
      ? db.prepare(`
          SELECT * FROM history_events WHERE device_id = ? AND event_type = ?
          ORDER BY occurred_at DESC LIMIT ?
        `).all(device.id, typeFilter, limit)
      : db.prepare(`
          SELECT * FROM history_events WHERE device_id = ?
          ORDER BY occurred_at DESC LIMIT ?
        `).all(device.id, limit);

    res.json({
      events: events.map((e) => ({
        id: e.id,
        eventType: e.event_type,
        target: e.target,
        label: e.label,
        durationMs: e.duration_ms,
        blocked: Boolean(e.blocked),
        occurredAt: e.occurred_at,
      })),
    });
  });

  // Snapshots
  router.get('/devices/:id/snapshots', (req, res) => {
    const device = requireDeviceExists(req, res);
    if (!device) return;

    const rows = db.prepare(`
      SELECT id, mime_type AS mimeType, size_bytes AS sizeBytes, active_app AS activeApp, captured_at AS capturedAt
      FROM snapshots WHERE device_id = ? ORDER BY captured_at DESC LIMIT 40
    `).all(device.id);

    res.json({
      snapshots: rows.map((s) => ({
        ...s,
        url: `/api/dashboard/snapshots/${s.id}/image`,
      })),
    });
  });

  router.get('/snapshots/:snapshotId/image', (req, res) => {
    const row = db.prepare(`SELECT * FROM snapshots WHERE id = ?`).get(req.params.snapshotId);
    if (!row) return res.status(404).json({ error: 'Snapshot not found' });

    const filePath = path.join(SNAPSHOTS_DIR, path.basename(row.filename));
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Snapshot file missing' });

    res.setHeader('Content-Type', row.mime_type || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=300');
    fs.createReadStream(filePath).pipe(res);
  });

  router.delete('/snapshots/:snapshotId', (req, res) => {
    const row = db.prepare(`SELECT * FROM snapshots WHERE id = ?`).get(req.params.snapshotId);
    if (!row) return res.status(404).json({ error: 'Snapshot not found' });

    const filePath = path.join(SNAPSHOTS_DIR, path.basename(row.filename));
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    db.prepare(`DELETE FROM snapshots WHERE id = ?`).run(row.id);
    res.json({ ok: true });
  });

  // Alerts
  router.get('/alerts', (req, res) => {
    const includeAck = req.query.all === '1';
    const rows = includeAck
      ? db.prepare(`
          SELECT a.*, d.name AS device_name FROM alerts a
          JOIN devices d ON d.id = a.device_id
          ORDER BY a.created_at DESC LIMIT 100
        `).all()
      : db.prepare(`
          SELECT a.*, d.name AS device_name FROM alerts a
          JOIN devices d ON d.id = a.device_id
          WHERE a.acknowledged = 0
          ORDER BY a.created_at DESC LIMIT 100
        `).all();
    res.json({
      alerts: rows.map((a) => ({
        id: a.id,
        deviceId: a.device_id,
        deviceName: a.device_name,
        severity: a.severity,
        code: a.code,
        message: a.message,
        acknowledged: Boolean(a.acknowledged),
        createdAt: a.created_at,
      })),
    });
  });

  router.post('/alerts/:alertId/ack', (req, res) => {
    db.prepare(`UPDATE alerts SET acknowledged = 1 WHERE id = ?`).run(req.params.alertId);
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createDashboardRouter };
