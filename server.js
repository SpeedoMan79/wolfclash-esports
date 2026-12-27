const express = require('express');
const cors = require('cors');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Redis } = require('@upstash/redis');
let webpush = null;
try { webpush = require('web-push'); } catch { console.warn('!!! web-push package missing: push notifications disabled (run npm install) !!!'); }

// ====== ENV (set these on Render) ======
// UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
// JWT_SECRET, ADMIN_USER, ADMIN_PASS
// ZAPUPI_KEY (your zap_key), BASE_URL (e.g. https://yourapp.onrender.com, no trailing slash)
// ZAPUPI_WEBHOOK_TOKEN (random secret appended to the webhook URL as ?t=...)
// GOOGLE_CLIENT_ID (optional: enables Sign in with Google; can also be pasted in Admin > Customize)
// ZAPUPI_API (optional, default https://pay.zapupi.com/api), ALLOW_ZAPUPI_TEST=1 (only to accept test-mode payments in production)
const crypto = require('crypto');
// Android app notifications (Firebase). Set FIREBASE_SERVICE_ACCOUNT (the service-account JSON) on Render to enable.
let fcm = null;
try { if (process.env.FIREBASE_SERVICE_ACCOUNT) { const fb = require('firebase-admin'); fb.initializeApp({ credential: fb.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) }); fcm = fb.messaging(); console.log('FCM ready'); } } catch (e) { console.warn('FCM init failed:', e.message); }
const zlib = require('zlib');
const fsRaw = require('fs');
const IS_PROD = !!process.env.RENDER || process.env.NODE_ENV === 'production';
const PAID = process.env.PAID_MATCHES === '1'; // paid (entry fee) matches stay off unless this is set
const {
  ADMIN_USER = 'admin', ADMIN_PASS = '', ZAPUPI_KEY, ZAPUPI_WEBHOOK_TOKEN = '', BASE_URL = '',
  ZAPUPI_API = 'https://pay.zapupi.com/api', ALLOW_ZAPUPI_TEST, PORT = 3000, ALLOW_MEMORY_DB, ALLOW_REDIS_IMAGES,
  CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET, GOOGLE_CLIENT_ID
} = process.env;
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET === 'change-me') {
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('!!! JWT_SECRET not set: using a random one (everyone is logged out on each restart). Set it in Render. !!!');
}
const ADMIN_ENABLED = ADMIN_PASS.length >= 8 && ADMIN_PASS !== 'admin123';
if (!ADMIN_ENABLED) console.warn('!!! ADMIN_PASS missing/weak (min 8 chars, not admin123): admin login is DISABLED !!!');

const SITE = BASE_URL.replace(/\/+$/, '');
if (!ZAPUPI_KEY) console.warn('!!! ZAPUPI_KEY missing: deposits are DISABLED !!!');
else if (!ZAPUPI_WEBHOOK_TOKEN) console.warn('!!! ZAPUPI_WEBHOOK_TOKEN not set: webhook URL has no secret. Payments are still verified server-to-server, but set a token anyway. !!!');

const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
function fileStore() {
  let s = {};
  try { s = JSON.parse(fsRaw.readFileSync(DATA_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const flush = () => { fsRaw.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(s)); fsRaw.renameSync(DATA_FILE + '.tmp', DATA_FILE); };
  return {
    get: async k => s[k] ?? null,
    mget: async (...keys) => keys.map(k => s[k] ?? null),
    set: async (k, v) => { s[k] = v; flush(); },
    rpush: async (k, ...v) => { (s[k] = s[k] || []).push(...v); flush(); },
    ltrim: async (k, start) => { if (s[k]) s[k] = s[k].slice(start); flush(); },
    lrange: async (k, start) => (s[k] || []).slice(start),
    eval: async (_, [dk, vk], [expect, json]) => { if (Number(s[vk] || 0) !== Number(expect)) return 0; s[dk] = json; s[vk] = Number(expect) + 1; flush(); return 1; }
  };
}
const redis = process.env.UPSTASH_REDIS_REST_URL
  ? new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN })
  : (() => {
    if (IS_PROD && !process.env.DATA_FILE) { console.error('Set UPSTASH_REDIS_REST_URL, or DATA_FILE on a persistent disk.'); process.exit(1); }
    return fileStore();
  })();

const DEFAULT = () => ({
  users: {}, games: [
    { id: 'g1', name: 'FREE FIRE INDIA SCRIMS', image: '' }
  ],
  matches: [], joins: [], deposits: [], withdrawals: [], txns: [], notices: [], promos: [], tickets: [], logs: [], schedules: [], autoNotifs: [],
  adminPush: [], adminAlerts: [], payouts: [], bots: [], botWins: [],
  settings: {
    appName: 'WolfClash', upiId: '', logo: '', announcement: 'Welcome! Play fair.',
    format: 'Squad (4 players), 12 slots. Points: placement + 1 per kill. Check-in: 15 to 5 minutes before the match.',
    refundPolicy: 'If a match is cancelled, or a verified payment does not get a slot, the entry fee is sent back by UPI within 3 working days. No refund for no-show, missed check-in or disqualification. Contact support with your UTR.',
    signupBonus: 0, referrerBonus: 0, referralMinEntry: 0,
    minDeposit: 10, maxDeposit: 1000, minWithdraw: 50,
    depositBonus: [{ dep: 50, bonus: 10 }, { dep: 100, bonus: 20 }, { dep: 200, bonus: 40 }, { dep: 300, bonus: 50 }, { dep: 500, bonus: 100 }],
    maintenance: false, maintenanceMsg: 'Under maintenance. Please check back shortly.', banners: [], images: {}, dailyReward: 1, withdrawFee: 0, maxWithdrawPerDay: 1, rules: '1. Hacks and teaming are not allowed.\n2. The room ID is shared shortly before the match.\n3. The admin’s decision is final.', telegram: '', whatsapp: '', googleClientId: '', chatEnabled: true, chatAutoReply: '', chatCanned: ['Please share your username and the transaction / match ID.', 'Your payment is being checked. Please wait 10 minutes.', 'Issue resolved. Thank you for your patience! 🙏'], chatQuick: ['Deposit not credited', 'Withdrawal issue', 'Prize not received', 'Match or result issue'], chatHours: 'Support replies within a few minutes (10 AM - 11 PM)', menuLinks: [], faqList: [],
    features: { addCash: false, withdraw: false, daily: false, referral: false, promo: false, leaderboard: true, google: true, rules: true },
    theme: {}, about: 'About us', faq: 'FAQ', terms: 'Terms & Conditions', privacy: 'Privacy Policy', contact: 'support@example.com'
  }
});

let db = null;
let chain = Promise.resolve();
const lock = fn => (chain = chain.then(fn, fn));
async function load() {
  const [raw, v] = await redis.mget('arenadb', 'arenadb:v');
  ver = Number(v) || 0;
  db = raw || DEFAULT();
  if (typeof db === 'string') db = JSON.parse(db);
  const d = DEFAULT();
  Object.keys(d).forEach(k => { if (db[k] === undefined) db[k] = d[k]; });
  Object.keys(d.settings).forEach(k => { if (db.settings[k] === undefined) db.settings[k] = d.settings[k]; });
  migrate();
}
const archive = []; // ledger rows trimmed from the live list are appended to Redis list "ledger:archive" (never discarded)
let ver = 0; // DB version: a save from a stale copy is rejected
const CAS = "if tonumber(redis.call('get',KEYS[2]) or '0') ~= tonumber(ARGV[1]) then return 0 end redis.call('set',KEYS[1],ARGV[2]) redis.call('incr',KEYS[2]) return 1";
async function save() {
  (db.matches || []).forEach(m => Object.assign(m, { type: 'Squad', slots: 12 }));
  try {
    if (!await redis.eval(CAS, ['arenadb', 'arenadb:v'], [String(ver), JSON.stringify(db)])) throw Object.assign(new Error('version conflict'), { conflict: true });
    ver++;
    if (archive.length) { const rows = archive.splice(0); try { await redis.rpush('ledger:archive', ...rows.map(r => JSON.stringify(r))); } catch { archive.push(...rows); } }
  } catch (e) {
    console.error('Save failed:', e.message);
    try { await load(); } catch { /* next save will retry */ }
    throw Object.assign(new Error(e.conflict ? 'Data just changed (slot may be taken). Please retry.' : 'Could not save. Please retry.'), { status: e.conflict ? 409 : 503 });
  }
}
const uid = () => crypto.randomBytes(6).toString('hex');
const wid = () => { let i; do i = Math.floor(1e5 + Math.random() * 9e5); while (db.withdrawals.some(w => w.id === i)); return i; }; // unique withdrawal number
const istDay = (t = Date.now()) => new Date(t + 19800000).toISOString().slice(0, 10); // calendar day in India (IST)
const num = (v, d = 0) => (isFinite(+v) ? +v : d);
const SZ = { Solo: 1, Duo: 2, Squad: 4 };
const sizeOf = m => SZ[m.type] || 1;
function migrateTickets() { // old ticket system removed: fold every old ticket into that user's live chat so no history is lost
  const old = db.tickets.filter(t => !t.chat); if (!old.length) return;
  old.forEach(t => {
    let c = db.tickets.find(x => x.uid === t.uid && x.chat);
    if (!c) { c = { id: uid(), uid: t.uid, username: t.username, subject: '💬 Live Chat', msgs: [], status: 'open', at: t.at, chat: true, userSeenAt: 0, adminSeenAt: 0 }; db.tickets.push(c); }
    (t.msgs || []).forEach((m, i) => c.msgs.push({ from: m.from, text: (i === 0 && t.subject ? '[' + t.subject + '] ' : '') + m.text, at: m.at }));
    c.msgs.sort((a, b) => a.at - b.at); c.msgs = c.msgs.slice(-300);
    c.at = Math.max(c.at || 0, ...c.msgs.map(m => m.at));
  });
  db.tickets = db.tickets.filter(t => t.chat);
}
function migrate() { // assign slots to old joins
  migrateTickets();
  const st = db.settings;
  if (st.appName === 'FF Scrims') st.appName = 'WolfClash';
  if (st.terms === 'Terms & Conditions') st.terms = 'DRAFT TERMS\n1. You must be 18 or older.\n2. One account per person. Hacks, teaming and fake details lead to a ban.\n3. Match results are decided by the organiser. Disputes must be raised within 30 minutes of the result.\n4. Refunds follow the refund policy.\n5. This app is not affiliated with or endorsed by Garena.';
  if (st.privacy === 'Privacy Policy') st.privacy = 'DRAFT PRIVACY POLICY\nWe collect your name, username, mobile number, email, in-game name and ID, match history, support messages, notification tokens and any payment reference you submit. We use them to run matches, pay prizes, prevent cheating and give support. Services used to run the app (hosting, database, Google sign-in, notifications, admin alerts) process this data for us. You can delete your account from the Profile screen. Records needed for payments and disputes may be kept without your name. For questions, contact support.';
  (db.payouts || []).forEach(p => { // a prize already marked PAID must not stay in the wallet
    if (p.status !== 'PAID' || p.type === 'refund' || p.debited) return;
    p.debited = true; debitPrize(p);
  });
  db.matches.forEach(m => {
    const sz = sizeOf(m), js = db.joins.filter(j => j.matchId === m.id), used = new Set(js.filter(j => j.slot).map(j => j.slot + '-' + j.pos));
    js.filter(j => !j.slot).forEach(j => { for (let s = 1; s <= m.slots && !j.slot; s++) for (let p = 0; p < sz && !j.slot; p++) if (!used.has(s + '-' + p)) { j.slot = s; j.pos = p; used.add(s + '-' + p); } if (!j.slot) { j.slot = m.slots + 1; j.pos = 0; } });
  });
}
function debitPrize(p) {
  const u = db.users[p.uid]; if (!u) return;
  const a = Math.min(u.win, p.amount); if (a > 0) { u.win -= a; tx(u, 'debit', 'win', a, 'Prize paid: ' + p.match); }
}
// entry fee paid by UPI and the seat is removed: record the refund owed
function refundDue(m, row, seats) {
  if (!row.noDebit || !row.utr || !(num(m.fee) > 0)) return false;
  db.payouts.unshift({ id: uid(), type: 'refund', matchId: m.id, match: m.title, uid: row.uid, winner: (db.users[row.uid] || {}).username || row.team, amount: num(m.fee) * seats, payUtr: row.utr, ref: '', status: 'PENDING', at: Date.now() });
  return true;
}
// team lost its slot before submitting a UTR: remember it, so a late UTR can still be recorded
const expire = (m, row) => { if (num(m.fee) > 0 && row.noDebit && !row.utr) m.expired = { ...(m.expired || {}), [row.uid]: row.team }; };
const isBotUid = id => String(id).startsWith('bot:');
const notify = (to, title, body, image) => { if (Array.isArray(to)) { to = to.filter(x => !isBotUid(x)); if (!to.length) return 0; } db.notices.unshift({ id: uid(), title, body, image: image || '', to, at: Date.now() }); db.notices = db.notices.slice(0, 500); return queuePush(to, title, body, image); };

// ====== WEB PUSH (phone / browser notifications) ======
// VAPID keys are generated once and kept in Redis ("vapid"), so no extra env setup is needed.
let pushReady = false, vapidPublic = '';
async function initPush() {
  if (!webpush) return;
  try {
    let v = await redis.get('vapid');
    if (typeof v === 'string') v = JSON.parse(v);
    if (!v || !v.publicKey || !v.privateKey) { v = webpush.generateVAPIDKeys(); await redis.set('vapid', JSON.stringify(v)); console.log('Generated new VAPID keys'); }
    const subject = process.env.VAPID_SUBJECT || (SITE.startsWith('https://') ? SITE : 'mailto:admin@example.com');
    webpush.setVapidDetails(subject, v.publicKey, v.privateKey);
    vapidPublic = v.publicKey; pushReady = true;
  } catch (e) { console.error('Push init failed:', e.message); }
}
function pushTargets(to) { // to = array of user ids, or null/undefined = everyone
  const ids = Array.isArray(to) ? to : Object.keys(db.users), out = [];
  for (const id of ids) { const u = db.users[id]; if (u && !u.banned && u.push) for (const s of u.push) out.push({ uid: u.id, sub: s }); }
  return out;
}
async function sendAll(targets, payload) {
  const dead = [];
  for (let i = 0; i < targets.length; i += 20) {
    await Promise.all(targets.slice(i, i + 20).map(async t => {
      try { await webpush.sendNotification(t.sub, payload, { TTL: 86400, urgency: 'high' }); }
      catch (e) { if (e.statusCode === 404 || e.statusCode === 410) dead.push(t); else console.warn('push failed', e.statusCode || e.message, String(e.body || '').slice(0, 160)); }
    }));
  }
  if (dead.length) lock(async () => { // device uninstalled / permission revoked: forget it
    dead.forEach(t => {
      if (t.uid === '__admin') { db.adminPush = (db.adminPush || []).filter(p => p.endpoint !== t.sub.endpoint); return; }
      const u = db.users[t.uid]; if (u && u.push) u.push = u.push.filter(p => p.endpoint !== t.sub.endpoint);
    });
    await save().catch(() => {});
  });
}
function queuePush(to, title, body, image) { queueFcm(to, title, body, image); return queueWebPush(to, title, body, image); }
function queueFcm(to, title, body, image) {
  if (!fcm || !db || db.settings.pushEnabled === false) return 0;
  const ids = Array.isArray(to) ? to : Object.keys(db.users), targets = [];
  for (const id of ids) { const u = db.users[id]; if (u && !u.banned && u.fcm) for (const t of u.fcm) targets.push({ uid: u.id, token: t.token }); }
  if (!targets.length) return 0;
  const img = String(image || '');
  setImmediate(async () => {
    const dead = [];
    try {
      for (let i = 0; i < targets.length; i += 500) {
        const chunk = targets.slice(i, i + 500);
        const r = await fcm.sendEachForMulticast({ tokens: chunk.map(t => t.token), notification: { title: String(title || db.settings.appName).slice(0, 80), body: String(body || '').slice(0, 220), ...(/^https:\/\//.test(img) ? { imageUrl: img } : {}) }, android: { priority: 'high', notification: { channelId: 'wolfclash' } } });
        r.responses.forEach((x, k) => { if (!x.success && x.error && /not-registered|invalid-registration-token/.test(x.error.code || '')) dead.push(chunk[k]); else if (!x.success) console.warn('fcm failed', x.error && x.error.code); });
      }
    } catch (e) { console.error('fcm error', e.message); }
    if (dead.length) lock(async () => { dead.forEach(t => { const u = db.users[t.uid]; if (u && u.fcm) u.fcm = u.fcm.filter(x => x.token !== t.token); }); await save().catch(() => {}); });
  });
  return targets.length;
}
function queueWebPush(to, title, body, image) {
  if (!pushReady || !db || db.settings.pushEnabled === false) return 0;
  const targets = pushTargets(to); if (!targets.length) return 0;
  const logo = db.settings.logo || '', img = String(image || '');
  const payload = JSON.stringify({ title: String(title || db.settings.appName).slice(0, 80), body: String(body || '').slice(0, 220), url: '/', icon: /^https:\/\//.test(logo) ? logo : '', image: /^https:\/\//.test(img) ? img : '' });
  setImmediate(() => sendAll(targets, payload).catch(e => console.error('push error', e.message)));
  return targets.length;
}

const fT = t => new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
// ====== TELEGRAM ALERTS (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID on Render) ======
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '', TG_CHATS = String(process.env.TELEGRAM_CHAT_ID || '').split(',').map(x => x.trim()).filter(Boolean), TG_CHAT = TG_CHATS.join(','); // several chats/groups: TELEGRAM_CHAT_ID=111,222,-100333
if (!TG_TOKEN || !TG_CHAT) console.warn('!!! TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set: Telegram alerts are DISABLED !!!');
async function tgSend(text) {
  if (!TG_TOKEN || !TG_CHATS.length) return { ok: false, error: 'Telegram is not configured (set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID)' };
  const errs = [];
  await Promise.all(TG_CHATS.map(async chat => {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ chat_id: chat, text: String(text).slice(0, 3500), disable_web_page_preview: true })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) { console.warn('Telegram failed for', chat, ':', j.description || r.status); errs.push(chat + ': ' + (j.description || 'HTTP ' + r.status)); }
    } catch (e) { console.warn('Telegram failed for', chat, ':', e.message); errs.push(chat + ': ' + e.message); }
  }));
  return errs.length ? { ok: false, error: errs.join(' | ') } : { ok: true };
}
const tg = text => { tgSend(text); }; // fire and forget, never blocks or breaks a request
// Admin alert: saved in the panel list (db.adminAlerts) and sent to Telegram
function adminNotify(title, body) {
  db.adminAlerts = db.adminAlerts || [];
  db.adminAlerts.unshift({ id: uid(), title, body, at: Date.now() });
  db.adminAlerts = db.adminAlerts.slice(0, 100);
  tg(title + '\n' + body);
  return 0;
}

const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' });
  if (IS_PROD) res.set('Strict-Transport-Security', 'max-age=15552000');
  if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store');
  next();
});
app.use(cors(BASE_URL ? { origin: [BASE_URL, 'https://localhost', 'capacitor://localhost'] } : {})); // localhost = the Android app
const hits = new Map();
const rl = (max, ms) => (req, res, next) => {
  if (req.method !== 'POST') return next();
  const k = req.baseUrl + req.path + '|' + req.ip, now = Date.now(), h = (hits.get(k) || []).filter(t => now - t < ms);
  if (h.length >= max) return res.status(429).json({ error: 'Too many attempts. Please wait and try again.' });
  h.push(now); hits.set(k, h); if (hits.size > 5000) hits.clear(); next();
};
app.use(express.json({ limit: '3mb' }));
app.use(express.urlencoded({ extended: true }));
const buckets = new Map();
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 60e3).unref();
app.use('/api', (req, res, next) => {
  const now = Date.now(); let b = buckets.get(req.ip);
  if (!b || now > b.reset) buckets.set(req.ip, b = { n: 0, reset: now + 60e3 });
  if (++b.n > 300) return res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
  next();
});
app.use(['/api/rename', '/api/profile', '/api/fcm/register'], rl(20, 60e3));
app.use('/api/admin', (req, res, next) => {
  if (req.method === 'GET') return next();
  const url = req.originalUrl.split('?')[0];
  res.on('finish', () => {
    const login = url === '/api/admin/login', body = req.body || {};
    if (!req.actor && !login) return;
    const info = {};
    ['action', 'wallet', 'amount', 'reason', 'uid', 'slot', 'slot2', 'pos', 'status', 'role', 'utr', 'time', 'order', 'team', 'dq', 'kills', 'rank', 'note', 'matchId', 'kill', 'place'].forEach(k => { if (body[k] !== undefined) info[k] = String(body[k]).slice(0, 120); });
    const row = { at: Date.now(), actor: req.actor || 'login:' + String(body.username || '').slice(0, 30), ip: req.ip, method: req.method, url, code: res.statusCode, info };
    redis.rpush('audit', JSON.stringify(row)).then(() => redis.ltrim('audit', -2000, -1)).catch(e => console.warn('audit failed:', e.message));
  });
  next();
});

