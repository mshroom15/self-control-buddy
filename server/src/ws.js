'use strict';

const { WebSocketServer } = require('ws');
const { db, nowMs, formatDeviceRow } = require('./db');
const {
  SESSION_COOKIE,
  parseCookies,
  getUserBySessionToken,
  getDeviceByToken,
} = require('./auth');

class RealtimeHub {
  constructor() {
    this.dashboardClients = new Set();
    this.deviceSockets = new Map(); // deviceId -> Set<WebSocket>
  }

  attach(server) {
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (url.pathname === '/ws/dashboard') {
        const cookies = parseCookies(req.headers.cookie);
        const token = url.searchParams.get('token') || cookies[SESSION_COOKIE];
        const user = getUserBySessionToken(token);
        if (!user) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleDashboardConnection(ws, user);
        });
        return;
      }

      if (url.pathname === '/ws/device') {
        const authHeader = req.headers.authorization || '';
        const token = authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : url.searchParams.get('token');
        const device = getDeviceByToken(token);
        if (!device) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.handleDeviceConnection(ws, device.id);
        });
        return;
      }

      socket.destroy();
    });
  }

  handleDashboardConnection(ws, user) {
    ws.user = user;
    ws.isAlive = true;
    this.dashboardClients.add(ws);

    ws.send(JSON.stringify({ type: 'connected', role: 'dashboard', serverTime: nowMs() }));

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('close', () => {
      this.dashboardClients.delete(ws);
    });
  }

  handleDeviceConnection(ws, deviceId) {
    ws.deviceId = deviceId;
    ws.isAlive = true;

    if (!this.deviceSockets.has(deviceId)) {
      this.deviceSockets.set(deviceId, new Set());
    }
    this.deviceSockets.get(deviceId).add(ws);

    db.prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`).run(nowMs(), deviceId);
    this.broadcastToDashboards({
      type: 'device_presence',
      deviceId,
      connected: true,
      serverTime: nowMs(),
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        this.handleDeviceMessage(deviceId, msg);
      } catch {
        // Ignore malformed payloads
      }
    });

    ws.on('close', () => {
      const set = this.deviceSockets.get(deviceId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          this.deviceSockets.delete(deviceId);
          this.broadcastToDashboards({
            type: 'device_presence',
            deviceId,
            connected: false,
            serverTime: nowMs(),
          });
        }
      }
    });
  }

  handleDeviceMessage(deviceId, msg) {
    const now = nowMs();
    if (msg.type === 'live_state') {
      db.prepare(`
        UPDATE devices
        SET last_seen_at = ?,
            battery_level = COALESCE(?, battery_level),
            is_charging = COALESCE(?, is_charging),
            current_app_package = ?,
            current_app_label = ?,
            current_url = ?
        WHERE id = ?
      `).run(
        now,
        typeof msg.batteryLevel === 'number' ? msg.batteryLevel : null,
        typeof msg.isCharging === 'boolean' ? (msg.isCharging ? 1 : 0) : null,
        msg.currentAppPackage || null,
        msg.currentAppLabel || null,
        msg.currentUrl || null,
        deviceId
      );
      const updated = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(deviceId);
      this.broadcastToDashboards({
        type: 'device_updated',
        device: {
          ...formatDeviceRow(updated),
          realtimeConnected: this.isDeviceConnected(deviceId),
        },
      });
    } else if (msg.type === 'ping') {
      db.prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`).run(now, deviceId);
    }
  }

  isDeviceConnected(deviceId) {
    const set = this.deviceSockets.get(deviceId);
    return Boolean(set && set.size > 0);
  }

  sendToDevice(deviceId, payload) {
    const set = this.deviceSockets.get(deviceId);
    if (!set || set.size === 0) return false;
    const raw = JSON.stringify(payload);
    let sent = false;
    for (const ws of set) {
      if (ws.readyState === 1) {
        ws.send(raw);
        sent = true;
      }
    }
    return sent;
  }

  disconnectDevice(deviceId, reason = 'eco_mode') {
    const set = this.deviceSockets.get(deviceId);
    if (!set) return;
    for (const ws of set) {
      try {
        ws.send(JSON.stringify({ type: 'enter_eco', reason }));
        ws.close(1000, reason);
      } catch {
        // Ignore close errors
      }
    }
  }

  broadcastToDashboards(payload) {
    const raw = JSON.stringify(payload);
    for (const ws of this.dashboardClients) {
      if (ws.readyState === 1) {
        ws.send(raw);
      }
    }
  }

  startHeartbeat(intervalMs = 30000) {
    setInterval(() => {
      for (const ws of this.dashboardClients) {
        if (!ws.isAlive) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
      for (const set of this.deviceSockets.values()) {
        for (const ws of set) {
          if (!ws.isAlive) {
            ws.terminate();
            continue;
          }
          ws.isAlive = false;
          ws.ping();
        }
      }
    }, intervalMs).unref();
  }
}

module.exports = { RealtimeHub };
