'use strict';
// Site "Carnet sécurisé" — zéro dépendance externe (Node >= 18 uniquement).
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 8080;
const SECURE_COOKIE = process.env.COOKIE_SECURE === '1'; // à activer derrière HTTPS
const DATA_FILE = path.join(__dirname, 'data', 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL = 2 * 60 * 60 * 1000; // 2 h
const MAX_BODY = 10 * 1024; // 10 Ko

// ---------- Stockage (fichier JSON, écriture atomique) ----------
let db = { users: {}, notes: [] };
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { /* base neuve */ }
function save() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true, mode: 0o700 });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(tmp, DATA_FILE);
}

// ---------- Mots de passe (scrypt + sel, comparaison à temps constant) ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return salt.toString('hex') + ':' + hash.toString('hex');
}
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));
function verifyPassword(pw, stored) {
  const [s, h] = stored.split(':');
  const calc = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(calc, Buffer.from(h, 'hex'));
}

// ---------- Sessions (en mémoire, id aléatoire 256 bits) ----------
const sessions = new Map();
function createSession(username) {
  const id = crypto.randomBytes(32).toString('base64url');
  sessions.set(id, { username, csrf: crypto.randomBytes(32).toString('base64url'), exp: Date.now() + SESSION_TTL });
  return id;
}
function getSession(req) {
  const m = /(?:^|;\s*)sid=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const s = sessions.get(m[1]);
  if (!s || s.exp < Date.now()) { sessions.delete(m[1]); return null; }
  s.exp = Date.now() + SESSION_TTL;
  return { id: m[1], ...s, ref: s };
}
setInterval(() => { const n = Date.now(); for (const [k, v] of sessions) if (v.exp < n) sessions.delete(k); }, 60_000).unref();

// ---------- Limitation de débit ----------
const buckets = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  return ++b.n > limit;
}
setInterval(() => { const n = Date.now(); for (const [k, v] of buckets) if (v.reset < n) buckets.delete(k); }, 60_000).unref();

// ---------- En-têtes de sécurité ----------
const SEC_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};
if (SECURE_COOKIE) SEC_HEADERS['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains';

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { ...SEC_HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(data), ...extra });
  res.end(data);
}
const err = (res, status, msg) => send(res, status, { error: msg });

function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return reject(415);
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(413); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try {
        const o = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!o || typeof o !== 'object' || Array.isArray(o)) return reject(400);
        resolve(o);
      } catch { reject(400); }
    });
    req.on('error', () => reject(400));
  });
}

// ---------- Validation ----------
const USER_RE = /^[a-zA-Z0-9_]{3,20}$/;
const isStr = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;

// ---------- Fichiers statiques (liste blanche, pas de traversée de chemin) ----------
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