app.use(['/api/login', '/api/signup', '/api/admin/login', '/api/google/exchange', '/api/google/complete'], rl(10, 15 * 60e3));
app.use(['/api/deposit', '/api/withdraw', '/api/promo', '/api/daily', '/api/join', '/api/change-slot', '/api/password', '/api/admin/upload', '/api/push/subscribe', '/api/utr', '/api/dispute', '/api/account/delete'], rl(30, 60e3));
app.use((req, res, next) => { // gzip big text/JSON responses: 3-5x smaller on mobile data
  if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
  const send = res.send;
  res.send = function (body) {
    try {
      const ct = String(res.getHeader('Content-Type') || '');
      if (!res.getHeader('Content-Encoding') && typeof body === 'string' && body.length > 1024 && /json|text|javascript/.test(ct)) {
        const buf = zlib.gzipSync(body, { level: 5 });
        res.setHeader('Content-Encoding', 'gzip'); res.setHeader('Vary', 'Accept-Encoding');
        return send.call(this, buf);
      }
    } catch (e) { /* fall through to the plain response */ }
    return send.call(this, body);
  };
  next();
});
app.post('/api/chat', rl(30, 60e3));
app.use('/api', (req, res, next) => {
  if (db && db.settings.maintenance && !req.path.startsWith('/admin') && req.path !== '/settings' && req.path !== '/webhook') return res.status(503).json({ error: db.settings.maintenanceMsg });
  next();
});
const wrap = fn => (req, res) =>
  lock(async () => {
    try { await fn(req, res); }
    catch (e) { console.error(e); if (!res.headersSent) res.status(e.status || 500).json({ error: e.status ? e.message : 'Server error' }); }
  });
const fail = (m, s = 400) => { const e = new Error(m); e.status = s; throw e; };

function auth(req) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  try { return jwt.verify(t, JWT_SECRET); } catch { fail('Login required', 401); }
}
const user = req => { const p = auth(req); const u = db.users[p.id]; if (!u || p.admin || (p.pv || 0) !== (u.pv || 0)) fail('Login required', 401); if (u.banned) fail('Account banned', 403); return u; };
const MOD_ROUTES = new Set(['GET /api/admin/matches', ...['room', 'message', 'move', 'status', 'calllink', 'slot'].map(x => 'POST /api/admin/match/:id/' + x)]);
const admin = req => {
  const p = auth(req);
  if (p.admin) { req.actor = ADMIN_USER; return; }
  const u = user(req);
  if (u.role !== 'moderator' || !MOD_ROUTES.has(req.method + ' ' + req.route.path)) fail('Not allowed', 403);
  req.actor = u.username;
};
const total = u => u.dep + u.win + u.bonus;
const pub = u => ({ role: u.role || 'player', id: u.id, username: u.username, dep: u.dep, win: u.win, bonus: u.bonus, total: total(u), matches: u.matches, kills: u.kills, earning: u.earning, refCode: u.username, name: [u.firstName, u.lastName].filter(Boolean).join(' ') });
function tx(u, type, wallet, amt, note) {
  db.txns.unshift({ id: Math.floor(1e6 + Math.random() * 9e6), uid: u.id, type, wallet, amt, bal: u[wallet], note, at: Date.now() });
  archive.push(...db.txns.splice(5000));
}

// ====== AUTH ======
// Overall points table: placement + 1 point per kill, over all published results
const PLACE_PTS = [12, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 0];
const ptsOf = m => (m && m.pts) || db.pts || { place: PLACE_PTS, kill: 1 };
function standings(mid) {
  const T = {}, tb = t => (db.tieOrder || {})[t.team.toLowerCase()] || 999;
  db.matches.filter(m => m.status === 'resulted' && (!mid || m.id === mid)).sort((a, b) => a.time - b.time).forEach(m => {
    const cfg = ptsOf(m);
    (m.result || []).forEach(r => {
      const j = db.joins.find(x => x.matchId === m.id && x.uid === r.uid); if (!j || !j.team) return;
      const t = T[j.team.toLowerCase()] || (T[j.team.toLowerCase()] = { team: j.team, played: 0, booyah: 0, kills: 0, place: 0, total: 0, last: 999, dq: false, ban: false });
      t.played++; t.ban = t.ban || !!(db.users[r.uid] || {}).banned;
      if ((m.dqTeams || []).includes(r.uid)) { t.dq = true; t.last = 999; return; }
      const p = cfg.place[r.rank - 1] || 0;
      t.booyah += r.rank === 1 ? 1 : 0; t.kills += r.kills; t.place += p; t.total += p + r.kills * cfg.kill; t.last = r.rank || 999;
    });
  });
  return Object.values(T).sort((a, b) => a.ban - b.ban || (mid ? a.dq - b.dq : 0) || b.total - a.total || tb(a) - tb(b) || b.booyah - a.booyah || b.kills - a.kills || a.last - b.last);
}
app.get('/api/points', (req, res) => res.json(standings(req.query.m)));
app.get('/api/points/meta', (req, res) => res.json({
  cfg: ptsOf(db.matches.find(m => m.id === req.query.m)),
  matches: db.matches.filter(m => m.status === 'resulted').sort((a, b) => b.time - a.time).slice(0, 100).map(m => ({ id: m.id, title: m.title, time: m.time }))
}));
app.post('/api/admin/points-config', wrap(async (req, res) => {
  admin(req);
  const place = (Array.isArray(req.body.place) ? req.body.place : []).slice(0, 12).map(x => Math.max(0, num(x))), kill = Math.max(0, num(req.body.kill, 1));
  if (!place.length) fail('Enter placement points');
  if (req.body.matchId) { const m = db.matches.find(x => x.id === req.body.matchId); if (!m) fail('No match', 404); m.pts = { place, kill }; }
  else db.pts = { place, kill };
  await save(); res.json({ ok: true });
}));
app.get('/api/admin/disputes', wrap(async (req, res) => {
  admin(req);
  res.json(db.matches.flatMap(m => (m.disputes || []).map(d => { const r = (m.result || []).find(x => x.uid === d.uid) || {}; return { ...d, matchId: m.id, title: m.title, rank: r.rank || 0, kills: r.kills || 0 }; })).sort((a, b) => b.at - a.at));
}));
app.post('/api/admin/dispute', wrap(async (req, res) => {
  admin(req); const b = req.body, m = db.matches.find(x => x.id === b.matchId);
  const d = m && (m.disputes || []).find(x => x.uid === b.uid);
  if (!d || d.status) fail('No open dispute');
  if (!['accept', 'reject'].includes(b.action)) fail('Unknown action');
  if (b.action === 'accept') {
    const r = (m.result || []).find(x => x.uid === b.uid); if (!r) fail('This team is not in the result');
    const kills = Math.max(0, Math.floor(num(b.kills, r.kills))), rank = Math.max(0, Math.floor(num(b.rank, r.rank))), u = db.users[r.uid];
    if (u) u.kills += kills - r.kills;
    r.kills = kills; r.rank = rank;
  }
  d.status = b.action === 'accept' ? 'ACCEPTED' : 'REJECTED'; d.note = String(b.note || '').slice(0, 200);
  notify([d.uid], 'Dispute ' + d.status.toLowerCase() + ': ' + m.title, d.note || 'Check the points table.');
  log('Dispute ' + d.status + ': ' + d.team); await save(); res.json({ ok: true });
}));
app.get('/points', (req, res) => res.sendFile(path.join(__dirname, 'points.html')));
// No money in the scrims app
app.use(['/api/deposit', '/api/withdraw', '/api/webhook', '/api/promo', '/api/daily'], (req, res) => res.status(404).json({ error: 'Not available' }));

// WhatsApp call link: one per match, only for teams registered in that match
app.get('/api/call', wrap(async (req, res) => {
  const u = user(req), m = db.matches.find(x => x.id === req.query.m);
  if (!m || !db.joins.some(j => j.uid === u.id && j.matchId === m.id)) fail('Register your team first');
  if (!m.callLink) fail('Call link is not set yet');
  res.json({ link: m.callLink });
}));
app.post('/api/admin/match/:id/calllink', wrap(async (req, res) => {
  admin(req);
  const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404);
  const link = String(req.body.link || '').trim();
  if (link && !/^https:\/\/(call|chat)\.whatsapp\.com\/\S+$/.test(link)) fail('Enter a WhatsApp call or group link');
  m.callLink = link; await save(); res.json({ ok: true });
}));

app.post('/api/signup', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const ref = String(req.body.ref || '').trim().toLowerCase();
  const firstName = String(req.body.firstName || '').trim().slice(0, 30), lastName = String(req.body.lastName || '').trim().slice(0, 30);
  const phone = String(req.body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  const email = String(req.body.email || '').trim().toLowerCase();
  if (req.body.agree !== true) fail('Confirm that you are 18 or older and accept the terms');
  if (!firstName) fail('Enter your first name');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) fail('Username 3-20 chars (a-z, 0-9, _)');
  if (!/^[6-9]\d{9}$/.test(phone)) fail('Enter a valid 10-digit mobile number');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) fail('Enter a valid email address');
  if (password.length < 6) fail('Password min 6 chars');
  if (Object.values(db.users).some(u => u.username === username) || db.bots.some(b => b.username.toLowerCase() === username)) fail('Username already taken');
  if (Object.values(db.users).some(u => u.phone === phone)) fail('This mobile number is already registered');
  if (Object.values(db.users).some(u => u.email === email)) fail('This email is already registered');
  const u = { id: uid(), username, firstName, lastName, phone, email, hash: bcrypt.hashSync(password, 10), dep: 0, win: 0, bonus: 0, matches: 0, kills: 0, earning: 0, createdAt: Date.now(), referredBy: null, refPaid: false };
  if (ref) { const r = Object.values(db.users).find(x => x.username === ref); if (r && r.id !== u.id) u.referredBy = r.id; }
  const sb = num(db.settings.signupBonus);
  if (sb > 0 && u.referredBy) { u.bonus += sb; tx(u, 'credit', 'bonus', sb, 'Register bonus'); }
  db.users[u.id] = u;
  await save();
  tg(`🆕 New user: ${u.username}` + (u.referredBy ? ' (referred)' : '') + `\nTotal users: ${Object.keys(db.users).length}`);
  res.json({ token: jwt.sign({ id: u.id, pv: u.pv || 0 }, JWT_SECRET, { expiresIn: '60d' }), user: pub(u) });
}));


// ====== SIGN IN WITH GOOGLE (free; uses Google's tokeninfo endpoint, no extra package) ======
const googleId = () => ((db && db.settings.googleClientId) || GOOGLE_CLIENT_ID || '').trim();
const googleOn = () => !!googleId() && !(db && db.settings.features && db.settings.features.google === false);
const gCodes = new Map(); // one-time codes (60 s) handed to the browser after Google redirects back
const gCookie = req => (/(?:^|;\s*)g_csrf_token=([^;]+)/.exec(req.headers.cookie || '') || [])[1];
async function verifyGoogle(idToken) {
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken), { signal: AbortSignal.timeout(8000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.aud !== googleId() || !/^(https:\/\/)?accounts\.google\.com$/.test(j.iss || '') || String(j.email_verified) !== 'true' || !j.email || +j.exp * 1000 < Date.now()) fail('Google sign-in failed. Please try again.', 401);
  return { sub: String(j.sub), email: String(j.email).toLowerCase(), name: String(j.name || ''), given: String(j.given_name || ''), family: String(j.family_name || '') };
}
const sessionFor = u => ({ token: jwt.sign({ id: u.id, pv: u.pv || 0 }, JWT_SECRET, { expiresIn: '60d' }), user: pub(u) });
// Google redirects the browser here (POST). We verify, then bounce back to the app with a one-time code.
app.post('/api/google/redirect', (req, res) => lock(async () => {
  try {
    if (!googleOn()) throw new Error('off');
    const b = req.body || {}; if (!b.g_csrf_token || b.g_csrf_token !== gCookie(req)) throw new Error('csrf');
    const g = await verifyGoogle(String(b.credential || ''));
    const code = crypto.randomBytes(16).toString('hex');
    gCodes.set(code, { g, at: Date.now() }); if (gCodes.size > 500) for (const [k, v] of gCodes) if (Date.now() - v.at > 60e3) gCodes.delete(k);
    res.redirect('/app#/gc/' + code);
  } catch (e) { console.error('google redirect:', e.message); res.redirect('/app#/gerr'); }
}));
app.post('/api/google/exchange', wrap(async (req, res) => {
  if (!googleOn()) fail('Google sign-in is not enabled', 403);
  const code = String(req.body.code || ''), e = gCodes.get(code); gCodes.delete(code);
  if (!e || Date.now() - e.at > 60e3) fail('Google sign-in expired. Please try again.', 401);
  const g = e.g, users = Object.values(db.users);
  const u = users.find(x => x.googleId === g.sub) || users.find(x => x.email === g.email);
  if (u) {
    if (u.banned) fail('Account banned', 403);
    if (!u.googleId) {
      // the email on a password account was never verified: whoever set that password loses access
      if (!u.emailVerified) { u.hash = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10); u.pv = (u.pv || 0) + 1; u.push = []; u.fcm = []; }
      u.googleId = g.sub; u.emailVerified = true; await save();
    }
    return res.json(sessionFor(u));
  }
  // brand-new user: needs a username + mobile number once (wallet and withdraw need them)
  const base = (g.email.split('@')[0] || 'player').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 14) || 'player';
  let sug = base.length >= 3 ? base : base + 'play'; while (users.some(x => x.username === sug)) sug = base.slice(0, 14) + Math.floor(100 + Math.random() * 900);
  res.json({ needProfile: true, pending: jwt.sign({ gp: 1, ...g }, JWT_SECRET, { expiresIn: '15m' }), email: g.email, name: g.name, suggest: sug });
}));
app.post('/api/google/complete', wrap(async (req, res) => {
  if (!googleOn()) fail('Google sign-in is not enabled', 403);
  let g; try { g = jwt.verify(String(req.body.pending || ''), JWT_SECRET); if (!g.gp) throw 0; } catch { fail('Google sign-in expired. Please try again.', 401); }
  if (req.body.agree !== true) fail('Confirm that you are 18 or older and accept the terms');
  const username = String(req.body.username || '').trim().toLowerCase(), ref = String(req.body.ref || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) fail('Username 3-20 chars (a-z, 0-9, _)');
  if (!/^[6-9]\d{9}$/.test(phone)) fail('Enter a valid 10-digit mobile number');
  const users = Object.values(db.users);
  if (users.some(x => x.username === username) || db.bots.some(b => b.username.toLowerCase() === username)) fail('Username already taken');
  if (users.some(x => x.phone === phone)) fail('This mobile number is already registered');
  if (users.some(x => x.email === g.email || x.googleId === g.sub)) fail('This Google account is already registered. Go back and sign in again.');
  const u = { id: uid(), username, firstName: (g.given || g.name || username).slice(0, 30), lastName: (g.family || '').slice(0, 30), phone, email: g.email, emailVerified: true, googleId: g.sub, hash: bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10), dep: 0, win: 0, bonus: 0, matches: 0, kills: 0, earning: 0, createdAt: Date.now(), referredBy: null, refPaid: false };
  if (ref) { const r = users.find(x => x.username === ref); if (r) u.referredBy = r.id; }
  const sb = num(db.settings.signupBonus);
  if (sb > 0 && u.referredBy) { u.bonus += sb; tx(u, 'credit', 'bonus', sb, 'Register bonus'); }
  db.users[u.id] = u; await save();
  tg(`🆕 New user (Google): ${u.username}` + (u.referredBy ? ' (referred)' : '') + `\nTotal users: ${Object.keys(db.users).length}`);
  res.json(sessionFor(u));
}));

