'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const {
  db,
  SNAPSHOTS_DIR,
  nowMs,
  todayKey,
  expireActiveModes,
  getDevicePolicy,
  formatDeviceRow,
} = require('../db');
const { generateToken, hashToken, requireDevice } = require('../auth');

function createDeviceRouter(hub) {
  const router = express.Router();

  // Pair a new Android or macOS device with a one-time code from friend's dashboard
  router.post('/pair', (req, res) => {
    const code = String(req.body?.code || '').trim().toUpperCase();
    if (!code) {
      return res.status(400).json({ error: 'Pairing code is required.' });
    }

    const row = db.prepare(`SELECT * FROM pairing_codes WHERE code = ?`).get(code);
    if (!row) {
      return res.status(404).json({ error: 'Invalid pairing code.' });
    }
    if (row.used_by_device_id) {
      return res.status(409).json({ error: 'Pairing code has already been used.' });
    }
    if (row.expires_at <= nowMs()) {
      return res.status(410).json({ error: 'Pairing code has expired. Ask your friend for a new one.' });
    }

    const deviceId = crypto.randomUUID();
    const deviceToken = generateToken('dev');
    const name = String(req.body?.deviceName || row.device_name || 'Android Device').trim().slice(0, 60);
    const model = String(req.body?.model || '').trim().slice(0, 80);
    const platform = req.body?.platform === 'macos' ? 'macos' : row.platform || 'android';
    const osVersion = String(req.body?.osVersion || '').trim().slice(0, 40);
    const appVersion = String(req.body?.appVersion || '1.0.0').trim().slice(0, 30);
    const fcmToken = typeof req.body?.fcmToken === 'string' && req.body.fcmToken.trim() ? req.body.fcmToken.trim() : null;
    const now = nowMs();

    db.prepare(`
      INSERT INTO devices (
        id, name, model, platform, os_version, app_version, token_hash, fcm_token,
        power_mode, eco_sync_minutes, created_at, last_seen_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'eco', 45, ?, ?)
    `).run(deviceId, name, model, platform, osVersion, appVersion, hashToken(deviceToken), fcmToken, now, now);

    db.prepare(`UPDATE pairing_codes SET used_by_device_id = ? WHERE code = ?`).run(deviceId, code);

    const created = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(deviceId);
    hub.broadcastToDashboards({
      type: 'device_paired',
      device: { ...formatDeviceRow(created), realtimeConnected: false },
    });

    res.status(201).json({
      deviceId,
      deviceToken,
      deviceName: name,
      policy: getDevicePolicy(deviceId),
    });
  });

  // All remaining routes require device bearer token
  router.use(requireDevice);

  // Single-roundtrip battery-friendly sync (called every eco_sync_minutes in Eco Mode,
  // or immediately when woken by FCM push / Active Mode trigger).
  router.post('/sync', (req, res) => {
    expireActiveModes();
    const deviceId = req.device.id;
    const now = nowMs();
    const body = req.body || {};

    const batteryLevel = typeof body.batteryLevel === 'number' ? Math.max(0, Math.min(100, Math.round(body.batteryLevel))) : null;
    const isCharging = typeof body.isCharging === 'boolean' ? (body.isCharging ? 1 : 0) : null;
    const permissionsJson = body.permissions && typeof body.permissions === 'object' ? JSON.stringify(body.permissions) : null;
    const syncReason = body.reason === 'active' ? 'active' : 'eco';

    db.prepare(`
      UPDATE devices
      SET last_seen_at = ?,
          last_eco_sync_at = CASE WHEN ? = 'eco' THEN ? ELSE last_eco_sync_at END,
          battery_level = COALESCE(?, battery_level),
          is_charging = COALESCE(?, is_charging),
          permissions_json = COALESCE(?, permissions_json),
          current_app_package = COALESCE(?, current_app_package),
          current_app_label = COALESCE(?, current_app_label),
          current_url = COALESCE(?, current_url),
          app_version = COALESCE(?, app_version)
      WHERE id = ?
    `).run(
      now,
      syncReason,
      now,
      batteryLevel,
      isCharging,
      permissionsJson,
      body.currentAppPackage || null,
      body.currentAppLabel || null,
      body.currentUrl || null,
      body.appVersion || null,
      deviceId
    );

    // Upsert batched daily usage stats
    if (Array.isArray(body.dailyUsage) && body.dailyUsage.length > 0) {
      const upsert = db.prepare(`
        INSERT INTO usage_daily (device_id, date, package_name, app_label, foreground_ms, launch_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id, date, package_name) DO UPDATE SET
          app_label = excluded.app_label,
          foreground_ms = MAX(usage_daily.foreground_ms, excluded.foreground_ms),
          launch_count = MAX(usage_daily.launch_count, excluded.launch_count),
          updated_at = excluded.updated_at
      `);
      for (const item of body.dailyUsage.slice(0, 250)) {
        if (!item?.packageName) continue;
        const date = /^\d{4}-\d{2}-\d{2}$/.test(String(item.date || '')) ? item.date : todayKey();
        upsert.run(
          deviceId,
          date,
          String(item.packageName).slice(0, 160),
          String(item.appLabel || item.packageName).slice(0, 80),
          Math.max(0, Math.round(Number(item.foregroundMs) || 0)),
          Math.max(0, Math.round(Number(item.launchCount) || 0)),
          now
        );
      }
    }

    // Append batched history events (app opens, web visits, block hits)
    if (Array.isArray(body.historyEvents) && body.historyEvents.length > 0) {
      const insertEvent = db.prepare(`
        INSERT INTO history_events (device_id, event_type, target, label, duration_ms, blocked, occurred_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const evt of body.historyEvents.slice(0, 500)) {
        if (!evt?.target) continue;
        const type = ['app', 'web', 'block', 'system'].includes(evt.eventType) ? evt.eventType : 'app';
        insertEvent.run(
          deviceId,
          type,
          String(evt.target).slice(0, 260),
          String(evt.label || '').slice(0, 120),
          evt.durationMs != null ? Math.max(0, Math.round(Number(evt.durationMs))) : null,
          evt.blocked ? 1 : 0,
          Number(evt.occurredAt) || now
        );
      }
    }

    // Append tamper / permission alerts (deduplicated within 30 min per code)
    if (Array.isArray(body.alerts) && body.alerts.length > 0) {
      const recentCheck = db.prepare(`
        SELECT id FROM alerts WHERE device_id = ? AND code = ? AND created_at > ? LIMIT 1
      `);
      const insertAlert = db.prepare(`
        INSERT INTO alerts (device_id, severity, code, message, created_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const alert of body.alerts.slice(0, 20)) {
        if (!alert?.code || !alert?.message) continue;
        const code = String(alert.code).slice(0, 60);
        const dup = recentCheck.get(deviceId, code, now - 30 * 60 * 1000);
        if (dup) continue;
        const severity = ['info', 'warning', 'critical'].includes(alert.severity) ? alert.severity : 'warning';
        insertAlert.run(deviceId, severity, code, String(alert.message).slice(0, 240), now);
      }
    }

    // Deliver pending commands
    const pendingCommands = db.prepare(`
      SELECT id, type, payload_json, created_at
      FROM commands WHERE device_id = ? AND status IN ('pending', 'sent')
      ORDER BY created_at ASC LIMIT 20
    `).all(deviceId);

    const markSent = db.prepare(`UPDATE commands SET status = 'sent', delivered_at = ? WHERE id = ?`);
    const commands = pendingCommands.map((c) => {
      markSent.run(now, c.id);
      return {
        id: c.id,
        type: c.type,
        payload: JSON.parse(c.payload_json || '{}'),
        createdAt: c.created_at,
      };
    });

    const updated = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(deviceId);
    hub.broadcastToDashboards({
      type: 'device_updated',
      device: { ...formatDeviceRow(updated), realtimeConnected: hub.isDeviceConnected(deviceId) },
    });

    res.json({
      policy: getDevicePolicy(deviceId),
      commands,
      serverTime: now,
    });
  });

  // Acknowledge command completion
  router.post('/commands/:id/ack', (req, res) => {
    const commandId = Number(req.params.id);
    const status = req.body?.status === 'failed' ? 'failed' : 'completed';
    const message = String(req.body?.message || '').slice(0, 200);
    const now = nowMs();

    const row = db.prepare(`SELECT * FROM commands WHERE id = ? AND device_id = ?`).get(commandId, req.device.id);
    if (!row) return res.status(404).json({ error: 'Command not found' });

    db.prepare(`
      UPDATE commands SET status = ?, result_message = ?, completed_at = ? WHERE id = ?
    `).run(status, message, now, commandId);

    hub.broadcastToDashboards({
      type: 'command_updated',
      deviceId: req.device.id,
      commandId,
      status,
      resultMessage: message,
    });

    res.json({ ok: true });
  });

  // Register / refresh optional FCM token
  router.post('/fcm-token', (req, res) => {
    const fcmToken = typeof req.body?.fcmToken === 'string' ? req.body.fcmToken.trim() : null;
    db.prepare(`UPDATE devices SET fcm_token = ? WHERE id = ?`).run(fcmToken || null, req.device.id);
    res.json({ ok: true });
  });

  // Upload on-demand screen snapshot (JSON base64)
  router.post('/snapshot', (req, res) => {
    const maxBytes = (Number(process.env.MAX_SNAPSHOT_MB) || 4) * 1024 * 1024;
    const base64Data = String(req.body?.imageBase64 || '').replace(/^data:image\/\w+;base64,/, '');
    if (!base64Data) {
      return res.status(400).json({ error: 'imageBase64 is required' });
    }

    const buffer = Buffer.from(base64Data, 'base64');
    if (buffer.length === 0 || buffer.length > maxBytes) {
      return res.status(413).json({ error: 'Invalid or oversized snapshot image' });
    }

    const mimeType = req.body?.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    const ext = mimeType === 'image/png' ? 'png' : 'jpg';
    const snapshotId = crypto.randomUUID();
    const filename = `${req.device.id}_${Date.now()}_${snapshotId.slice(0, 8)}.${ext}`;
    const filePath = path.join(SNAPSHOTS_DIR, filename);

    fs.writeFileSync(filePath, buffer);

    const now = nowMs();
    const commandId = req.body?.commandId ? Number(req.body.commandId) : null;
    const activeApp = String(req.body?.activeApp || '').slice(0, 120) || null;

    db.prepare(`
      INSERT INTO snapshots (id, device_id, command_id, filename, mime_type, size_bytes, active_app, captured_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(snapshotId, req.device.id, commandId, filename, mimeType, buffer.length, activeApp, now);

    if (commandId) {
      db.prepare(`
        UPDATE commands SET status = 'completed', result_message = 'Snapshot uploaded', completed_at = ?
        WHERE id = ? AND device_id = ?
      `).run(now, commandId, req.device.id);
    }

    hub.broadcastToDashboards({
      type: 'snapshot_created',
      deviceId: req.device.id,
      snapshot: {
        id: snapshotId,
        mimeType,
        sizeBytes: buffer.length,
        activeApp,
        capturedAt: now,
        url: `/api/dashboard/snapshots/${snapshotId}/image`,
      },
    });

    res.status(201).json({ snapshotId, capturedAt: now });
  });

  // Verify friend-issued emergency release/uninstall code
  router.post('/verify-release', (req, res) => {
    const code = String(req.body?.code || '').trim().toUpperCase();
    const device = db.prepare(`SELECT release_code_hash FROM devices WHERE id = ?`).get(req.device.id);
    if (!code || !device?.release_code_hash) {
      return res.json({ valid: false });
    }
    const valid = hashToken(code) === device.release_code_hash;
    if (valid) {
      db.prepare(`UPDATE devices SET release_code_hash = NULL, is_locked = 0 WHERE id = ?`).run(req.device.id);
    }
    res.json({ valid });
  });

  return router;
}

module.exports = { createDeviceRouter };