// ---------- Routeur ----------
async function handle(req, res) {
  // Derrière un proxy (Render), on prend la DERNIÈRE IP ajoutée : les précédentes sont falsifiables.
  const xff = process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for'];
  const ip = (xff ? xff.split(',').pop().trim() : req.socket.remoteAddress) || '?';
  if (rateLimited('all:' + ip, 300, 60_000)) return err(res, 429, 'Trop de requêtes');

  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return err(res, 400, 'URL invalide'); }
  const p = url.pathname;

  if (req.method === 'GET' && STATIC[p]) {
    const [file, type] = STATIC[p];
    return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, file)), type);
  }
  if (req.method === 'GET' && p === '/health') return send(res, 200, { ok: true });
  if (!p.startsWith('/api/')) return err(res, 404, 'Introuvable');

  // Anti-CSRF n°1 : toute requête modifiante doit venir de la même origine
  const mutating = req.method !== 'GET' && req.method !== 'HEAD';
  if (mutating) {
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (origin && (() => { try { return new URL(origin).host !== host; } catch { return true; } })())
      return err(res, 403, 'Origine refusée');
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
      return err(res, 403, 'Origine refusée');
  }

  let body = {};
  if (mutating && req.method !== 'DELETE') {
    try { body = await readJson(req); }
    catch (code) { return err(res, typeof code === 'number' ? code : 400, 'Requête invalide'); }
  }

  const sess = getSession(req);
  // Anti-CSRF n°2 : jeton lié à la session dans un en-tête
  if (mutating && sess) {
    const t = req.headers['x-csrf-token'];
    if (typeof t !== 'string' || t.length !== sess.csrf.length ||
        !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(sess.csrf)))
      return err(res, 403, 'Jeton CSRF invalide');
  }

  const cookie = (v, maxAge) =>
    `sid=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${SECURE_COOKIE ? '; Secure' : ''}`;

  // --- Auth ---
  if (p === '/api/register' && req.method === 'POST') {
    if (rateLimited('reg:' + ip, 5, 15 * 60_000)) return err(res, 429, 'Trop de tentatives');
    const { username, password } = body;
    if (!isStr(username, 3, 20) || !USER_RE.test(username)) return err(res, 400, 'Nom : 3-20 caractères (lettres, chiffres, _)');
    if (!isStr(password, 10, 128)) return err(res, 400, 'Mot de passe : 10 à 128 caractères');
    const key = username.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(db.users, key)) return err(res, 409, 'Nom déjà pris');
    db.users[key] = { username, hash: hashPassword(password), created: Date.now() };
    save();
    return send(res, 201, { ok: true });
  }

  if (p === '/api/login' && req.method === 'POST') {
    const { username, password } = body;
    if (!isStr(username, 1, 20) || !isStr(password, 1, 128)) return err(res, 400, 'Identifiants invalides');
    const key = username.toLowerCase();
    if (rateLimited('login:' + ip, 10, 15 * 60_000) || rateLimited('loginuser:' + key, 5, 15 * 60_000))
      return err(res, 429, 'Trop de tentatives, réessayez plus tard');
    const u = Object.prototype.hasOwnProperty.call(db.users, key) ? db.users[key] : null;
    const ok = verifyPassword(password, u ? u.hash : DUMMY_HASH) && !!u; // temps constant, pas d'énumération
    if (!ok) return err(res, 401, 'Identifiants incorrects');
    if (sess) sessions.delete(sess.id); // anti-fixation de session
    const sid = createSession(key);
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': cookie(sid, SESSION_TTL / 1000) });
  }

  if (p === '/api/logout' && req.method === 'POST') {
    if (sess) sessions.delete(sess.id);
    return send(res, 200, { ok: true }, undefined, { 'Set-Cookie': cookie('', 0) });
  }

  if (p === '/api/me' && req.method === 'GET') {
    if (!sess) return err(res, 401, 'Non connecté');
    return send(res, 200, { username: db.users[sess.username].username, csrf: sess.csrf });
  }

  // --- Notes (privées, accès strictement limité au propriétaire) ---
  if (!sess) return err(res, 401, 'Non connecté');

  if (p === '/api/notes' && req.method === 'GET') {
    return send(res, 200, db.notes.filter(n => n.owner === sess.username)
      .map(({ id, text, created }) => ({ id, text, created })));
  }
  if (p === '/api/notes' && req.method === 'POST') {
    if (rateLimited('note:' + sess.username, 30, 60_000)) return err(res, 429, 'Trop de notes');
    if (!isStr(body.text, 1, 1000)) return err(res, 400, 'Note : 1 à 1000 caractères');
    if (db.notes.filter(n => n.owner === sess.username).length >= 200) return err(res, 400, 'Limite de notes atteinte');
    const note = { id: crypto.randomUUID(), owner: sess.username, text: body.text, created: Date.now() };
    db.notes.push(note); save();
    return send(res, 201, { id: note.id, text: note.text, created: note.created });
  }
  const m = /^\/api\/notes\/([0-9a-f-]{36})$/.exec(p);
  if (m && req.method === 'DELETE') {
    const i = db.notes.findIndex(n => n.id === m[1] && n.owner === sess.username);
    if (i === -1) return err(res, 404, 'Introuvable'); // même réponse si la note est à quelqu'un d'autre
    db.notes.splice(i, 1); save();
    return send(res, 200, { ok: true });
  }

  return err(res, 404, 'Introuvable');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => { console.error(e); if (!res.headersSent) err(res, 500, 'Erreur interne'); });
});
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.maxHeadersCount = 50;
server.listen(PORT, () => console.log(`Site sécurisé sur http://localhost:${PORT}`));