const loginFails = new Map();
app.post('/api/login', wrap(async (req, res) => {
  const idn = String(req.body.username || '').trim().toLowerCase();
  const nowT = Date.now(), recent = k => (loginFails.get(k) || []).filter(t => nowT - t < 15 * 60e3);
  const all = 'all|' + idn.slice(0, 60), fk = req.ip + '|' + idn.slice(0, 60), fl = recent(fk), fa = recent(all);
  if (fl.length >= 8 || fa.length >= 50) fail('Too many wrong attempts for this account. Try again in 15 minutes.', 429);
  const digits = idn.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
  const u = Object.values(db.users).find(x => x.username === idn || (x.email && x.email === idn) || (x.phone && digits && x.phone === digits));
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.hash)) { fl.push(nowT); if (loginFails.size > 5000) loginFails.clear(); loginFails.set(fk, fl); fa.push(nowT); loginFails.set(all, fa); fail('Wrong login details or password', 401); }
  loginFails.delete(fk); loginFails.delete(all);
  if (u.banned) fail('Account banned', 403);
  res.json({ token: jwt.sign({ id: u.id, pv: u.pv || 0 }, JWT_SECRET, { expiresIn: '60d' }), user: pub(u) });
}));

app.get('/api/me', wrap(async (req, res) => res.json(pub(user(req)))));

// ====== PUBLIC / HOME ======
app.get('/api/settings', wrap(async (req, res) => {
  const s = db.settings;
  res.json({ maintenance: s.maintenance, maintenanceMsg: s.maintenanceMsg, paidOpen: PAID && !!s.upiId, banners: s.banners, images: s.images || {}, dailyReward: s.dailyReward, withdrawFee: s.withdrawFee, rules: s.rules, format: s.format, refundPolicy: s.refundPolicy, telegram: s.telegram, whatsapp: s.whatsapp, appName: s.appName, pushEnabled: s.pushEnabled !== false, logo: s.logo, announcement: s.announcement, depositBonus: s.depositBonus, minDeposit: s.minDeposit, maxDeposit: s.maxDeposit, minWithdraw: s.minWithdraw, referrerBonus: s.referrerBonus, signupBonus: s.signupBonus, referralMinEntry: s.referralMinEntry, about: s.about, faq: s.faq, terms: s.terms, privacy: s.privacy, contact: s.contact, googleClientId: googleId(), features: s.features, theme: s.theme || {}, menuLinks: s.menuLinks || [], chatEnabled: s.chatEnabled !== false, chatQuick: s.chatQuick || [], chatHours: s.chatHours || '', faqList: s.faqList || [] });
}));

app.get('/api/games', wrap(async (req, res) => {
  res.json(db.games.map(g => ({ ...g, count: db.matches.filter(m => m.gameId === g.id && m.status === 'upcoming' && (PAID || !(num(m.fee) > 0))).length, paidCount: PAID ? db.matches.filter(m => m.gameId === g.id && m.status === 'upcoming' && num(m.fee) > 0).length : 0, freeCount: db.matches.filter(m => m.gameId === g.id && m.status === 'upcoming' && !(num(m.fee) > 0)).length })));
}));

const roomOpen = m => m.status === 'ongoing' || !m.roomShowMins || Date.now() >= m.time - m.roomShowMins * 6e4;
const matchView = (m, u) => {
  const joined = db.joins.filter(j => j.matchId === m.id), sz = sizeOf(m);
  const mySeats = u ? joined.filter(j => j.uid === u.id) : [], mine = mySeats[0];
  return { bot: !!m.isBot, renameMax: RENAME_MAX, renameClose: m.time - RENAME_CLOSE_MS, mySeats: mySeats.map(j => ({ slot: j.slot, pos: j.pos, ign: j.ign || '', left: Math.max(0, RENAME_MAX - (j.renames || 0)) })), id: m.id, gameId: m.gameId, title: m.title, image: m.image, time: m.time, prize: m.prize, perKill: m.perKill, fee: m.fee, type: m.type, map: m.map, slots: m.slots, size: sz, capacity: m.slots * sz, filled: joined.length, status: m.status, joined: !!mine, mine: mine ? { slot: mine.slot, pos: mine.pos } : null,
    team: (() => { const wi = u ? (m.waitlist || []).findIndex(w => w.uid === u.id) : -1; return {
      status: mine ? mine.status || 'CONFIRMED' : wi >= 0 ? 'WAITLIST' : u && (m.dq || []).includes(u.id) ? 'DISQUALIFIED' : null,
      waitPos: wi + 1, holdUntil: mine && !mine.utr ? mine.holdUntil : 0, utr: !!(mine && mine.utr), ciFrom: m.time - CI_OPEN, ciTo: m.time - CI_CLOSE,
      payTo: mine && mine.status === 'PENDING_VERIFY' ? db.settings.upiId : '', payAmount: num(m.fee) * 4, lateUtr: !!(u && !mine && (m.expired || {})[u.id]),
      disputeUntil: (m.resultAt || 0) + DISPUTE_MS, disputed: !!(u && (m.disputes || []).some(d => d.uid === u.id)) }; })(), seats: joined.map(j => ({ slot: j.slot, pos: j.pos, ign: j.ign, bot: !!j.bot, me: !!(u && j.uid === u.id) })), rankPrizes: m.rankPrizes || [], splitPrize: !!m.splitPrize, room: mine && (!mine.status || mine.status === 'CHECKED_IN' || mine.promoted && mine.status === 'CONFIRMED') && ['upcoming', 'ongoing'].includes(m.status) ? (roomOpen(m) ? { id: m.roomId, pass: m.roomPass } : { hidden: true, showAt: m.time - m.roomShowMins * 6e4 }) : null, result: m.status === 'resulted' ? m.result : null };
};
app.get('/api/matches', wrap(async (req, res) => {
  const u = (() => { try { return user(req); } catch { return null; } })();
  const { game, status = 'upcoming' } = req.query;
  let list = db.matches.filter(m => (!game || m.gameId === game) && m.status === status);
  if (!PAID && status === 'upcoming') list = list.filter(m => !(num(m.fee) > 0) || (u && db.joins.some(j => j.matchId === m.id && j.uid === u.id)));
  if (status === 'resulted') list = list.filter(m => db.joins.some(j => j.matchId === m.id)); // no players = not shown
  if (status === 'cancelled') list = list.filter(m => m.refunded === undefined || m.refunded > 0);
  list.sort((a, b) => status === 'resulted' ? b.time - a.time : a.time - b.time);
  res.json(list.slice(0, 100).map(m => matchView(m, u)));
}));

app.get('/api/match/:id', wrap(async (req, res) => {
  const u = (() => { try { return user(req); } catch { return null; } })();
  const m = db.matches.find(x => x.id === req.params.id);
  if (!m) fail('Match not found', 404);
  res.json(matchView(m, u));
}));

// Registered players of a match (team, position, in-game name and ID)
app.get('/api/match/:id/joinings', wrap(async (req, res) => {
  const u = user(req), m = db.matches.find(x => x.id === req.params.id); if (!m) fail('Match not found', 404);
  const rows = db.joins.filter(j => j.matchId === m.id).sort((a, b) => (a.slot || 0) - (b.slot || 0) || (a.pos || 0) - (b.pos || 0))
    .map(j => ({ team: j.slot || 0, pos: String.fromCharCode(65 + (j.pos || 0)), ign: j.ign || '', gid: j.gid || '', mine: j.uid === u.id, bot: !!j.bot }));
  res.json({ id: m.id, title: m.title, rows });
}));
const CI_OPEN = 15 * 6e4, CI_CLOSE = 5 * 6e4, HOLD_MS = 12 * 6e4, DISPUTE_MS = 30 * 6e4;
const teamRows = (m, id) => db.joins.filter(j => j.matchId === m.id && j.uid === id);
const freeSlot = m => { const t = new Set(db.joins.filter(j => j.matchId === m.id).map(j => j.slot)); for (let i = 1; i <= m.slots; i++) if (!t.has(i) && !(m.locked || []).includes(i)) return i; return 0; };
function addTeam(m, w, slot, promoted) {
  const paid = num(m.fee) > 0;
  w.players.forEach((p, pos) => db.joins.push({ id: uid(), matchId: m.id, uid: w.uid, team: w.team, ign: w.team + ' | ' + p.ign, gid: p.uid, contact: w.contact, slot, pos, at: Date.now(), noDebit: true, promoted, status: paid ? 'PENDING_VERIFY' : 'CONFIRMED', ...(paid ? { holdUntil: Date.now() + HOLD_MS } : {}) }));
  m.dq = (m.dq || []).filter(x => x !== w.uid);
  const u = db.users[w.uid]; if (u) u.matches++;
}
function sweepSlots() {
  let n = 0; const now = Date.now();
  for (const m of db.matches) {
    if (m.status !== 'upcoming') continue;
    const drop = test => {
      const rows = db.joins.filter(j => j.matchId === m.id && test(j)); if (!rows.length) return;
      db.joins = db.joins.filter(j => !rows.includes(j));
      const ids = [...new Set(rows.map(r => r.uid))];
      ids.forEach(id => { const u = db.users[id]; if (u) u.matches = Math.max(0, u.matches - 1); });
      m.dq = [...(m.dq || []), ...ids]; m.fullNotified = false; n++;
      notify(ids, 'Slot released: ' + m.title, 'Check-in or payment proof was not received in time.');
    };
    db.joins.forEach(j => { if (j.matchId === m.id && j.holdUntil && !j.utr && now > j.holdUntil) expire(m, j); });
    drop(j => j.holdUntil && !j.utr && now > j.holdUntil);
    if (now >= m.time - CI_CLOSE && !m.released) { m.released = true; n++; drop(j => j.status === 'CONFIRMED' && !j.promoted); }
    while (now < m.time && (m.waitlist || []).length && freeSlot(m)) {
      const w = m.waitlist.shift(); addTeam(m, w, freeSlot(m), now >= m.time - CI_CLOSE); n++;
      notify([w.uid], 'You got a slot: ' + m.title, 'Open the match page now.');
    }
  }
  return n;
}
const cleanPlayer = p => ({ ign: String((p && p.ign) || '').trim().slice(0, 30), uid: String((p && p.uid) || '').replace(/\D/g, '').slice(0, 15) });
app.post('/api/join', wrap(async (req, res) => {
  const u = user(req), m = db.matches.find(x => x.id === req.body.matchId);
  if (!m || m.status !== 'upcoming' || Date.now() >= m.time) fail('Match not available');
  if (m.regDeadline && Date.now() > m.regDeadline) fail('Registration is closed');
  if (num(m.fee) > 0 && !(PAID && db.settings.upiId)) fail('Paid matches are not open yet');
  const team = String(req.body.teamName || '').replace(/\|/g, '').trim().slice(0, 24), contact = String(req.body.contact || '').replace(/\D/g, '').slice(-10);
  const players = (Array.isArray(req.body.players) ? req.body.players : []).slice(0, 4).map(cleanPlayer);
  if (team.length < 2) fail('Team name required');
  if (!/^[6-9]\d{9}$/.test(contact)) fail('Enter the captain’s 10-digit mobile number');
  if (players.length !== 4 || players.some(p => !p.ign || p.uid.length < 6)) fail('Enter IGN and UID (min 6 digits) for all 4 players');
  if (new Set(players.map(p => p.uid)).size !== 4) fail('The same UID was entered twice');
  const rows = db.joins.filter(j => j.matchId === m.id), wl = m.waitlist || [];
  if (teamRows(m, u.id).length || wl.some(w => w.uid === u.id)) fail('You already registered a team');
  const low = team.toLowerCase();
  if ([...rows, ...wl].some(x => String(x.team).toLowerCase() === low)) fail('Team name already taken in this lobby');
  if (rows.some(j => j.contact === contact) || wl.some(w => w.contact === contact)) fail('This contact number is already registered');
  const used = new Set([...rows.map(j => j.gid), ...wl.flatMap(w => w.players.map(p => p.uid))]);
  const dup = players.find(p => used.has(p.uid)); if (dup) fail('UID already registered: ' + dup.uid);
  const w = { uid: u.id, team, contact, players, at: Date.now() };
  const want = Math.floor(num(req.body.slot)), slot = want >= 1 && want <= m.slots && !rows.some(j => j.slot === want) && !(m.locked || []).includes(want) ? want : freeSlot(m);
  if (want && slot && slot !== want) fail('This slot was just taken, please choose another');
  if (slot) addTeam(m, w, slot);
  else { if (wl.length >= 12) fail('Waitlist is full'); m.waitlist = [...wl, w]; }
  await save();
  res.json({ ok: true, waitlisted: !slot });
}));
const myTeam = (req) => { const u = user(req), m = db.matches.find(x => x.id === req.body.matchId); if (!m) fail('Match not found', 404); const rows = teamRows(m, u.id); if (!rows.length) fail('Register your team first'); return { u, m, rows }; };
app.post('/api/checkin', wrap(async (req, res) => {
  const { m, rows } = myTeam(req), now = Date.now();
  if (m.status !== 'upcoming' || now < m.time - CI_OPEN || now >= m.time - CI_CLOSE) fail('Check-in is open from 15 to 5 minutes before the match');
  if (rows[0].status !== 'CONFIRMED') fail('Your team is not confirmed yet');
  rows.forEach(j => { j.status = 'CHECKED_IN'; }); await save(); res.json({ ok: true });
}));
app.post('/api/utr', wrap(async (req, res) => {
  const me = user(req), old = db.matches.find(x => x.id === req.body.matchId);
  if (old && (old.expired || {})[me.id] && !teamRows(old, me.id).length) {
    const ref = String(req.body.utr || '').replace(/\D/g, '');
    if (ref.length !== 12) fail('Enter the 12-digit UTR');
    if (db.joins.some(j => j.utr === ref) || (db.proofs || []).some(p => p.utr === ref)) fail('This UTR was already submitted');
    refundDue(old, { noDebit: true, utr: ref, uid: me.id, team: old.expired[me.id] }, 4);
    db.proofs = [{ utr: ref, matchId: old.id, uid: me.id, at: Date.now() }, ...(db.proofs || [])].slice(0, 3000);
    delete old.expired[me.id];
    adminNotify('Late UTR, check the money then refund: ' + old.title, me.username + ' • ' + ref);
    await save(); return res.json({ ok: true });
  }
  const { m, rows } = myTeam(req), utr = String(req.body.utr || '').replace(/\D/g, '');
  if (rows[0].status !== 'PENDING_VERIFY') fail('No payment is pending');
  if (utr.length !== 12) fail('Enter the 12-digit UTR');
  if (db.joins.some(j => j.utr === utr)) fail('This UTR was already submitted');
  rows.forEach(j => { j.utr = utr; j.utrAt = Date.now(); });
  db.proofs = [{ utr, matchId: m.id, uid: rows[0].uid, at: Date.now() }, ...(db.proofs || [])].slice(0, 3000); adminNotify('UTR to verify: ' + m.title, rows[0].team + ' • ' + utr); await save(); res.json({ ok: true });
}));
app.post('/api/sub', wrap(async (req, res) => {
  const { m, rows } = myTeam(req), p = cleanPlayer(req.body), j = rows.find(x => x.pos === Math.floor(num(req.body.pos)));
  if (m.status !== 'upcoming' || Date.now() >= m.time - CI_OPEN) fail('Substitution closes 15 minutes before the match');
  if (rows.some(x => x.subbed)) fail('Only 1 substitution is allowed');
  if (!j || !p.ign || p.uid.length < 6) fail('Enter player number (1-4), IGN and UID');
  if (db.joins.some(x => x.matchId === m.id && x.gid === p.uid) || (m.waitlist || []).some(w => w.players.some(q => q.uid === p.uid))) fail('UID already registered');
  Object.assign(j, { gid: p.uid, ign: j.team + ' | ' + p.ign, subbed: true }); await save(); res.json({ ok: true });
}));
app.post('/api/dispute', wrap(async (req, res) => {
  const { u, m, rows } = myTeam(req), text = String(req.body.text || '').trim().slice(0, 500);
  if (m.status !== 'resulted' || Date.now() > (m.resultAt || 0) + DISPUTE_MS) fail('The dispute window is closed');
  if (text.length < 10) fail('Describe the problem (min 10 characters)');
  if ((m.disputes || []).some(d => d.uid === u.id)) fail('Dispute already submitted');
  m.disputes = [...(m.disputes || []), { uid: u.id, team: rows[0].team, text, at: Date.now() }];
  adminNotify('Dispute: ' + m.title, rows[0].team + ': ' + text); await save(); res.json({ ok: true });
}));
app.post('/api/change-slot', wrap(async (req, res) => {
  const u = user(req); const m = db.matches.find(x => x.id === req.body.matchId);
  if (!m || m.status !== 'upcoming') fail('Match not available');
  if (m.isBot) fail('This is a BOT match: only bots play in it');
  const mine = db.joins.filter(j => j.matchId === m.id && j.uid === u.id); if (!mine.length) fail('Join the match first');
  const sz = sizeOf(m), slot = Math.floor(num(req.body.slot)), pos = Math.floor(num(req.body.pos));
  if ((m.locked || []).includes(slot)) fail('This slot is locked');
  if (mine.length > 1) { // multi-seat: the whole team moves together to the new team (A, B, … stay the same)
    if (slot < 1 || slot > m.slots) fail('Choose a slot');
    if (mine.some(me => db.joins.some(j => j.matchId === m.id && j.slot === slot && j.pos === me.pos && !mine.includes(j)))) fail('Slot already booked');
    mine.forEach(me => { me.slot = slot; });
  } else {
    if (slot < 1 || slot > m.slots || pos < 0 || pos >= sz) fail('Choose a slot');
    if (db.joins.some(j => j.matchId === m.id && j.slot === slot && j.pos === pos)) fail('Slot already booked');
    mine[0].slot = slot; mine[0].pos = pos;
  }
  await save(); res.json({ ok: true });
}));
// Players may change their in-game name after joining: at most RENAME_MAX times per seat, until RENAME_CLOSE_MS before the match starts
const RENAME_MAX = 3, RENAME_CLOSE_MS = 3 * 60e3;
app.post('/api/rename', wrap(async (req, res) => {
  const u = user(req); const m = db.matches.find(x => x.id === req.body.matchId);
  if (!m || m.status !== 'upcoming') fail('Match not available');
  if (m.isBot) fail('This is a BOT match');
  if (Date.now() >= m.time - RENAME_CLOSE_MS) fail('Names are locked 3 minutes before the match starts');
  const mine = db.joins.filter(j => j.matchId === m.id && j.uid === u.id); if (!mine.length) fail('Join the match first');
  const j = mine.length === 1 ? mine[0] : mine.find(x => x.slot === Math.floor(num(req.body.slot)) && x.pos === Math.floor(num(req.body.pos)));
  if (!j) fail('Choose which seat to rename');
  const ign = String(req.body.ign || '').trim().replace(/\s+/g, ' ').slice(0, 30);
  if (!ign) fail('In-game name required');
  if (ign === j.ign) fail('This is already your name');
  if ((j.renames || 0) >= RENAME_MAX) fail('You have used all ' + RENAME_MAX + ' name changes for this seat');
  j.ign = ign; j.renames = (j.renames || 0) + 1;
  await save(); res.json({ ok: true, ign, left: RENAME_MAX - j.renames });
}));
app.get('/api/my-matches', wrap(async (req, res) => {
  const u = user(req);
  const st = req.query.status || 'upcoming';
  const ids = db.joins.filter(j => j.uid === u.id).map(j => j.matchId);
  res.json(db.matches.filter(m => ids.includes(m.id) && m.status === st).map(m => matchView(m, u)));
}));

