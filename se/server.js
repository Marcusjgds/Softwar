const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

let Anthropic = null;
try {
  Anthropic = require('@anthropic-ai/sdk');
} catch(e) {}

const app = express();
const server = http.createServer(app);

// ── WebSocket sur le même port HTTP ──
const wss = new WebSocket.Server({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req);
  });
});

const PORT = process.env.PORT || 3000;
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY || '';
const anthropic = (Anthropic && ANTHROPIC_KEY) ? new Anthropic({ apiKey: ANTHROPIC_KEY }) : null;

// ── MIDDLEWARE ──
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

const sessionMiddleware = session({
  secret: process.env.SESSION_SECRET || 'se_secret_' + Math.random(),
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 7 * 24 * 3600 * 1000 }
});
app.use(sessionMiddleware);

const uploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: uploadsDir,
  filename: (req, file, cb) => cb(null, uuidv4() + path.extname(file.originalname))
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

app.use(express.static(path.join(__dirname, 'public')));

// ── DATA (in-memory) ──
const users = new Map();
const msgs = { 'général': [], 'cours': [], 'annonces': [] };
const dmMsgs = new Map();
const pinnedHW = new Map();

// Compte admin par défaut
const adminId = 'admin-001';
users.set(adminId, {
  id: adminId,
  username: 'Admin',
  password: bcrypt.hashSync('Admin1234!', 10),
  avatar: null,
  roles: ['admin', 'professeur', 'premium'],
  online: false
});

msgs['général'].push({
  id: uuidv4(), userId: adminId, username: 'Admin',
  userRoles: ['admin', 'professeur'], userAvatar: null,
  text: '👋 Bienvenue sur Softwar Elec ! Créez un compte et commencez à discuter.',
  type: 'text', ts: new Date().toISOString(), gold: true
});

// ── WS CLIENTS ──
const clients = new Map(); // ws → {userId, username}

function broadcast(data) {
  const s = JSON.stringify(data);
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(s); });
}
function broadcastExcept(skip, data) {
  const s = JSON.stringify(data);
  wss.clients.forEach(c => { if (c !== skip && c.readyState === WebSocket.OPEN) c.send(s); });
}

wss.on('connection', (ws) => {
  clients.set(ws, { userId: null, username: null });

  ws.on('message', (raw) => {
    let d; try { d = JSON.parse(raw); } catch { return; }
    const info = clients.get(ws) || {};

    switch (d.type) {
      case 'auth': {
        const u = users.get(d.userId);
        if (u) {
          clients.set(ws, { userId: u.id, username: u.username });
          u.online = true;
          broadcast({ type: 'user_online', userId: u.id, online: true, username: u.username });
        }
        break;
      }
      case 'message': {
        if (!info.userId) return;
        const u = users.get(info.userId);
        if (!u) return;
        const msg = {
          id: uuidv4(), userId: u.id, username: u.username,
          userAvatar: u.avatar, userRoles: u.roles,
          text: d.text || '', type: d.msgType || 'text',
          src: d.src || null, dur: d.dur || null,
          ts: new Date().toISOString(),
          gold: u.roles.includes('professeur') || u.roles.includes('admin'),
          channel: d.channel
        };
        if (d.channel.startsWith('dm_')) {
          if (!dmMsgs.has(d.channel)) dmMsgs.set(d.channel, []);
          const arr = dmMsgs.get(d.channel);
          arr.push(msg);
          if (arr.length > 500) arr.shift();
        } else if (msgs[d.channel]) {
          msgs[d.channel].push(msg);
          if (msgs[d.channel].length > 500) msgs[d.channel].shift();
        }
        broadcast({ type: 'message', message: msg, channel: d.channel });
        break;
      }
      case 'homework': {
        if (!info.userId) return;
        const u = users.get(info.userId);
        if (!u || (!u.roles.includes('professeur') && !u.roles.includes('admin'))) return;
        const hw = { ...d.homework, authorId: u.id, authorName: u.username, publishedAt: new Date().toISOString() };
        pinnedHW.set(d.channel, hw);
        broadcast({ type: 'homework', homework: hw, channel: d.channel });
        break;
      }
      case 'typing': {
        if (!info.userId) return;
        broadcastExcept(ws, { type: 'typing', userId: info.userId, username: info.username, channel: d.channel });
        break;
      }
    }
  });

  ws.on('close', () => {
    const info = clients.get(ws);
    if (info?.userId) {
      const u = users.get(info.userId);
      if (u) { u.online = false; broadcast({ type: 'user_online', userId: info.userId, online: false }); }
    }
    clients.delete(ws);
  });

  ws.on('error', () => {});
});

// ── AUTH ROUTES ──
app.post('/api/register', upload.single('avatar'), async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username?.trim() || !password) return res.json({ ok: false, error: 'Champs requis' });
    if (password.length < 6) return res.json({ ok: false, error: 'Mot de passe trop court (min 6 caractères)' });
    for (const [, u] of users) {
      if (u.username.toLowerCase() === username.trim().toLowerCase())
        return res.json({ ok: false, error: 'Nom d\'utilisateur déjà pris' });
    }
    const id = uuidv4();
    const hash = await bcrypt.hash(password, 10);
    const avatar = req.file ? '/uploads/' + req.file.filename : null;
    const nu = { id, username: username.trim(), password: hash, avatar, roles: ['eleve'], online: true };
    users.set(id, nu);
    req.session.userId = id;
    broadcast({ type: 'user_joined', userId: id, username: nu.username, avatar, roles: ['eleve'] });
    res.json({ ok: true, user: safe(nu) });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  let found = null;
  for (const [, u] of users) {
    if (u.username.toLowerCase() === (username || '').toLowerCase()) { found = u; break; }
  }
  if (!found) return res.json({ ok: false, error: 'Utilisateur introuvable' });
  const ok = await bcrypt.compare(password || '', found.password);
  if (!ok) return res.json({ ok: false, error: 'Mot de passe incorrect' });
  found.online = true;
  req.session.userId = found.id;
  broadcast({ type: 'user_online', userId: found.id, online: true, username: found.username });
  res.json({ ok: true, user: safe(found) });
});

