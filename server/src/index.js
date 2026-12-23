'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const express = require('express');

// Minimal .env loader (avoids extra dependencies)
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) process.env[key] = val;
  }
}

const { expireActiveModes, formatDeviceRow, db } = require('./db');
const { isFcmEnabled } = require('./fcm');
const { RealtimeHub } = require('./ws');
const authRoutes = require('./routes/auth');
const { createDashboardRouter } = require('./routes/dashboard');
const { createDeviceRouter } = require('./routes/device');

const PORT = Number(process.env.PORT) || 4310;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const app = express();
const server = http.createServer(app);
const hub = new RealtimeHub();

app.set('trust proxy', 1);
app.use(express.json({ limit: '6mb' }));

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'self-control-buddy',
    fcmEnabled: isFcmEnabled(),
    time: Date.now(),
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/dashboard', createDashboardRouter(hub));
app.use('/api/device', createDeviceRouter(hub));

// Static friend dashboard
app.use(express.static(PUBLIC_DIR));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API route not found' });
  }
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// Error handler
app.use((err, req, res, _next) => {
  console.error('[server error]', err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

hub.attach(server);
hub.startHeartbeat(30000);

// Auto-revert devices from Active Mode back to Eco Mode when timer expires
setInterval(() => {
  const expiredIds = expireActiveModes();
  for (const id of expiredIds) {
    hub.disconnectDevice(id, 'active_timer_expired');
    const row = db.prepare(`SELECT * FROM devices WHERE id = ?`).get(id);
    if (row) {
      hub.broadcastToDashboards({
        type: 'device_updated',
        device: { ...formatDeviceRow(row), realtimeConnected: false },
      });
    }
  }
}, 15000).unref();

server.listen(PORT, HOST, () => {
  console.log(`Self-Control Buddy server running on http://localhost:${PORT}`);
  console.log(`FCM instant wake-up push: ${isFcmEnabled() ? 'ENABLED' : 'off (optional; using Eco scheduled sync + Active WS)'}`);
});