app.get('/api/leaderboard', wrap(async (req, res) => {
  const range = req.query.range || 'monthly';
  const since = range === 'weekly' ? Date.now() - 7 * 864e5 : range === 'monthly' ? Date.now() - 30 * 864e5 : 0;
  const agg = {};
  db.txns.filter(t => t.type === 'prize' && t.at >= since).forEach(t => { agg[t.uid] = (agg[t.uid] || 0) + t.amt; });
  const bw = {}; (db.botWins || []).filter(w => w.at >= since).forEach(w => { const o = bw[w.botId] = bw[w.botId] || { name: w.name, win: 0, bot: true }; o.win += w.amt; });
  const rows = [...Object.entries(agg).filter(([id]) => db.users[id]).map(([id, w]) => ({ name: db.users[id]?.username || '?', win: w })), ...Object.values(bw)].sort((a, b) => b.win - a.win).slice(0, 50); // bots carry bot:true
  res.json(rows);
}));

app.get('/api/wallet', wrap(async (req, res) => {
  const u = user(req);
  res.json({ ...pub(u), history: db.txns.filter(t => t.uid === u.id).slice(0, 50), deposits: db.deposits.filter(d => d.uid === u.id).slice(-30).reverse(), withdrawals: db.withdrawals.filter(w => w.uid === u.id).slice(-30).reverse() });
}));

app.get('/api/transactions', wrap(async (req, res) => {
  const u = user(req), t = String(req.query.type || '');
  res.json(db.txns.filter(x => x.uid === u.id && (t === 'debit' ? x.type === 'debit' : t === 'credit' ? x.type !== 'debit' : true)).slice(0, 200));
}));
app.get('/api/notifications', wrap(async (req, res) => { const u = user(req); res.json(db.notices.filter(n => !n.to || n.to.includes(u.id)).slice(0, 50)); }));

// ====== PUSH SUBSCRIPTIONS ======
app.get('/api/push/key', (req, res) => res.json({ key: pushReady ? vapidPublic : null }));
app.post('/api/push/subscribe', wrap(async (req, res) => {
  const u = user(req), s = req.body && req.body.sub;
  if (!pushReady) fail('Push not available', 400);
  if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 600 || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') fail('Invalid subscription');
  const had = (u.push || []).some(p => p.endpoint === s.endpoint);
  Object.values(db.users).forEach(x => { if (x.push) x.push = x.push.filter(p => p.endpoint !== s.endpoint); }); // a device belongs to ONE account
  u.push = (u.push || []).concat({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh.slice(0, 200), auth: s.keys.auth.slice(0, 100) }, at: Date.now() }).slice(-5);
  await save();
  res.json({ ok: true });
}));
app.post('/api/push/test', wrap(async (req, res) => {
  const u = user(req);
  if (!pushReady) fail('Push is not available on the server', 400);
  const subs = u.push || []; if (!subs.length) fail('No device registered. Turn Push notifications off and on again.', 400);
  const payload = JSON.stringify({ title: 'Notifications are on ✅', body: 'You will now get match, wallet and result alerts.', url: '/', icon: '' });
  let sent = 0, last = '';
  await Promise.all(subs.map(async s => { try { await webpush.sendNotification(s, payload, { TTL: 300, urgency: 'high' }); sent++; } catch (e) { last = String(e.statusCode || e.message); console.warn('push test failed', last); if (e.statusCode === 404 || e.statusCode === 410) u.push = (u.push || []).filter(p => p.endpoint !== s.endpoint); } }));
  await save();
  if (!sent) fail('Could not reach your device (' + last + '). Turn notifications off and on again.', 400);
  res.json({ ok: true, sent });
}));
app.post('/api/push/unsubscribe', wrap(async (req, res) => {
  const u = user(req), ep = String((req.body && req.body.endpoint) || '');
  if (u.push) { u.push = u.push.filter(p => p.endpoint !== ep); await save(); }
  res.json({ ok: true });
}));
app.post('/api/fcm/register', wrap(async (req, res) => {
  const u = user(req), t = String((req.body && req.body.token) || '');
  if (t.length < 50 || t.length > 600) fail('Invalid token');
  Object.values(db.users).forEach(x => { if (x.fcm) x.fcm = x.fcm.filter(p => p.token !== t); }); // a device belongs to ONE account
  u.fcm = (u.fcm || []).concat({ token: t, at: Date.now() }).slice(-5);
  await save();
  res.json({ ok: true });
}));
app.get('/manifest.json', (q, r) => { r.type('application/manifest+json'); r.set('Cache-Control', 'no-cache'); r.sendFile(path.join(__dirname, 'manifest.json')); });
app.get(['/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/apple-touch-icon.png'], (q, r) => r.set('Cache-Control', 'public,max-age=86400').sendFile(path.join(__dirname, q.path.slice(1))));
app.get('/.well-known/assetlinks.json', (q, r) => { const f = path.join(__dirname, 'assetlinks.json'); if (!fsRaw.existsSync(f)) return r.status(404).end(); r.type('application/json'); r.set('Cache-Control', 'no-cache'); r.sendFile(f); });
app.get('/sw.js', (q, r) => { r.set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }); r.type('application/javascript'); r.sendFile(path.join(__dirname, 'sw.js')); });