app.post('/api/logout', (req, res) => {
  const uid = req.session.userId;
  if (uid) {
    const u = users.get(uid);
    if (u) { u.online = false; broadcast({ type: 'user_online', userId: uid, online: false }); }
  }
  req.session.destroy(() => {});
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const u = users.get(req.session.userId);
  if (!u) return res.json({ ok: false });
  res.json({ ok: true, user: safe(u) });
});

// ── DATA ROUTES ──
app.get('/api/users', auth, (req, res) => {
  const list = [];
  for (const [, u] of users) list.push(safe(u));
  res.json(list);
});

app.get('/api/messages/:ch', auth, (req, res) => {
  const ch = decodeURIComponent(req.params.ch);
  const uid = req.session.userId;
  if (ch.startsWith('dm_')) {
    const parts = ch.replace('dm_', '').split('_');
    if (!parts.includes(uid)) return res.json([]);
    return res.json(dmMsgs.get(ch) || []);
  }
  res.json(msgs[ch] || []);
});

app.get('/api/homework/:ch', auth, (req, res) => {
  res.json(pinnedHW.get(decodeURIComponent(req.params.ch)) || null);
});

app.post('/api/upload', auth, upload.single('file'), (req, res) => {
  if (!req.file) return res.json({ ok: false });
  res.json({ ok: true, url: '/uploads/' + req.file.filename, mime: req.file.mimetype });
});

app.post('/api/avatar', auth, upload.single('avatar'), (req, res) => {
  const u = users.get(req.session.userId);
  if (!u || !req.file) return res.json({ ok: false });
  u.avatar = '/uploads/' + req.file.filename;
  broadcast({ type: 'user_update', userId: u.id, avatar: u.avatar });
  res.json({ ok: true, avatar: u.avatar });
});

// ── ADMIN ROUTES ──
app.get('/api/admin/users', auth, adminAuth, (req, res) => {
  const list = [];
  for (const [, u] of users) list.push({ ...safe(u), pwHash: u.password.substring(0, 25) + '...' });
  res.json(list);
});

app.post('/api/admin/roles', auth, adminAuth, (req, res) => {
  const u = users.get(req.body.userId);
  if (!u) return res.json({ ok: false });
  u.roles = req.body.roles;
  broadcast({ type: 'user_update', userId: u.id, roles: u.roles });
  res.json({ ok: true });
});

app.delete('/api/admin/user/:id', auth, adminAuth, (req, res) => {
  users.delete(req.params.id);
  broadcast({ type: 'user_deleted', userId: req.params.id });
  res.json({ ok: true });
});

app.post('/api/admin/announce', auth, adminAuth, (req, res) => {
  const u = users.get(req.session.userId);
  const msg = {
    id: uuidv4(), userId: u.id, username: u.username, userRoles: u.roles, userAvatar: u.avatar,
    text: '📢 ANNONCE : ' + req.body.text, type: 'text', ts: new Date().toISOString(), gold: true
  };
  ['général', 'cours', 'annonces'].forEach(ch => msgs[ch].push(msg));
  broadcast({ type: 'announce', message: msg, text: req.body.text });
  res.json({ ok: true });
});

// ── IA ROUTE ──
app.post('/api/ai', auth, async (req, res) => {
  if (!anthropic) return res.json({ ok: false, error: 'Ajoutez ANTHROPIC_API_KEY dans les variables Railway.' });
  try {
    const history = (req.body.history || []).slice(-12).map(m => ({ role: m.role, content: m.content }));
    history.push({ role: 'user', content: req.body.message });
    const r = await anthropic.messages.create({
      model: 'claude-opus-4-5', max_tokens: 1024,
      system: 'Tu es une IA assistante de Softwar Elec, une plateforme éducative. Tu aides élèves et professeurs avec leurs cours, exercices et questions scolaires. Réponds en français, de façon claire et pédagogique.',
      messages: history
    });
    res.json({ ok: true, reply: r.content[0].text });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

// ── MIDDLEWARES ──
function auth(req, res, next) {
  if (!req.session.userId || !users.has(req.session.userId))
    return res.status(401).json({ ok: false, error: 'Non connecté' });
  next();
}
function adminAuth(req, res, next) {
  const u = users.get(req.session.userId);
  if (!u?.roles.includes('admin')) return res.status(403).json({ ok: false, error: 'Admin requis' });
  next();
}
function safe(u) {
  return { id: u.id, username: u.username, avatar: u.avatar, roles: u.roles, online: u.online };
}

// SPA fallback
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

server.listen(PORT, '0.0.0.0', () => console.log(`✅ Softwar Elec → http://0.0.0.0:${PORT}`));
