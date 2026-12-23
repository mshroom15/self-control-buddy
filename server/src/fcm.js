'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

/**
 * Optional zero-dependency Firebase Cloud Messaging (HTTP v1) sender.
 * Used ONLY to wake Android devices from Eco Mode when the friend issues
 * an urgent command (e.g. Lock Device, Switch to Active Mode, Take Snapshot)
 * without keeping any background polling loop or WebSocket open.
 */

let cachedAccount = null;
let cachedAccessToken = null;
let cachedTokenExpiry = 0;

function loadServiceAccount() {
  if (cachedAccount !== null) return cachedAccount;
  const accountPath = process.env.FCM_SERVICE_ACCOUNT_PATH;
  if (!accountPath || !fs.existsSync(accountPath)) {
    cachedAccount = false;
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(accountPath, 'utf8'));
    if (parsed.client_email && parsed.private_key) {
      cachedAccount = parsed;
      return cachedAccount;
    }
  } catch (err) {
    console.warn('[fcm] Failed to load service account JSON:', err.message);
  }
  cachedAccount = false;
  return false;
}

function getFcmConfig() {
  const account = loadServiceAccount();
  const projectId = process.env.FCM_PROJECT_ID || (account && account.project_id) || '';
  return {
    enabled: Boolean(account && projectId),
    projectId,
    account,
  };
}

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getAccessToken(account) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && nowSec < cachedTokenExpiry - 60) {
    return cachedAccessToken;
  }

  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      iss: account.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: account.token_uri || 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const unsigned = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = base64url(signer.sign(account.private_key));
  const assertion = `${unsigned}.${signature}`;

  const resp = await fetch(account.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });

  if (!resp.ok) {
    throw new Error(`FCM OAuth token exchange failed (${resp.status})`);
  }

  const data = await resp.json();
  cachedAccessToken = data.access_token;
  cachedTokenExpiry = nowSec + (data.expires_in || 3600);
  return cachedAccessToken;
}

/**
 * Send a high-priority silent data message to wake the Android device.
 * Returns { sent: boolean, reason?: string }.
 */
async function sendWakePush(fcmToken, dataPayload = {}) {
  const cfg = getFcmConfig();
  if (!cfg.enabled) {
    return { sent: false, reason: 'fcm_not_configured' };
  }
  if (!fcmToken) {
    return { sent: false, reason: 'device_has_no_fcm_token' };
  }

  try {
    const accessToken = await getAccessToken(cfg.account);
    const stringData = {};
    for (const [k, v] of Object.entries(dataPayload)) {
      stringData[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }

    const resp = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: {
            token: fcmToken,
            android: { priority: 'HIGH' },
            data: stringData,
          },
        }),
      }
    );

    if (!resp.ok) {
      const text = await resp.text();
      return { sent: false, reason: `fcm_http_${resp.status}: ${text.slice(0, 120)}` };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err.message };
  }
}

module.exports = {
  isFcmEnabled: () => getFcmConfig().enabled,
  sendWakePush,
};