// ====== DEPOSIT (ZAPUPI) ======
function bonusFor(amount) {
  const t = db.settings.depositBonus.filter(x => amount >= x.dep).sort((a, b) => b.dep - a.dep)[0];
  return t ? num(t.bonus) : 0;
}
// ZapUPI call (JSON body, zap_key always added server-side, never sent to the browser)
async function zapPost(endpoint, body) {
  let r;
  try {
    r = await fetch(`${ZAPUPI_API}/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ zap_key: ZAPUPI_KEY, ...body }), signal: AbortSignal.timeout(8000) });
  } catch (e) { fail('Payment gateway unreachable, try again', 502); }
  const j = await r.json().catch(() => null);
  if (!j || typeof j !== 'object') fail('Payment gateway returned an invalid reply', 502);
  return j;
}
app.post('/api/deposit', wrap(async (req, res) => {
  const u = user(req);
  const amount = Math.floor(num(req.body.amount));
  if (amount < db.settings.minDeposit || amount > db.settings.maxDeposit) fail(`Amount ${db.settings.minDeposit}-${db.settings.maxDeposit}`);
  if (!ZAPUPI_KEY) fail('Payment gateway not configured', 503);
  if (db.deposits.filter(x => x.uid === u.id && x.status === 'pending' && Date.now() - x.at < 30 * 60e3).length >= 5) fail('Too many unfinished payments. Please finish one or wait a few minutes.', 429);
  // Same amount, still unpaid, made in the last 10 minutes: give back the SAME payment link (no duplicate orders)
  const same = db.deposits.find(x => x.uid === u.id && x.status === 'pending' && x.amount === amount && x.url && Date.now() - x.at < 10 * 60e3);
  if (same) return res.json({ orderId: same.id, url: same.url, reused: true });
  const orderId = 'ORD' + Date.now() + crypto.randomBytes(3).toString('hex'); // unique per payment
  // Save the pending order FIRST, so a webhook can never arrive for an order we don't know about
  const d = { id: orderId, uid: u.id, amount, status: 'pending', at: Date.now() };
  db.deposits.push(d);
  await save();
  const payload = { order_id: orderId, amount: String(amount), remark: u.id };
  if (SITE) {
    payload.success_url = payload.failed_url = payload.timeout_url = SITE + '/app'; // back into the app after paying
    if (ZAPUPI_WEBHOOK_TOKEN) payload.webhook_url = `${SITE}/api/webhook?t=${encodeURIComponent(ZAPUPI_WEBHOOK_TOKEN)}`;
  }
  let j;
  try { j = await zapPost('create-order', payload); }
  catch (e) { d.status = 'failed'; await save().catch(() => {}); throw e; }
  const url = String(j.payment_url || (j.data && j.data.payment_url) || '');
  if (String(j.status).toLowerCase() !== 'success' || !/^https:\/\//i.test(url)) {
    console.error('ZapUPI create-order rejected:', JSON.stringify(j).slice(0, 300));
    d.status = 'failed'; await save();
    fail('Gateway error: ' + String(j.message || 'try again').slice(0, 100), 502);
  }
  d.url = url; await save();
  res.json({ orderId, url });
}));

// Confirms the payment with ZapUPI (never trusts the webhook body), then credits the wallet exactly once.
// Runs inside the global lock (wrap / lock), so two concurrent calls can't double-credit.
async function settleDeposit(d) {
  if (!ZAPUPI_KEY || !['pending', 'failed'].includes(d.status)) return d; // approved / under review = final
  const j = await zapPost('order-status', { order_id: d.id });
  const o = j.data;
  if (!o || typeof o !== 'object') return d; // unknown order / gateway error: leave as is
  if (o.order_id !== undefined && String(o.order_id) !== d.id) return d;
  const st = String(o.status || '').toLowerCase();
  if (st === 'success') {
    const txn = String(o.txn_id || '').slice(0, 100), env = String(o.environment || '').toLowerCase();
    if ((env === 'test' || /^DUMMY/i.test(txn)) && IS_PROD && ALLOW_ZAPUPI_TEST !== '1') { console.warn('Ignoring TEST-mode payment for', d.id); return d; }
    const gAmt = Number(o.amount), gPaid = o.pay_amount === undefined ? gAmt : Number(o.pay_amount);
    const u = db.users[d.uid];
    const dupTxn = txn && db.deposits.some(x => x !== d && x.status === 'approved' && x.txnId === txn);
    if (!u || !isFinite(gAmt) || !isFinite(gPaid) || Math.abs(gAmt - d.amount) > 0.001 || gPaid + 0.001 < d.amount || dupTxn) {
      d.status = 'review'; d.note = `Gateway said ${o.amount}/${o.pay_amount}, expected ${d.amount}${dupTxn ? ' (duplicate txn)' : ''}`;
      console.error('Deposit needs manual review:', d.id, d.note); log('Deposit flagged for review ' + d.id);
      tg(`⚠️ Deposit needs manual review\nOrder: ${d.id}\nUser: ${u ? u.username : d.uid}\nAmount: ₹${d.amount}\n${d.note}`);
      await save(); return d;
    }
    u.dep += d.amount; tx(u, 'credit', 'dep', d.amount, 'Deposit of orderId: ' + d.id);
    const b = bonusFor(d.amount);
    if (b > 0) { u.bonus += b; tx(u, 'credit', 'bonus', b, 'Deposit bonus'); }
    d.status = 'approved'; d.txnId = txn; d.utr = String(o.utr || '').slice(0, 40); d.paidAt = Date.now();
    notify([u.id], 'Deposit successful ✅', `₹${d.amount} added to your wallet` + (b > 0 ? ` + ₹${b} bonus` : ''));
    tg(`💰 Deposit successful\nUser: ${u.username}\nAmount: ₹${d.amount}` + (b > 0 ? ` (+₹${b} bonus)` : '') + `\nOrder: ${d.id}`);
    await save();
  } else if (st === 'failed' && d.status === 'pending') { d.status = 'failed'; await save(); }
  return d;
}
app.get('/api/deposit/check/:id', wrap(async (req, res) => {
  const u = user(req);
  const d = db.deposits.find(x => x.id === req.params.id && x.uid === u.id);
  if (!d) fail('Not found', 404);
  await settleDeposit(d);
  res.json({ status: d.status, user: pub(u) });
}));

// Settles every recent unpaid order of this user (used when the app is reopened after paying in a UPI app)
app.post('/api/deposit/sync', wrap(async (req, res) => {
  const u = user(req);
  const mine = db.deposits.filter(x => x.uid === u.id && x.url && ['pending', 'failed'].includes(x.status) && Date.now() - x.at < 24 * 3600e3).slice(-5);
  let approved = 0;
  for (const d of mine) { const was = d.status; try { await settleDeposit(d); } catch (e) { console.warn('sync failed', d.id, e.message); } if (was !== 'approved' && d.status === 'approved') approved++; }
  res.json({ approved, pending: mine.some(d => d.status === 'pending' && Date.now() - d.at < 35 * 60e3), user: pub(u) });
}));
// Safety net: even if the webhook never arrives and the user never comes back, credit paid orders within a minute
async function sweepDeposits() {
  const list = db.deposits.filter(d => d.url && d.status === 'pending' && Date.now() - d.at > 30e3 && Date.now() - d.at < 3 * 3600e3).slice(-5);
  for (const d of list) { try { await settleDeposit(d); } catch (e) { console.warn('sweep failed', d.id, e.message); } }
}

// ZapUPI webhook. The body is only used to learn WHICH order changed; the real status/amount come from the
// server-to-server order-status call above. ?t=<ZAPUPI_WEBHOOK_TOKEN> keeps random callers out.
const safeEq = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
app.post('/api/webhook', (req, res) => {
  if (ZAPUPI_WEBHOOK_TOKEN && !safeEq(req.query.t || '', ZAPUPI_WEBHOOK_TOKEN)) return res.status(401).json({ error: 'unauthorized' });
  const id = String((req.body && req.body.order_id) || '').trim().slice(0, 60);
  if (!id) return res.json({ status: 'ok' });
  lock(async () => {
    try {
      const d = db.deposits.find(x => x.id === id);
      if (d) await settleDeposit(d);
      res.json({ status: 'ok' }); // unknown orders also get 200 so ZapUPI stops retrying
    } catch (e) {
      console.error('Webhook failed for', id, e.message);
      if (!res.headersSent) res.status(503).json({ status: 'retry' }); // transient (gateway/DB down): ask ZapUPI to retry
    }
  });
});

// ====== WITHDRAW ======
app.post('/api/withdraw', wrap(async (req, res) => {
  const u = user(req);
  const amount = Math.floor(num(req.body.amount));
  const method = String(req.body.method || 'UPI').slice(0, 20);
  const upi = String(req.body.upi || '').trim().slice(0, 60);
  if (!/^[\w.\-]{2,}@[\w]{2,}$/.test(upi)) fail('Enter a valid UPI ID');
  if (amount < db.settings.minWithdraw) fail('Minimum withdraw ₹' + db.settings.minWithdraw);
  if (amount > u.win) fail('Win balance is too low');
  if (db.withdrawals.some(w => w.uid === u.id && w.status === 'pending')) fail('You already have a pending request');
  const today = istDay();
  if (db.withdrawals.filter(w => w.uid === u.id && istDay(w.at) === today && w.status !== 'rejected').length >= num(db.settings.maxWithdrawPerDay, 1)) fail('Daily withdraw limit reached');
  const fee = Math.round(amount * num(db.settings.withdrawFee)) / 100;
  u.win -= amount; tx(u, 'debit', 'win', amount, 'Withdraw request');
  db.withdrawals.push({ id: wid(), uid: u.id, username: u.username, method, upi, amount, fee, payout: amount - fee, status: 'pending', at: Date.now() });
  await save();
  tg(`💸 New withdrawal request\nUser: ${u.username}\nAmount: ₹${amount} (fee ₹${fee}, pay ₹${amount - fee})\nUPI: ${upi}`);
  res.json({ ok: true, user: pub(u) });
}));

// ====== ADMIN ======
app.post('/api/admin/login', wrap(async (req, res) => {
  if (!ADMIN_ENABLED) fail('Admin login disabled: set a strong ADMIN_PASS in Render', 503);
  const eq = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
  if (!(eq(req.body.username, ADMIN_USER) & eq(req.body.password, ADMIN_PASS))) fail('Wrong admin login', 401);
  res.json({ token: jwt.sign({ admin: true }, JWT_SECRET, { expiresIn: '12h' }) });
}));
app.get('/api/admin/stats', wrap(async (req, res) => {
  admin(req);
  res.json({ dbKB: Math.round(JSON.stringify(db).length / 1024), banned: Object.values(db.users).filter(u => u.banned).length, liabilities: Object.values(db.users).reduce((a, u) => a + u.win + u.dep + u.bonus, 0), pendingDeposits: db.deposits.filter(d => d.status === 'pending').length, pushUsers: Object.values(db.users).filter(u => u.push && u.push.length).length, openTickets: db.tickets.filter(t => t.chat && t.msgs.some(m => m.from === 'user' && m.at > (t.adminSeenAt || 0))).length, users: Object.keys(db.users).length, matches: db.matches.length, pendingWithdraw: db.withdrawals.filter(w => w.status === 'pending').length, depositTotal: db.deposits.filter(d => d.status === 'approved').reduce((a, d) => a + d.amount, 0), withdrawTotal: db.withdrawals.filter(w => w.status === 'approved').reduce((a, d) => a + d.amount, 0) });
}));
app.get('/api/admin/users', wrap(async (req, res) => { admin(req); res.json(Object.values(db.users).map(u => ({ ...pub(u), banned: !!u.banned, createdAt: u.createdAt, push: (u.push || []).length }))); }));
app.post('/api/admin/user/:id', wrap(async (req, res) => {
  admin(req);
  const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  const { action, wallet = 'dep', amount = 0 } = req.body;
  log('User ' + action + ' ' + u.username);
  if (action === 'ban') u.banned = true;
  else if (action === 'unban') u.banned = false;
  else if ((action === 'add' || action === 'deduct') && ['dep', 'win', 'bonus'].includes(wallet)) {
    const a = num(amount), reason = String(req.body.reason || '').trim().slice(0, 120);
    if (a <= 0) fail('Amount must be positive'); if (reason.length < 3) fail('Reason is required for balance adjustments');
    const d = action === 'add' ? a : Math.min(a, u[wallet]);
    u[wallet] += action === 'add' ? d : -d;
    tx(u, action === 'add' ? 'credit' : 'debit', wallet, d, 'Admin adjustment by ' + ADMIN_USER + ': ' + reason);
    log('Adjust ' + action + ' ' + d + ' ' + wallet + ' ' + u.username + ' (' + reason + ')');
  } else fail('Unknown action');
  await save(); res.json({ ok: true });
}));
app.get('/api/admin/games', wrap(async (req, res) => { admin(req); res.json(db.games); }));
app.post('/api/admin/game', wrap(async (req, res) => {
  admin(req);
  const { id, name, image } = req.body;
  if (id) { const g = db.games.find(x => x.id === id); if (g) { g.name = name; g.image = image || ''; } }
  else db.games.push({ id: uid(), name, image: image || '' });
  await save(); res.json({ ok: true });
}));
app.delete('/api/admin/game/:id', wrap(async (req, res) => { admin(req); db.games = db.games.filter(g => g.id !== req.params.id); await save(); res.json({ ok: true }); }));
app.get('/api/admin/matches', wrap(async (req, res) => {
  admin(req);
  res.json(db.matches.slice().reverse().map(m => ({ ...m, size: sizeOf(m), players: db.joins.filter(j => j.matchId === m.id).map(j => ({ team: j.team, status: j.status, utr: j.utr, utrAt: j.utrAt, holdUntil: j.holdUntil, imgHash: j.imgHash, dupUtr: proofDup(m, j, 'utr', j.utr), dupImg: proofDup(m, j, 'hash', j.imgHash), uid: j.uid, ign: j.ign, slot: j.slot, pos: j.pos, username: db.users[j.uid]?.username || (j.bot ? ((db.bots.find(x => 'bot:' + x.id === j.uid) || {}).username || 'bot') : undefined), bot: !!j.bot })) })));
}));
app.post('/api/admin/match', wrap(async (req, res) => {
  admin(req);
  const b = req.body;
  const data = { gameId: b.gameId, title: String(b.title || ''), image: b.image || '', time: new Date(b.time).getTime() || Date.now(), prize: num(b.prize), perKill: num(b.perKill), fee: num(b.fee), type: b.type || 'Solo', map: b.map || '', slots: Math.max(1, Math.floor(num(b.slots, 20))),
    ...(b.regDeadline !== undefined ? { regDeadline: b.regDeadline ? new Date(b.regDeadline).getTime() || 0 : 0 } : {}),
    ...(b.roomShowMins !== undefined ? { roomShowMins: Math.max(0, Math.floor(num(b.roomShowMins))) } : {}), roomId: b.roomId || '', roomPass: b.roomPass || '', rankPrizes: (Array.isArray(b.rankPrizes) ? b.rankPrizes : []).map(x => num(x)).filter(x => x > 0).slice(0, 50), splitPrize: !!b.splitPrize };
  if (data.fee > 0 && !PAID) fail('Paid matches are switched off. Keep the entry fee at 0.');
  const botFlag = false;
  const botIds = Array.isArray(b.botIds) ? [...new Set(b.botIds.map(String))].filter(id => db.bots.some(x => x.id === id)) : undefined;
  let saved;
  if (b.id) { const m = db.matches.find(x => x.id === b.id); if (!m) fail('No match', 404);
    const willBot = botFlag === undefined ? !!m.isBot : botFlag, nsz = SZ[data.type] || 1;
    if (willBot && db.joins.some(j => j.matchId === m.id && !isBotUid(j.uid))) fail('Real players already joined this match, so it cannot be a BOT match');
    const capChanged = data.slots !== m.slots || nsz !== sizeOf(m);
    if (m.isBot && (!willBot || (capChanged && m.status === 'upcoming'))) db.joins = db.joins.filter(j => !(j.matchId === m.id && isBotUid(j.uid))); // bots are seated again
    else if (!willBot && db.joins.some(j => j.matchId === m.id && (j.slot > data.slots || j.pos >= nsz))) fail('Some players’ slots are outside the new setting — move or kick them first');
    Object.assign(m, data); m.fullNotified = false; m.isBot = willBot;
    if (botIds !== undefined) m.botIds = botIds;
    if (!willBot) { delete m.botIds; delete m.botShort; delete m.isBot; }
    saved = m; }
  else { saved = { id: uid(), status: 'upcoming', ...data, ...(botFlag ? { isBot: true, botIds: botIds || [] } : {}) }; db.matches.push(saved); }
  if (saved.isBot) fillBots(saved);
  await save(); res.json({ ok: true, botShort: !!saved.botShort });
}));
app.post('/api/admin/match/:id/status', wrap(async (req, res) => {
  admin(req);
  const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404);
  if (!['upcoming', 'ongoing'].includes(m.status)) fail('Only upcoming or ongoing matches can be changed');
  if (['upcoming', 'ongoing'].includes(req.body.status)) m.status = req.body.status;
  if (m.isBot && m.status === 'ongoing' && !m.ongoingAt) m.ongoingAt = Date.now();
  await save(); res.json({ ok: true });
}));
// Cancel and refund the exact entry fee to every joined user (the caller runs save())
function cancelAndRefund(m, msg) {
  const fee = num(m.fee), js = db.joins.filter(j => j.matchId === m.id);
  const seen = new Set(); // a user can hold several seats: refund each seat’s fee, but reduce the matches count only once
  js.forEach(j => { const u = db.users[j.uid]; if (u) { if (fee > 0 && !j.noDebit) { u.dep += fee; tx(u, 'credit', 'dep', fee, 'Refund: ' + m.title); } if (!seen.has(j.uid)) { seen.add(j.uid); u.matches = Math.max(0, u.matches - 1); } } });
  // UTR-paid teams have no wallet debit: log a PENDING refund for the admin to send by UPI
  const owed = [...new Set(js.filter(j => j.noDebit && j.utr && fee > 0).map(j => j.uid))];
  owed.forEach(id => { const rows = js.filter(j => j.uid === id && j.noDebit); db.payouts.unshift({ id: uid(), type: 'refund', matchId: m.id, match: m.title, uid: id, winner: (db.users[id] || {}).username || rows[0].team, amount: fee * rows.length, payUtr: rows[0].utr, ref: '', status: 'PENDING', at: Date.now() }); });
  if (owed.length) { notify(owed, 'Match cancelled: ' + m.title, 'Your refund is pending. It will be sent by UPI after your payment is verified.'); adminNotify('Refunds pending: ' + m.title, owed.length + ' team(s), see Payout log'); }
  const wallet = [...new Set(js.filter(j => !j.noDebit && fee > 0).map(j => j.uid))], rest = [...new Set(js.map(j => j.uid))].filter(id => !owed.includes(id) && !wallet.includes(id));
  if (wallet.length) notify(wallet, 'Match cancelled: ' + m.title, msg || 'Entry fee has been refunded.');
  if (rest.length) notify(rest, 'Match cancelled: ' + m.title, 'This match will not be played.');
  js.forEach(j => expire(m, j));
  db.joins = db.joins.filter(j => j.matchId !== m.id);
  m.status = 'cancelled'; m.cancelledAt = Date.now(); m.refunded = js.length;
  return js.length;
}
// delete a match for good; unfinished matches are cancelled and refunded first
function removeMatch(m) {
  if (m.status === 'upcoming' || m.status === 'ongoing') cancelAndRefund(m);
  db.joins = db.joins.filter(j => j.matchId !== m.id);
  db.matches = db.matches.filter(x => x.id !== m.id);
}
app.post('/api/admin/matches/delete', wrap(async (req, res) => {
  admin(req); const ids = new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(String)); if (!ids.size) fail('Select matches');
  const list = db.matches.filter(m => ids.has(m.id)); list.forEach(removeMatch);
  log('Deleted ' + list.length + ' match(es)'); await save(); res.json({ ok: true, deleted: list.length });
}));
app.post('/api/admin/match/:id/cancel', wrap(async (req, res) => {
  admin(req);
  const m = db.matches.find(x => x.id === req.params.id); if (!m || m.status === 'resulted' || m.status === 'cancelled') fail('Cannot cancel');
  cancelAndRefund(m); log('Match cancelled+refunded: ' + m.title);
  await save(); res.json({ ok: true });
}));

// Auto: match is not full at start time -> cancel + refund + create the same match on the next date at the same time
const DAY = 864e5;
function autoProcessMatches() {
  const now = Date.now(); let changed = 0;
  const before = db.matches.length; db.matches = db.matches.filter(m => !(m.status === 'cancelled' && m.autoCancelled)); changed += before - db.matches.length; // clear old auto-cancelled matches
  for (const m of db.matches.slice()) {
    if (m.isBot) { // BOT match: bots fill it, it goes Ongoing by itself at start time (no refunds, no real money)
      if (m.status === 'upcoming') { if (fillBots(m)) changed++; if (m.time && m.time <= now && !m.botShort) { m.status = 'ongoing'; m.ongoingAt = now; log('BOT match started: ' + m.title); changed++; } }
      continue;
    }
    if (m.status !== 'upcoming' || !m.time || m.time > now) continue;
    if (db.joins.some(j => j.matchId === m.id && j.status === 'CHECKED_IN')) continue; // checked-in teams: admin starts the match
    if (db.joins.filter(j => j.matchId === m.id).length >= m.slots * sizeOf(m)) continue; // full: the admin handles it
    const n = cancelAndRefund(m, 'The match did not fill up, so it was cancelled and your entry fee was refunded. A new match has been scheduled for the next date at the same time.');
    if (m.scheduleId) {
      if (n > 0) { log(`Auto-cancel (not full) + refund ${n} player(s): ${m.title} (the daily schedule will create the next match automatically)`); tg(`❌ Match auto-cancelled (not full): ${m.title}\nRefunded ${n} player(s).`); }
      if (!m.expired) db.matches = db.matches.filter(x => x.id !== m.id); changed++; continue; // removed from the matches list (no alert if nobody joined)
    }
    let t = m.time + DAY; while (t <= now) t += DAY; // next date, same time (always in the future)
    const { id, status, cancelledAt, result, fullNotified, rescheduledTo, autoCancelled, refunded, waitlist, dq, dqTeams, pts, released, disputes, resultAt, expired, ...rest } = m;
    const nm = { ...rest, id: uid(), status: 'upcoming', time: t };
    if (m.regDeadline) nm.regDeadline = m.regDeadline + (t - m.time);
    db.matches.push(nm);
    if (!m.expired) db.matches = db.matches.filter(x => x.id !== m.id);
    if (n > 0) { log(`Auto-cancel (not full) + refund ${n} player(s): ${m.title} -> new match ${fT(t)}`); tg(`❌ Match auto-cancelled (not full): ${m.title}\nRefunded ${n} player(s). New match: ${fT(t)}`); }
    changed++;
  }
  return changed;
}

// ====== DAILY SCHEDULE: matches are created automatically every day (time in IST) ======
const IST_MS = 19800000;
const timeLabel = ms => new Date(ms + IST_MS).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).toUpperCase();
function slotMinutes(s) {
  const st = String(s.time || '').match(/^(\d{1,2}):(\d{2})$/); if (!st || +st[1] > 23 || +st[2] > 59) return [];
  const start = +st[1] * 60 + +st[2], en = String(s.endTime || '').match(/^(\d{1,2}):(\d{2})$/), gap = Math.floor(num(s.gapMins));
  if (!en || !(gap >= 5)) return [start];
  let end = +en[1] * 60 + +en[2]; if (end < start) end += 1440;
  const out = []; for (let t = start; t <= end && out.length < 96; t += gap) out.push(t);
  return out;
}
function runSchedules() {
  const now = Date.now(); let made = 0;
  for (const s of db.schedules || []) {
    if (!s.active) continue;
    const slots = slotMinutes(s); if (!slots.length) continue;
    const horizon = Math.min(72, Math.max(1, num(s.aheadHours, 24))) * 36e5;
    const ist = new Date(now + IST_MS), gm = (db.games || []).find(g => g.id === s.gameId);
    for (let off = 0; off <= 3; off++) for (const mins of slots) {
      const base = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + off, 0, mins) - IST_MS;
      if (base <= now || base > now + horizon) continue;
      if (Array.isArray(s.days) && s.days.length && !s.days.includes(new Date(base + IST_MS).getUTCDay())) continue;
      if (db.matches.some(m => m.scheduleId === s.id && m.time === base)) continue; // not re-created even if the match was cancelled or resulted
      s.seq = (s.seq || 0) + 1;
      let raw = String(s.title || '').trim() || (gm ? gm.name : 'Match');
      if (!/\{n\}|\{time\}/.test(raw) && slots.length > 1) raw += ' {time}';
      const title = raw.replace('{n}', String(s.seq + num(s.startNo))).replace('{time}', timeLabel(base));
      db.matches.push({ id: uid(), status: 'upcoming', scheduleId: s.id, gameId: s.gameId, title, image: s.image || '', time: base, prize: num(s.prize), perKill: num(s.perKill), fee: num(s.fee), type: s.type || 'Solo', map: s.map || '', slots: Math.max(1, Math.floor(num(s.slots, 20))),
        regDeadline: num(s.regMins) > 0 ? base - num(s.regMins) * 6e4 : 0, roomShowMins: Math.max(0, Math.floor(num(s.roomShowMins))), roomId: '', roomPass: '', rankPrizes: (s.rankPrizes || []).map(x => num(x)).filter(x => x > 0).slice(0, 50), splitPrize: !!s.splitPrize });
      made++;
    }
  }
  return made;
}

// ====== AUTO NOTIFICATIONS: admin picks time (IST), frequency and message ======
function broadcast(title, body, image) {
  db.notices.unshift({ id: uid(), title, body, image: image || '', at: Date.now() });
  db.notices = db.notices.slice(0, 500);
  return queuePush(null, title, body, image);
}
const istKey = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
function runAutoNotifs() {
  const now = Date.now(); let sent = 0;
  const ist = new Date(now + IST_MS), nowMin = ist.getUTCHours() * 60 + ist.getUTCMinutes(), today = istKey(now), dow = ist.getUTCDay();
  for (const a of db.autoNotifs || []) {
    if (!a.active) continue;
    const [hh, mm] = String(a.time || '').split(':').map(Number); if (!(hh >= 0 && hh < 24 && mm >= 0 && mm < 60)) continue;
    const t = hh * 60 + mm;
    if (nowMin < t || nowMin >= t + 60) continue; // fires within an hour after the chosen time (covers a sleeping server)
    if (a.lastKey === today) continue;
    if (a.freq === 'once' && a.date !== today) continue;
    if (a.freq === 'days' && !(a.days || []).includes(dow)) continue;
    a.lastKey = today; if (a.freq === 'once') a.active = false;
    broadcast(a.title, a.body, a.image); sent++;
  }
  return sent;
}
function runAutoMatches() {
  if (!db) return;
  lock(async () => {
    try { if (sweepSlots() + autoProcessMatches() + runSchedules() + runAutoNotifs()) await save(); }
    catch (e) { console.error('auto match job failed:', e.message); }
  });
}

// ====== Schedule admin routes ======
app.get('/api/admin/schedules', wrap(async (req, res) => { admin(req); res.json(db.schedules); }));
app.post('/api/admin/schedule', wrap(async (req, res) => {
  admin(req); const b = req.body;
  const tm = String(b.time || '').match(/^(\d{1,2}):(\d{2})$/); if (!tm || +tm[1] > 23 || +tm[2] > 59) fail('Enter the time in HH:MM format (IST)');
  if (!(SZ[b.type || 'Solo'])) fail('Invalid type');
  const data = { active: b.active !== false, gameId: b.gameId || '', title: String(b.title || '').trim().slice(0, 120), endTime: /^\d{1,2}:\d{2}$/.test(String(b.endTime || '')) ? String(b.endTime).padStart(5, '0') : '', gapMins: Math.max(0, Math.floor(num(b.gapMins))), image: b.image || '', time: tm[1].padStart(2, '0') + ':' + tm[2],
    days: (Array.isArray(b.days) ? b.days : []).map(Number).filter(d => d >= 0 && d <= 6), type: b.type || 'Solo', map: String(b.map || ''), slots: Math.max(1, Math.floor(num(b.slots, 20))),
    fee: num(b.fee), prize: num(b.prize), perKill: num(b.perKill), regMins: Math.max(0, Math.floor(num(b.regMins))), roomShowMins: Math.max(0, Math.floor(num(b.roomShowMins))),
    aheadHours: Math.min(72, Math.max(1, Math.floor(num(b.aheadHours, 24)))), startNo: Math.max(0, Math.floor(num(b.startNo))),
    rankPrizes: (Array.isArray(b.rankPrizes) ? b.rankPrizes : []).map(x => num(x)).filter(x => x > 0).slice(0, 50), splitPrize: !!b.splitPrize };
  if (data.fee > 0 && !PAID) fail('Paid matches are switched off. Keep the entry fee at 0.');
  if (b.id) { const s = db.schedules.find(x => x.id === b.id); if (!s) fail('No schedule', 404); Object.assign(s, data); }
  else db.schedules.push({ id: uid(), seq: 0, ...data });
  log('Daily schedule saved: ' + (data.title || 'auto title') + ' @ ' + data.time + (data.endTime ? ' to ' + data.endTime + ' every ' + data.gapMins + ' min' : ''));
  const created = runSchedules(); await save(); res.json({ ok: true, created });
}));
app.post('/api/admin/schedule/:id/toggle', wrap(async (req, res) => {
  admin(req); const s = db.schedules.find(x => x.id === req.params.id); if (!s) fail('No schedule', 404);
  s.active = !s.active; log('Daily schedule ' + (s.active ? 'ON' : 'OFF') + ': ' + s.title); const created = s.active ? runSchedules() : 0; await save(); res.json({ ok: true, active: s.active, created });
}));
app.delete('/api/admin/schedule/:id', wrap(async (req, res) => { admin(req); db.schedules = db.schedules.filter(x => x.id !== req.params.id); log('Daily schedule deleted'); await save(); res.json({ ok: true }); }));
app.get('/api/admin/autonotifs', wrap(async (req, res) => { admin(req); res.json(db.autoNotifs || []); }));
app.post('/api/admin/autonotif', wrap(async (req, res) => {
  admin(req); const b = req.body; db.autoNotifs = db.autoNotifs || [];
  const tm = String(b.time || '').match(/^(\d{1,2}):(\d{2})$/); if (!tm || +tm[1] > 23 || +tm[2] > 59) fail('Choose a time');
  const title = String(b.title || '').trim().slice(0, 100), body = String(b.body || '').trim().slice(0, 500);
  if (!title) fail('Title required'); if (!['daily', 'once', 'days'].includes(b.freq)) fail('Choose how often');
  const days = (Array.isArray(b.days) ? b.days : []).map(Number).filter(d => d >= 0 && d <= 6);
  if (b.freq === 'days' && !days.length) fail('Select at least one day');
  const time = tm[1].padStart(2, '0') + ':' + tm[2], ist = new Date(Date.now() + IST_MS);
  if (b.freq === 'once' && +tm[1] * 60 + +tm[2] < ist.getUTCHours() * 60 + ist.getUTCMinutes()) fail('That time has already passed today. Choose a later time or pick Daily.');
  const data = { title, body, time, freq: b.freq, days: b.freq === 'days' ? days : [], date: b.freq === 'once' ? istKey(Date.now()) : '', active: true, lastKey: '' };
  if (b.id) { const a = db.autoNotifs.find(x => x.id === b.id); if (!a) fail('Not found', 404); Object.assign(a, data); } else db.autoNotifs.push({ id: uid(), ...data });
  log('Auto notification saved: ' + title + ' @ ' + time); await save(); res.json({ ok: true });
}));
app.post('/api/admin/autonotif/:id/toggle', wrap(async (req, res) => { admin(req); const a = (db.autoNotifs || []).find(x => x.id === req.params.id); if (!a) fail('Not found', 404); a.active = !a.active; a.lastKey = ''; await save(); res.json({ ok: true, active: a.active }); }));
app.delete('/api/admin/autonotif/:id', wrap(async (req, res) => { admin(req); db.autoNotifs = (db.autoNotifs || []).filter(x => x.id !== req.params.id); await save(); res.json({ ok: true }); }));
app.post('/api/admin/schedules/run', wrap(async (req, res) => { admin(req); const created = runSchedules(); if (created) await save(); res.json({ ok: true, created }); }));

// ====== BOTS: demo players made in the admin panel. They are always labelled BOT, only play in matches the admin marks as "BOT match",
// never touch a wallet, and are never counted in the public landing stats. Real players and bots are never mixed in one match. ======
// Bot system removed
const fillBots = () => 0;
const botBusy = () => false;

app.post('/api/admin/match/:id/result', wrap(async (req, res) => {
  admin(req);
  const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404);
  if (m.isBot) fail('This is a BOT match: use the BOT result button');
  if (m.status === 'resulted') fail('Already resulted');
  if (m.status === 'cancelled') fail('This match was cancelled and refunded');
  const rows = Array.isArray(req.body.results) ? req.body.results : [];
  const seen = new Set(), maxRP = Math.max(num(m.prize), ...(m.rankPrizes || []), 0);
  rows.forEach(r => {
    const u = db.users[r.uid];
    if (!u || !db.joins.some(x => x.matchId === m.id && x.uid === u.id)) fail('Player not registered in this match: ' + r.uid);
    if (seen.has(u.id)) fail('Duplicate player in results: ' + u.username);
    seen.add(u.id);
    if (num(r.kills) < 0 || num(r.rank) < 0 || num(r.prize) < 0) fail('Negative values not allowed');
    if (num(r.prize) > maxRP * db.joins.filter(x => x.matchId === m.id && x.uid === u.id).length) fail('Rank prize for ' + u.username + ' exceeds the prizes configured on this match');
  });
  m.result = [];
  rows.forEach(r => {
    const u = db.users[r.uid]; if (!u) return;
    const js = db.joins.filter(x => x.matchId === m.id && x.uid === u.id), j = { ...(js[0] || {}), ign: [...new Set(js.map(x => x.ign))].join(' + ') };
    const kills = Math.floor(num(r.kills)), rank = Math.floor(num(r.rank)), rp = num(r.prize), kp = kills * num(m.perKill), amt = rp + kp;
    u.kills += kills;
    if (amt > 0) { u.win += amt; u.earning += amt; tx(u, 'prize', 'win', amt, 'Winning: ' + m.title); }
    m.result.push({ uid: u.id, username: u.username, ign: j.ign || '', slot: j.slot, pos: j.pos, rank, kills, prize: amt, rankPrize: rp, killPrize: kp });
    notify([u.id], 'Result: ' + m.title, (rank ? 'Rank #' + rank + ' • ' : '') + kills + ' kills' + (amt > 0 ? ' • You won ₹' + amt + ' 🎉' : ''));
  });
  m.result.sort((a, b) => (a.rank || 999) - (b.rank || 999) || b.kills - a.kills);
  m.result.filter(r => r.prize > 0).forEach(r => db.payouts.unshift({ id: uid(), matchId: m.id, match: m.title, uid: r.uid, winner: r.username, amount: r.prize, ref: '', status: 'PENDING', at: Date.now() }));
  delete m.resultDraft;
  m.status = 'resulted'; m.resultAt = Date.now(); log('Result published: ' + m.title);
  await save(); res.json({ ok: true });
}));
app.get('/api/admin/withdrawals', wrap(async (req, res) => { admin(req); res.json(db.withdrawals.slice().reverse()); }));
app.post('/api/admin/withdrawal/:id', wrap(async (req, res) => {
  admin(req);
  const w = db.withdrawals.find(x => String(x.id) === req.params.id); if (!w || w.status !== 'pending') fail('Not pending');
  log('Withdraw ' + req.body.action + ' #' + w.id);
  if (req.body.action === 'approve') { w.status = 'approved'; notify([w.uid], 'Withdrawal approved ✅', `₹${w.payout} sent to ${w.upi}`); }
  else { w.status = 'rejected'; const u = db.users[w.uid]; if (u) { u.win += w.amount; tx(u, 'credit', 'win', w.amount, 'Withdraw refund'); } notify([w.uid], 'Withdrawal rejected', `₹${w.amount} refunded to your winning wallet`); }
  await save(); res.json({ ok: true });
}));
app.get('/api/admin/deposits', wrap(async (req, res) => { admin(req); res.json(db.deposits.slice().reverse().slice(0, 200).map(d => ({ ...d, username: db.users[d.uid]?.username }))); }));
app.get('/api/admin/settings', wrap(async (req, res) => { admin(req); res.json(db.settings); }));
app.post('/api/admin/settings', wrap(async (req, res) => {
  admin(req);
  const s = req.body || {};
  ['appName', 'logo', 'announcement', 'maintenanceMsg', 'rules', 'format', 'refundPolicy', 'telegram', 'whatsapp', 'about', 'faq', 'terms', 'privacy', 'contact', 'upiId'].forEach(k => { if (typeof s[k] === 'string') db.settings[k] = s[k]; });
  ['dailyReward', 'withdrawFee', 'maxWithdrawPerDay', 'signupBonus', 'referrerBonus', 'referralMinEntry', 'minDeposit', 'maxDeposit', 'minWithdraw'].forEach(k => { if (s[k] !== undefined) db.settings[k] = num(s[k]); });
  if (typeof s.googleClientId === 'string') db.settings.googleClientId = s.googleClientId.trim().slice(0, 200);
  ['chatAutoReply', 'chatHours'].forEach(k => { if (typeof s[k] === 'string') db.settings[k] = s[k].slice(0, 400); });
  if (typeof s.chatEnabled === 'boolean') db.settings.chatEnabled = s.chatEnabled;
  if (Array.isArray(s.chatCanned)) db.settings.chatCanned = s.chatCanned.map(x => String(x).trim().slice(0, 300)).filter(Boolean).slice(0, 15);
  if (Array.isArray(s.chatQuick)) db.settings.chatQuick = s.chatQuick.map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 12);
  if (Array.isArray(s.faqList)) db.settings.faqList = s.faqList.filter(x => x && x.q && x.a).map(x => ({ q: String(x.q).slice(0, 150), a: String(x.a).slice(0, 800) })).slice(0, 30);
  if (Array.isArray(s.menuLinks)) db.settings.menuLinks = s.menuLinks.filter(x => x && x.label && /^https?:\/\//i.test(String(x.url || ''))).map(x => ({ label: String(x.label).slice(0, 40), url: String(x.url).slice(0, 400) })).slice(0, 8);
  if (s.features && typeof s.features === 'object') { const f = {}; ['addCash', 'withdraw', 'daily', 'referral', 'promo', 'leaderboard', 'google', 'rules'].forEach(k => { f[k] = s.features[k] !== false; }); db.settings.features = f; }
  if (s.theme && typeof s.theme === 'object') { const th = {}; ['bg', 's1', 's2', 'line', 'acc', 'lime', 'gold', 'hd'].forEach(k => { if (/^#[0-9a-fA-F]{6}$/.test(String(s.theme[k] || ''))) th[k] = s.theme[k]; }); db.settings.theme = th; }
  if (typeof s.maintenance === 'boolean') db.settings.maintenance = s.maintenance;
  if (typeof s.pushEnabled === 'boolean') db.settings.pushEnabled = s.pushEnabled;
  if (s.images && typeof s.images === 'object') { const o = {}; ['loginBg','addCash','refer','promo','wallet','profile','paid','free','appBg','matchHero','trophy'].forEach(k => { if (typeof s.images[k] === 'string' && s.images[k].length < 600) o[k] = s.images[k].trim(); }); db.settings.images = o; }
  if (Array.isArray(s.banners)) db.settings.banners = s.banners.filter(b => b && b.img).slice(0, 10);
  if (Array.isArray(s.depositBonus)) db.settings.depositBonus = s.depositBonus.map(x => ({ dep: num(x.dep), bonus: num(x.bonus) }));
  await save(); res.json({ ok: true });
}));
app.post('/api/admin/notice', wrap(async (req, res) => {
  admin(req);
  const title = String(req.body.title || '').trim(), body = String(req.body.body || '').trim();
  if (!title) fail('Title required');
  db.notices.unshift({ id: uid(), title, body, image: String(req.body.image || ''), at: Date.now() });
  db.notices = db.notices.slice(0, 500);
  const devices = queuePush(null, title, body, req.body.image);
  await save(); res.json({ ok: true, devices });
}));

// ====== EXTRA USER FEATURES ======
app.post('/api/profile', wrap(async (req, res) => {
  const u = user(req);
  if (req.body.ign !== undefined) u.ign = String(req.body.ign).slice(0, 30);
  if (req.body.avatar !== undefined) u.avatar = String(req.body.avatar).slice(0, 4);
  await save(); res.json(pub(u));
}));
app.post('/api/password', wrap(async (req, res) => {
  const u = user(req);
  if (!bcrypt.compareSync(String(req.body.old || ''), u.hash)) fail('Old password wrong');
  if (String(req.body.new || '').length < 6) fail('New password min 6 chars');
  u.hash = bcrypt.hashSync(String(req.body.new), 10); u.pv = (u.pv || 0) + 1; await save();
  res.json({ ok: true, token: jwt.sign({ id: u.id, pv: u.pv }, JWT_SECRET, { expiresIn: '60d' }) });
}));
app.post('/api/account/delete', wrap(async (req, res) => {
  const u = user(req), id = u.id;
  if (String(req.body.confirm || '').trim().toLowerCase() !== u.username) fail('Type your username to confirm');
  const live = new Set(db.matches.filter(m => ['upcoming', 'ongoing'].includes(m.status)).map(m => m.id));
  if (u.win > 0 || u.dep > 0 || db.payouts.some(p => p.uid === id && p.status !== 'PAID') || db.withdrawals.some(w => w.uid === id && w.status === 'pending') || db.joins.some(j => j.uid === id && j.noDebit && j.utr && live.has(j.matchId))) fail('You have money or a paid entry pending. Contact support first.');
  db.joins = db.joins.filter(j => !(j.uid === id && live.has(j.matchId)));
  db.joins.forEach(j => { if (j.uid === id) Object.assign(j, { contact: '', gid: '', ign: 'deleted' }); });
  db.matches.forEach(m => {
    if (m.waitlist) m.waitlist = m.waitlist.filter(w => w.uid !== id);
    if (m.disputes) m.disputes = m.disputes.filter(d => d.uid !== id);
    (m.result || []).forEach(r => { if (r.uid === id) r.username = r.ign = 'deleted'; });
    if (m.expired) delete m.expired[id];
  });
  db.tickets = db.tickets.filter(t => t.uid !== id);
  db.payouts.forEach(p => { if (p.uid === id) p.winner = 'deleted'; });
  db.withdrawals.forEach(w => { if (w.uid === id) Object.assign(w, { username: 'deleted', upi: '' }); });
  db.notices = db.notices.filter(n => !(n.to && n.to.length === 1 && n.to[0] === id));
  delete db.users[id];
  await save(); res.json({ ok: true });
}));
app.post('/api/daily', wrap(async (req, res) => {
  const u = user(req); const r = num(db.settings.dailyReward); const today = istDay();
  if (r <= 0) fail('Daily reward is turned off');
  if (u.lastDaily === today) fail('Today’s reward is already claimed. Come back tomorrow');
  u.lastDaily = today; u.bonus += r; tx(u, 'credit', 'bonus', r, 'Daily reward'); await save();
  res.json({ ok: true, reward: r, user: pub(u) });
}));
app.post('/api/promo', wrap(async (req, res) => {
  const u = user(req); const code = String(req.body.code || '').trim().toUpperCase();
  const p = db.promos.find(x => x.code === code && x.active !== false);
  if (!p) fail('Invalid code');
  if (p.expires && Date.now() > p.expires) fail('Code expired');
  if (p.used.includes(u.id)) fail('Already used');
  if (p.maxUses && p.used.length >= p.maxUses) fail('Code limit reached');
  p.used.push(u.id); u.bonus += num(p.bonus); tx(u, 'credit', 'bonus', num(p.bonus), 'Promo ' + code); await save();
  res.json({ ok: true, bonus: p.bonus, user: pub(u) });
}));
app.get('/api/stats', wrap(async (req, res) => {
  const u = user(req); const wins = db.txns.filter(t => t.uid === u.id && t.type === 'prize').length;
  res.json({ ...pub(u), wins, winRate: u.matches ? Math.round(wins / u.matches * 100) : 0, ign: u.ign || '', avatar: u.avatar || 'a1', dailyDone: u.lastDaily === istDay(), referrals: Object.values(db.users).filter(x => x.referredBy === u.id).length });
}));
// ====== TRUST (public, real data only) ======
const maskN = n => String(n || 'Player'); // full username shown (same as the leaderboard)
app.get('/api/trust', wrap(async (req, res) => {
  const pr = db.txns.filter(t => t.type === 'prize');
  res.json({ players: Object.keys(db.users).length, matches: db.matches.filter(m => m.status === 'resulted' && !m.isBot).length, paid: Math.round(pr.reduce((a, t) => a + t.amt, 0)),
    upcoming: db.matches.filter(m => m.status === 'upcoming').length, withdrawn: Math.round(db.withdrawals.filter(w => w.status === 'approved').reduce((a, w) => a + (+(w.payout ?? w.amount) || 0), 0)),
    recent: pr.slice().sort((a, b) => b.at - a.at).slice(0, 10).map(t => ({ name: maskN(db.users[t.uid] && db.users[t.uid].username), amt: t.amt, title: String(t.note || '').replace(/^Winning: /, ''), at: t.at })),
    withdrawals: db.withdrawals.filter(w => w.status === 'approved').sort((a, b) => b.at - a.at).slice(0, 10).map(w => ({ name: maskN(w.username || (db.users[w.uid] && db.users[w.uid].username)), amt: w.payout ?? w.amount, at: w.at })) });
}));
app.get('/api/results', wrap(async (req, res) => {
  const winners = rows => { const all = rows.slice().sort((x, y) => (x.rank || 99) - (y.rank || 99)), w = all.filter(r => num(r.prize) > 0); return (w.length ? w : all.slice(0, 3)).slice(0, 20); };
  res.json(db.matches.filter(m => m.status === 'resulted' && Array.isArray(m.result) && m.result.length && db.joins.some(j => j.matchId === m.id)).sort((a, b) => b.time - a.time).slice(0, 30)
    .map(m => ({ id: m.id, bot: !!m.isBot, title: m.title, type: m.type, map: m.map, time: m.time, prize: m.prize, rows: winners(m.result).map(r => ({ rank: r.rank, name: r.ign || maskN(r.username), kills: r.kills, prize: r.prize, bot: !!r.bot })) })));
}));
app.get('/api/top-players', wrap(async (req, res) => {
  user(req); res.json([...Object.values(db.users).map(u => ({ name: u.username, earning: u.earning, kills: u.kills, matches: u.matches, avatar: u.avatar || 'a1' })), ...db.bots.filter(b => b.earning > 0).map(b => ({ name: b.username, earning: b.earning, kills: b.kills, matches: b.matches, avatar: 'a1', bot: true }))].sort((a, b) => b.earning - a.earning).slice(0, 20));
}));
// ====== LIVE CHAT (WhatsApp-style support): one thread per user, stored in db.tickets (chat:true) ======
const chatOf = (u, create) => {
  let t = db.tickets.find(x => x.uid === u.id && x.chat);
  if (!t && create) { t = { id: uid(), uid: u.id, username: u.username, subject: '💬 Live Chat', msgs: [], status: 'open', at: Date.now(), chat: true, userSeenAt: 0, adminSeenAt: 0 }; db.tickets.push(t); }
  return t;
};
app.get('/api/chat', wrap(async (req, res) => {
  const u = user(req); const t = chatOf(u);
  if (t && t.msgs.length) { const last = t.msgs[t.msgs.length - 1].at; if ((t.userSeenAt || 0) < last) { t.userSeenAt = last; await save(); } }
  res.json(t ? { id: t.id, msgs: t.msgs, adminSeenAt: t.adminSeenAt || 0, status: t.status } : { id: null, msgs: [], adminSeenAt: 0, status: 'open' });
}));
app.get('/api/chat/unread', wrap(async (req, res) => { const u = user(req); const t = chatOf(u); res.json({ n: t ? t.msgs.filter(m => m.from === 'admin' && m.at > (t.userSeenAt || 0)).length : 0 }); }));
app.post('/api/chat', wrap(async (req, res) => {
  const u = user(req); if (db.settings.chatEnabled === false) fail('Live chat is turned off right now', 403); const text = String(req.body.text || '').trim().slice(0, 500); if (!text) fail('Enter a message');
  const t = chatOf(u, true), now = Date.now();
  if (t.msgs.filter(m => m.from === 'user' && now - m.at < 30e3).length >= 6) fail('Please slow down, you are sending messages too fast');
  t.msgs.push({ from: 'user', text, at: now }); t.status = 'open'; t.at = now; t.userSeenAt = now;
  const lastAdmin = [...t.msgs].reverse().find(m => m.from === 'admin');
  if (!lastAdmin || now - lastAdmin.at > 6 * 36e5) t.msgs.push({ from: 'admin', auto: true, text: (db.settings && db.settings.chatAutoReply) || 'Hello! 🙏 We received your message and our support team will reply soon. Please share your username and the match or deposit ID so we can help faster.', at: now + 1 });
  t.msgs = t.msgs.slice(-300);
  await save();
  if (!t.tgAt || now - t.tgAt > 5 * 60e3) { t.tgAt = now; tg(`💬 Live chat from ${u.username}\n${text.slice(0, 300)}`); } // at most one alert per chat every 5 minutes
  res.json({ ok: true });
}));

// ====== EXTRA ADMIN ======
app.get('/api/admin/audit', wrap(async (req, res) => {
  admin(req);
  const rows = await redis.lrange('audit', -500, -1);
  res.json(rows.map(r => typeof r === 'string' ? JSON.parse(r) : r).reverse());
}));
app.post('/api/admin/user/:id/role', wrap(async (req, res) => {
  admin(req);
  const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  if (!['player', 'moderator'].includes(req.body.role)) fail('Invalid role');
  u.role = req.body.role; await save(); res.json({ ok: true });
}));
const log = m => { db.logs.unshift({ m, at: Date.now() }); db.logs = db.logs.slice(0, 300); };
app.get('/api/admin/chart', wrap(async (req, res) => {
  admin(req); const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 864e5); const k = d.toDateString();
    days.push({ day: d.toLocaleDateString('en-IN', { weekday: 'short' }),
      dep: db.deposits.filter(x => x.status === 'approved' && new Date(x.at).toDateString() === k).reduce((a, x) => a + x.amount, 0),
      wd: db.withdrawals.filter(x => x.status === 'approved' && new Date(x.at).toDateString() === k).reduce((a, x) => a + x.amount, 0),
      users: Object.values(db.users).filter(x => new Date(x.createdAt).toDateString() === k).length });
  }
  res.json({ days, logs: db.logs.slice(0, 15) });
}));
app.get('/api/admin/user/:id/detail', wrap(async (req, res) => {
  admin(req); const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  res.json({ ...pub(u), banned: !!u.banned, referredBy: db.users[u.referredBy]?.username || null, referrals: Object.values(db.users).filter(x => x.referredBy === u.id).map(x => x.username), push: (u.push || []).length, txns: db.txns.filter(t => t.uid === u.id).slice(0, 300), deposits: db.deposits.filter(d => d.uid === u.id), withdrawals: db.withdrawals.filter(w => w.uid === u.id) });
}));
app.post('/api/admin/user/:id/password', wrap(async (req, res) => {
  admin(req); const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  if (String(req.body.password || '').length < 6) fail('Min 6 chars');
  u.hash = bcrypt.hashSync(String(req.body.password), 10); u.pv = (u.pv || 0) + 1; log('Password reset: ' + u.username); await save(); res.json({ ok: true });
}));
app.post('/api/admin/deposit/:id/recheck', wrap(async (req, res) => {
  admin(req); const d = db.deposits.find(x => x.id === req.params.id); if (!d) fail('No deposit', 404);
  await settleDeposit(d); res.json({ status: d.status });
}));
app.post('/api/admin/deposit/:id/approve', wrap(async (req, res) => {
  admin(req); const d = db.deposits.find(x => x.id === req.params.id); if (!d || d.status === 'approved') fail('Cannot approve');
  const u = db.users[d.uid]; u.dep += d.amount; tx(u, 'credit', 'dep', d.amount, 'Manual deposit ' + d.id);
  const b = bonusFor(d.amount); if (b > 0) { u.bonus += b; tx(u, 'credit', 'bonus', b, 'Deposit bonus'); }
  d.status = 'approved'; notify([u.id], 'Deposit successful ✅', `₹${d.amount} added to your wallet`); log('Manual approve deposit ' + d.id); await save(); res.json({ ok: true });
}));
app.get('/api/admin/promos', wrap(async (req, res) => { admin(req); res.json(db.promos); }));
app.post('/api/admin/promo', wrap(async (req, res) => {
  admin(req); const code = String(req.body.code || '').trim().toUpperCase(); if (!code) fail('Code required');
  if (db.promos.some(p => p.code === code)) fail('Code exists');
  db.promos.push({ code, bonus: num(req.body.bonus), maxUses: Math.floor(num(req.body.maxUses)), expires: req.body.expires ? new Date(req.body.expires).getTime() : 0, used: [], active: true });
  log('Promo created ' + code); await save(); res.json({ ok: true });
}));
app.delete('/api/admin/promo/:code', wrap(async (req, res) => { admin(req); db.promos = db.promos.filter(p => p.code !== req.params.code); await save(); res.json({ ok: true }); }));
app.get('/api/admin/chats', wrap(async (req, res) => {
  admin(req);
  res.json(db.tickets.filter(t => t.chat && t.msgs.length).map(t => {
    const last = t.msgs[t.msgs.length - 1];
    return { id: t.id, uid: t.uid, username: t.username, status: t.status, at: last.at, last: { from: last.from, text: last.text.slice(0, 80) }, unread: t.msgs.filter(m => m.from === 'user' && m.at > (t.adminSeenAt || 0)).length };
  }).sort((a, b) => b.at - a.at));
}));
app.get('/api/admin/chat/:id', wrap(async (req, res) => {
  admin(req); const t = db.tickets.find(x => x.id === req.params.id && x.chat); if (!t) fail('No chat', 404);
  const lastUser = [...t.msgs].reverse().find(m => m.from === 'user');
  if (lastUser && (t.adminSeenAt || 0) < lastUser.at) { t.adminSeenAt = lastUser.at; await save(); }
  const u = db.users[t.uid];
  res.json({ id: t.id, uid: t.uid, username: t.username, status: t.status, userSeenAt: t.userSeenAt || 0, msgs: t.msgs, user: u ? { phone: u.phone, email: u.email, dep: u.dep, win: u.win, bonus: u.bonus, matches: u.matches } : null });
}));
app.post('/api/admin/chat/:id', wrap(async (req, res) => {
  admin(req); const t = db.tickets.find(x => x.id === req.params.id && x.chat); if (!t) fail('No chat', 404);
  const text = String(req.body.text || '').trim().slice(0, 500), now = Date.now();
  if (text) { t.msgs.push({ from: 'admin', text, at: now }); t.msgs = t.msgs.slice(-300); t.at = now; t.adminSeenAt = now; t.status = 'open'; notify([t.uid], 'Support replied 💬', text.slice(0, 120)); }
  if (req.body.status === 'open' || req.body.status === 'closed') t.status = req.body.status;
  await save(); res.json({ ok: true });
}));
app.delete('/api/admin/chat/:id', wrap(async (req, res) => {
  admin(req); const t = db.tickets.find(x => x.id === req.params.id && x.chat); if (!t) fail('No chat', 404);
  t.msgs = []; t.status = 'closed'; log('Chat cleared: ' + t.username); await save(); res.json({ ok: true });
}));
app.post('/api/admin/user/:id/notify', wrap(async (req, res) => {
  admin(req); const u = db.users[req.params.id]; if (!u) fail('No user', 404);
  const title = String(req.body.title || '').trim().slice(0, 80), body = String(req.body.body || '').trim().slice(0, 500);
  if (!title) fail('Title required');
  const devices = notify([u.id], title, body); log('Notification to ' + u.username + ': ' + title);
  await save(); res.json({ ok: true, devices });
}));
// Admin device push subscription (match full alerts)
app.post('/api/admin/telegram-test', wrap(async (req, res) => { admin(req); const r = await tgSend('✅ Telegram alerts are working.'); if (!r.ok) fail(r.error); res.json({ ok: true }); }));
app.post('/api/admin/push/subscribe', wrap(async (req, res) => {
  admin(req); const s = req.body && req.body.sub;
  if (!pushReady) fail('Push not available', 400);
  if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || s.endpoint.length > 600 || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') fail('Invalid subscription');
  const entry = { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh.slice(0, 200), auth: s.keys.auth.slice(0, 100) }, at: Date.now() };
  db.adminPush = (db.adminPush || []).filter(p => p.endpoint !== s.endpoint).concat(entry).slice(-5);
  await save();
  res.json({ ok: true });
}));
app.get('/api/admin/alerts', wrap(async (req, res) => { admin(req); res.json(db.adminAlerts || []); }));
app.get('/api/admin/notices', wrap(async (req, res) => { admin(req); res.json(db.notices); }));
app.delete('/api/admin/notice/:id', wrap(async (req, res) => { admin(req); db.notices = db.notices.filter(n => n.id !== req.params.id); await save(); res.json({ ok: true }); }));
app.delete('/api/admin/match/:id', wrap(async (req, res) => {
  admin(req); const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404);
  removeMatch(m); log('Match deleted: ' + m.title); await save(); res.json({ ok: true });
}));
app.post('/api/admin/broadcast-bonus', wrap(async (req, res) => {
  admin(req); const a = num(req.body.amount); if (a <= 0) fail('Amount?');
  Object.values(db.users).forEach(u => { u.bonus += a; tx(u, 'credit', 'bonus', a, req.body.note || 'Bonus from admin'); });
  log('Broadcast bonus ' + a); await save(); res.json({ ok: true });
}));

// ====== RESULT PROOF (private) + OCR/AI DRAFT. A draft is never published by the server ======
const PROOF_MAX = 650 * 1024, LOW_CONF = 0.8;
function checkProof(data) {
  const x = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(data);
  if (!x) fail('Only PNG, JPG or WEBP screenshots are allowed');
  const b = Buffer.from(x[2], 'base64');
  if (b.length > PROOF_MAX) fail('Image too large (max 650 KB)');
  const real = b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG' ? 'png' : b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF ? 'jpeg' : b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : '';
  if (real !== x[1]) fail('File content does not match the image type');
}
// Optional hook: POST {image, teams} to OCR_WEBHOOK_URL, expects {rows:[{slot, rank, kills, confidence 0..1}]}
async function ocrDraft(image, teams) {
  if (!process.env.OCR_WEBHOOK_URL) return [];
  try {
    const r = await fetch(process.env.OCR_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (process.env.OCR_WEBHOOK_KEY || '') }, body: JSON.stringify({ image, teams }), signal: AbortSignal.timeout(20000) });
    const j = await r.json(); return r.ok && Array.isArray(j.rows) ? j.rows.slice(0, 12) : [];
  } catch (e) { console.warn('OCR failed:', e.message); return []; }
}
app.post('/api/admin/match/:id/proof', async (req, res) => {
  try {
    const data = String(req.body.data || '');
    const open = () => { const m = MM(req); if (m.status !== 'ongoing') fail('Set the match to ongoing first'); return m; };
    const teams = await lock(async () => { admin(req); checkProof(data); return joinsOf(open()).filter(j => !j.pos).map(j => ({ uid: j.uid, slot: j.slot, team: j.team })); });
    const found = await ocrDraft(data, teams.map(({ slot, team }) => ({ slot, team }))); // outside the lock, so players are not blocked
    await lock(async () => {
      const m = open(), seen = new Set(), rows = [];
      found.forEach(f => {
        const t = f && teams.find(x => x.slot === +f.slot); if (!t || seen.has(t.uid)) return; seen.add(t.uid);
        const rank = Math.floor(num(f.rank)), kills = Math.floor(num(f.kills)), conf = Math.min(1, Math.max(0, num(f.confidence)));
        rows.push({ uid: t.uid, rank: Math.max(0, rank), kills: Math.max(0, kills), confidence: conf, low: conf < LOW_CONF || rank < 1 || rank > 12 || kills < 0 });
      });
      await redis.set('proof:' + m.id, data);
      m.resultDraft = { status: 'DRAFT', at: Date.now(), rows, low: !rows.length || rows.length < teams.length || rows.some(r => r.low) };
      await save(); res.json({ ok: true, draft: m.resultDraft });
    });
  } catch (e) { console.error(e.message); res.status(e.status || 500).json({ error: e.message }); }
});
app.get('/api/admin/match/:id/proof', wrap(async (req, res) => { admin(req); const m = MM(req); res.json({ image: await redis.get('proof:' + m.id), draft: m.resultDraft || null }); }));

// ====== WINNER PAYOUT LOG (record only: does not move money or change wallets) ======
app.get('/api/admin/payouts', wrap(async (req, res) => { admin(req); res.json(db.payouts); }));
app.post('/api/admin/payout/:id', wrap(async (req, res) => {
  admin(req); const p = db.payouts.find(x => x.id === req.params.id); if (!p) fail('No payout', 404);
  const status = String(req.body.status), ref = String(req.body.utr || '').trim().slice(0, 40);
  if (!['PAID', 'FAILED'].includes(status)) fail('Status must be PAID or FAILED');
  if (p.status === 'PAID') fail('Already marked paid');
  if (status === 'PAID' && ref.length < 6) fail('Enter the UTR / reference');
  if (ref && db.payouts.some(x => x !== p && x.ref === ref)) fail('This UTR / reference is already used');
  Object.assign(p, { status, ref, updatedAt: Date.now() });
  if (status === 'PAID' && p.type !== 'refund' && !p.debited) { p.debited = true; debitPrize(p); }
  await save(); res.json({ ok: true });
}));

// ====== MATCH MANAGE: room / message / kick / move ======
const proofDup = (m, j, key, val) => !!val && (db.proofs || []).some(p => p[key] === val && !(p.matchId === m.id && p.uid === j.uid));
const releaseTeam = (m, id) => { db.joins = db.joins.filter(j => !(j.matchId === m.id && j.uid === id)); m.dq = [...(m.dq || []), id]; m.fullNotified = false; const u = db.users[id]; if (u) u.matches = Math.max(0, u.matches - 1); };
const open_ = req => { const m = db.matches.find(x => x.id === req.params.id); if (!m || !['upcoming', 'ongoing'].includes(m.status)) fail('Match is closed'); return m; };
app.post('/api/admin/match/:id/slot', wrap(async (req, res) => {
  admin(req); const m = open_(req), a = req.body.action;
  const slot = Math.floor(num(req.body.slot)), to = Math.floor(num(req.body.slot2)), ok = n => n >= 1 && n <= m.slots;
  if (!ok(slot)) fail('Invalid slot');
  const rows = db.joins.filter(j => j.matchId === m.id), here = rows.filter(j => j.slot === slot);
  if (a === 'lock') m.locked = [...new Set([...(m.locked || []), slot])];
  else if (a === 'unlock') m.locked = (m.locked || []).filter(x => x !== slot);
  else if (a === 'swap') { if (!ok(to)) fail('Invalid second slot'); const there = rows.filter(j => j.slot === to); here.forEach(j => { j.slot = to; }); there.forEach(j => { j.slot = slot; }); }
  else if (a === 'noshow') { if (!here.length) fail('Slot is empty'); notify([here[0].uid], 'Removed (no-show): ' + m.title, 'Your slot was released.'); releaseTeam(m, here[0].uid); }
  else if (a === 'promote') { if (here.length || (m.locked || []).includes(slot)) fail('Slot is not free'); const w = (m.waitlist || []).shift(); if (!w) fail('Waitlist is empty'); addTeam(m, w, slot, Date.now() >= m.time - CI_CLOSE); notify([w.uid], 'You got a slot: ' + m.title, 'Open the match page now.'); }
  else fail('Unknown action');
  await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/paid', wrap(async (req, res) => {
  admin(req); const m = open_(req), { uid: id, action } = req.body, rows = teamRows(m, String(id));
  if (!rows.length || rows[0].status !== 'PENDING_VERIFY') fail('No pending payment');
  if (action === 'extend') rows.forEach(j => { j.holdUntil = Math.max(Date.now(), j.holdUntil || 0) + HOLD_MS; });
  else if (action === 'reject') { notify([rows[0].uid], 'Payment rejected: ' + m.title, 'Contact support if you already paid.'); releaseTeam(m, rows[0].uid); }
  else if (action === 'proof') {
    const hash = String(req.body.hash || ''); if (!/^[a-f0-9]{64}$/.test(hash)) fail('Invalid image hash');
    rows.forEach(j => { j.imgHash = hash; });
    db.proofs = [{ hash, matchId: m.id, uid: rows[0].uid, at: Date.now() }, ...(db.proofs || [])].slice(0, 3000);
  } else if (action === 'approve') {
    if (!rows[0].utr) fail('No UTR submitted yet');
    if ((proofDup(m, rows[0], 'utr', rows[0].utr) || proofDup(m, rows[0], 'hash', rows[0].imgHash)) && req.body.force !== true) fail('Duplicate UTR or reused screenshot');
    rows.forEach(j => { j.status = 'CONFIRMED'; delete j.holdUntil; if (Date.now() >= m.time - CI_CLOSE) j.promoted = true; });
    notify([rows[0].uid], 'Payment approved: ' + m.title, 'Check in 15 to 5 minutes before the match.');
  } else fail('Unknown action');
  await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/reschedule', wrap(async (req, res) => {
  admin(req); const m = open_(req), t = new Date(req.body.time).getTime();
  if (!(t > Date.now())) fail('Choose a future time');
  if (m.regDeadline) m.regDeadline += t - m.time;
  m.time = t; m.status = 'upcoming'; m.released = false;
  db.joins.forEach(j => { if (j.matchId === m.id && j.status === 'CHECKED_IN') j.status = 'CONFIRMED'; });
  notify(db.joins.filter(j => j.matchId === m.id).map(j => j.uid), 'Rescheduled: ' + m.title, 'New time: ' + fT(t));
  await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/dq', wrap(async (req, res) => {
  admin(req); const m = MM(req), id = String(req.body.uid), rows = teamRows(m, id); if (!rows.length) fail('Team not found');
  const dq = !(m.dqTeams || []).includes(id);
  m.dqTeams = dq ? [...(m.dqTeams || []), id] : m.dqTeams.filter(x => x !== id);
  rows.forEach(j => { if (dq) { j.prev = j.status; j.status = 'DISQUALIFIED'; } else j.status = j.prev; });
  await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/score', wrap(async (req, res) => {
  admin(req); const m = MM(req); if (m.status !== 'resulted') fail('Publish the result first');
  (Array.isArray(req.body.rows) ? req.body.rows : []).forEach(x => {
    const r = m.result.find(y => y.uid === x.uid); if (!r) return;
    const kills = Math.max(0, Math.floor(num(x.kills))), rank = Math.max(0, Math.floor(num(x.rank))), u = db.users[r.uid];
    if (u) u.kills += kills - r.kills;
    r.kills = kills; r.rank = rank;
  });
  log('Scores edited: ' + m.title); await save(); res.json({ ok: true });
}));
app.post('/api/admin/tiebreak', wrap(async (req, res) => {
  admin(req); const team = String(req.body.team || '').trim().toLowerCase(); if (!team) fail('Team name required');
  db.tieOrder = db.tieOrder || {}; const n = Math.floor(num(req.body.order));
  if (n > 0) db.tieOrder[team] = n; else delete db.tieOrder[team];
  await save(); res.json({ ok: true });
}));
const joinsOf = m => db.joins.filter(j => j.matchId === m.id);
const MM = req => { const m = db.matches.find(x => x.id === req.params.id); if (!m) fail('No match', 404); return m; };
app.post('/api/admin/match/:id/room', wrap(async (req, res) => {
  admin(req); const m = MM(req);
  m.roomId = String(req.body.roomId || ''); m.roomPass = String(req.body.roomPass || '');
  if (req.body.roomShowMins !== undefined) m.roomShowMins = Math.max(0, Math.floor(num(req.body.roomShowMins)));
  // same rule as matchView: only teams allowed to see the room
  if (req.body.notify) notify([...new Set(joinsOf(m).filter(j => !j.status || j.status === 'CHECKED_IN' || (j.promoted && j.status === 'CONFIRMED')).map(j => j.uid))], 'Room details: ' + m.title, 'Room ID: ' + m.roomId + '\nPassword: ' + m.roomPass);
  log('Room updated: ' + m.title); await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/message', wrap(async (req, res) => {
  admin(req); const m = MM(req); const body = String(req.body.body || '').trim(); if (!body) fail('Enter a message');
  const to = req.body.uid ? [String(req.body.uid)] : joinsOf(m).map(j => j.uid);
  notify(to, String(req.body.title || m.title), body); await save(); res.json({ ok: true, sent: to.length });
}));
app.post('/api/admin/match/:id/kick', wrap(async (req, res) => {
  admin(req); const m = MM(req); const b = req.body; // multi-seat user: pick that exact seat by slot and pos
  const j = joinsOf(m).find(x => x.uid === b.uid && (b.slot === undefined || (x.slot === +b.slot && x.pos === +b.pos))); if (!j) fail('Player not found');
  const u = db.users[j.uid];
  if (u) { const back = j.noDebit ? 0 : num(m.fee); u.dep += back; if (joinsOf(m).filter(x => x.uid === j.uid).length <= 1) u.matches = Math.max(0, u.matches - 1); if (back) tx(u, 'credit', 'dep', back, 'Refund (removed): ' + m.title); notify([u.id], 'Removed from match', 'You were removed from ' + m.title + (back ? '. Your fee has been refunded.' : '. Contact support about your payment.')); }
  refundDue(m, j, 1);
  db.joins = db.joins.filter(x => x !== j); m.fullNotified = false; log('Kick ' + (u && u.username) + ' from ' + m.title); await save(); res.json({ ok: true });
}));
app.post('/api/admin/match/:id/move', wrap(async (req, res) => {
  admin(req); const m = MM(req); const b = req.body; // fromSlot/fromPos: which seat of a multi-seat user to move
  const j = joinsOf(m).find(x => x.uid === b.uid && (b.fromSlot === undefined || (x.slot === +b.fromSlot && x.pos === +b.fromPos))); if (!j) fail('Player not found');
  const sz = sizeOf(m), slot = Math.floor(num(req.body.slot)), pos = Math.floor(num(req.body.pos));
  if (slot < 1 || slot > m.slots || pos < 0 || pos >= sz) fail('Invalid slot');
  if (joinsOf(m).some(x => x !== j && x.slot === slot && x.pos === pos)) fail('Slot already booked');
  j.slot = slot; j.pos = pos; await save(); res.json({ ok: true });
}));

// ====== IMAGE UPLOAD (Redis me store, /img/:id se serve) ======
app.post('/api/admin/upload', wrap(async (req, res) => {
  admin(req); const d = String(req.body.data || '');
  const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(d);
  if (!m) fail('Only PNG, JPG, WEBP or GIF images are allowed');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 650 * 1024) fail('Image too large (max 650 KB)');
  const h = buf.subarray(0, 12), ascii = (a, b) => h.toString('ascii', a, b);
  if (!((h[0] === 0x89 && ascii(1, 4) === 'PNG') || (h[0] === 0xFF && h[1] === 0xD8) || ascii(0, 3) === 'GIF' || (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP'))) fail('File content is not a valid image');
  if (CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET) {
    const ts = Math.floor(Date.now() / 1000), folder = 'arena';
    const signature = crypto.createHash('sha1').update(`folder=${folder}&timestamp=${ts}${CLOUDINARY_API_SECRET}`).digest('hex');
    const form = new FormData(); form.append('file', d); form.append('api_key', CLOUDINARY_API_KEY); form.append('timestamp', String(ts)); form.append('folder', folder); form.append('signature', signature);
    let j; try { const r = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`, { method: 'POST', body: form }); j = await r.json(); if (!r.ok || !j.secure_url) throw new Error((j.error && j.error.message) || 'upload rejected'); }
    catch (e) { fail('Image storage failed: ' + e.message, 502); }
    log('Image uploaded (cloudinary)'); await save();
    return res.json({ url: j.secure_url, storage: 'cloudinary', bytes: buf.length });
  }
  if (ALLOW_REDIS_IMAGES !== '1') fail('Image storage is not configured. Set CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET in Render (see README).', 503);
  const id = uid() + uid(); await redis.set('img:' + id, d); res.json({ url: '/img/' + id, storage: 'redis-legacy', bytes: buf.length });
}));
app.get('/img/:id', async (req, res) => {
  try {
    const d = await redis.get('img:' + req.params.id.replace(/[^a-z0-9]/gi, ''));
    if (!d || typeof d !== 'string') return res.status(404).end();
    res.set({ 'Content-Type': d.slice(5, d.indexOf(';')), 'Cache-Control': 'public,max-age=31536000,immutable', 'Content-Security-Policy': "default-src 'none'; sandbox" });
    res.send(Buffer.from(d.slice(d.indexOf(',') + 1), 'base64'));
  } catch { res.status(500).end(); }
});

