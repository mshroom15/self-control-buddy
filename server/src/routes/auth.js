'use strict';

const express = require('express');
const { db, nowMs } = require('../db');
const {
  hashPassword,
  verifyPassword,
  createSession,
  deleteSession,
  extractSessionToken,
  getUserBySessionToken,
  setSessionCookie,
  clearSessionCookie,
} = require('../auth');

const router = express.Router();

router.get('/status', (req, res) => {
  const countRow = db.prepare(`SELECT COUNT(*) AS count FROM users`).get();
  const token = extractSessionToken(req);
  const user = getUserBySessionToken(token);
  res.json({
    needsSetup: countRow.count === 0,
    authenticated: Boolean(user),
    user,
  });
});

router.post('/setup', (req, res) => {
  const countRow = db.prepare(`SELECT COUNT(*) AS count FROM users`).get();
  if (countRow.count > 0) {
    return res.status(403).json({ error: 'Controller account is already configured.' });
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  const displayName = String(req.body?.displayName || '').trim() || 'Accountability Partner';
  const password = String(req.body?.password || '');

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Please provide a valid email address.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  const result = db.prepare(`
    INSERT INTO users (email, display_name, password_hash, role, created_at)
    VALUES (?, ?, ?, 'controller', ?)
  `).run(email, displayName, hashPassword(password), nowMs());

  const userId = Number(result.lastInsertRowid);
  const session = createSession(userId);
  setSessionCookie(req, res, session.token);

  res.status(201).json({
    user: { id: userId, email, displayName, role: 'controller' },
    token: session.token,
  });
});

router.post('/login', (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  const user = db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }

  const session = createSession(user.id);
  setSessionCookie(req, res, session.token);

  res.json({
    user: {
      id: user.id,
      email: user.email,
      displayName: user.display_name,
      role: user.role,
    },
    token: session.token,
  });
});

router.post('/logout', (req, res) => {
  const token = extractSessionToken(req);
  deleteSession(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/me', (req, res) => {
  const token = extractSessionToken(req);
  const user = getUserBySessionToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  res.json({ user });
});

module.exports = router;