app.use('/assets', express.static(path.join(__dirname, 'assets'), { maxAge: '1h' }));
const htmlPage = file => { // pre-compressed page with ETag (revalidated on every open, so updates are instant)
  const raw = fsRaw.readFileSync(path.join(__dirname, file));
  const gz = zlib.gzipSync(raw, { level: 9 });
  const etag = '"' + crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 20) + '"';
  return (req, res) => {
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etag, Vary: 'Accept-Encoding' });
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.set('Content-Encoding', 'gzip'); return res.end(gz); }
    res.end(raw);
  };
};
app.get('/admin', htmlPage('admin.html'));
// Home page: landing.html if it exists next to server.js (falls back to the app itself), the real app lives at /app
const HAS_LANDING = fsRaw.existsSync(path.join(__dirname, 'landing.html'));
app.get('/', htmlPage(HAS_LANDING ? 'landing.html' : 'index.html'));
app.get('/app', htmlPage('index.html'));
if (HAS_LANDING) app.get('/landing', htmlPage('landing.html'));
// Download button: APK_URL env (https link) -> redirect, else FF Scrims.apk next to server.js -> download, else open the web app
app.get('/download', (req, res) => {
  const u = process.env.APK_URL || '';
  if (/^https:\/\//.test(u)) return res.redirect(u);
  const f = path.join(__dirname, 'FF Scrims.apk');
  if (fsRaw.existsSync(f)) { res.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': 'attachment; filename="FF Scrims.apk"', 'Cache-Control': 'no-cache' }); return res.sendFile(f); }
  res.redirect('/app');
});
// Phone screenshot on the landing page: drop app-shot.jpg next to server.js to change it
app.get('/app-shot.jpg', (req, res) => { const f = path.join(__dirname, 'app-shot.jpg'); if (!fsRaw.existsSync(f)) return res.status(404).end(); res.set('Cache-Control', 'public,max-age=300'); res.sendFile(f); });
app.get('/favicon.ico', (q, r) => r.status(204).end());
app.get('/health', (q, r) => r.send('ok'));

if (require.main === module) load().then(initPush).then(() => { runAutoMatches(); setInterval(runAutoMatches, 30e3); setInterval(() => lock(sweepDeposits).catch(() => {}), 60e3); return app.listen(PORT, () => console.log('Running on', PORT)); }).catch(e => { console.error('Startup failed (Redis unreachable?):', e.message); process.exit(1); });
module.exports = { app, load, getDb: () => db, autoProcessMatches };
