'use strict';
/* =========================================================
   Bursa Nusantara — Server (tanpa dependensi, cukup Node.js 18+)
   - Menyajikan file game (index.html, dst.)
   - API penyimpanan progres pemain:
       GET    /api/ping
       GET    /api/save/:kode      -> { savedAt, state }
       PUT    /api/save/:kode      -> simpan  (POST juga diterima)
       DELETE /api/save/:kode
   - Database: SQLite (node:sqlite, Node 22.5+) -> file data/bursa.db
     Jika SQLite tidak tersedia, otomatis pakai file JSON di data/players/
   Jalankan:  node server.js     (lalu buka http://localhost:3000)
   ========================================================= */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { syncEmiten } = require(path.join(__dirname, 'emiten-sync.js'));

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';       // 0.0.0.0 = bisa dibuka dari HP di jaringan yang sama
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const MAX_BODY = 20 * 1024 * 1024;                // 20 MB
const ID_RE = /^[a-f0-9]{32}$/;

fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------------- STORAGE ---------------- */
function openStorage() {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(DATA_DIR, 'bursa.db'));
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, saved_at INTEGER NOT NULL, json TEXT NOT NULL)');
    const qGet = db.prepare('SELECT saved_at, json FROM players WHERE id = ?');
    const qPut = db.prepare('INSERT INTO players (id, saved_at, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET saved_at = excluded.saved_at, json = excluded.json');
    const qDel = db.prepare('DELETE FROM players WHERE id = ?');
    return {
      kind: 'sqlite',
      get: id => { const r = qGet.get(id); return r ? { savedAt: Number(r.saved_at), json: r.json } : null; },
      put: (id, savedAt, json) => { qPut.run(id, savedAt, json); },
      del: id => { qDel.run(id); },
    };
  } catch (err) {
    const dir = path.join(DATA_DIR, 'players');
    fs.mkdirSync(dir, { recursive: true });
    const file = id => path.join(dir, id + '.json');
    return {
      kind: 'json-file',
      get: id => {
        try {
          const raw = fs.readFileSync(file(id), 'utf8');
          const m = /^\{"savedAt":(\d+),/.exec(raw);
          return { savedAt: m ? Number(m[1]) : 0, json: raw };
        } catch { return null; }
      },
      put: (id, savedAt, json) => {
        const tmp = file(id) + '.tmp';
        fs.writeFileSync(tmp, json);
        fs.renameSync(tmp, file(id));        // tulis atomik, aman jika server mati mendadak
      },
      del: id => { try { fs.unlinkSync(file(id)); } catch { /* abaikan */ } },
    };
  }
}
const store = openStorage();

/* ---------------- HELPER ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
};
const PUBLIC_FILES = new Set(['/index.html', '/style.css', '/script.js', '/manifest.webmanifest', '/sw.js', '/icon.svg']);

function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
const sendJson = (res, code, obj) => send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ---------------- DATA EMITEN RIIL ---------------- */
const EMITEN_FILE = path.join(DATA_DIR, 'emiten-data.json');
let syncing = false, lastSyncTry = 0, lastSyncMsg = 'belum pernah';
async function runEmitenSync(force) {
  if (syncing || (!force && Date.now() - lastSyncTry < 10 * 60 * 1000)) return lastSyncMsg;
  syncing = true; lastSyncTry = Date.now();
  try {
    const p = await syncEmiten({ dataDir: DATA_DIR });
    lastSyncMsg = `ok: ${p.count} emiten (${p.asOf})`;
  } catch (err) {
    lastSyncMsg = 'gagal: ' + err.message;
    console.log('  sinkron data emiten gagal:', err.message, '— game memakai data yang ada / bawaan');
  } finally { syncing = false; }
  return lastSyncMsg;
}
function emitenAge() { try { return Date.now() - fs.statSync(EMITEN_FILE).mtimeMs; } catch { return Infinity; } }

/* ---------------- API ---------------- */
async function handleApi(req, res, url) {
  if (url.pathname === '/api/ping') return sendJson(res, 200, { ok: true, now: Date.now(), storage: store.kind });

  if (url.pathname === '/api/emiten') {
    let buf;
    try { buf = fs.readFileSync(EMITEN_FILE); } catch { return sendJson(res, 404, { error: 'data emiten belum ada', sync: lastSyncMsg }); }
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return send(res, 200, zlib.gzipSync(buf), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
    return send(res, 200, buf, { 'Content-Type': 'application/json; charset=utf-8' });
  }
  if (url.pathname === '/api/emiten/refresh' && req.method === 'POST') {
    const msg = await runEmitenSync(true);
    return sendJson(res, 200, { status: msg });
  }
  if (url.pathname === '/api/emiten/status') return sendJson(res, 200, { status: lastSyncMsg, ageHours: Math.round(emitenAge() / 36e5) });
  if (url.pathname === '/api/logos') {
    const files = {};
    try { for (const f of fs.readdirSync(path.join(ROOT, 'logos'))) { const m = /^([A-Za-z0-9_-]+)\.(svg|png|jpg|jpeg|webp)$/.exec(f); if (m && (!files[m[1]] || m[2] === 'svg')) files[m[1]] = m[2]; } } catch { /* folder belum ada */ }
    return sendJson(res, 200, { files });
  }

  const m = /^\/api\/save\/([^/]+)$/.exec(url.pathname);
  if (!m || !ID_RE.test(m[1])) return sendJson(res, 400, { error: 'kode pemain tidak valid' });
  const id = m[1];

  if (req.method === 'GET') {
    const row = store.get(id);
    if (!row) return sendJson(res, 404, { error: 'belum ada data' });
    const wantGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (wantGzip) return send(res, 200, zlib.gzipSync(row.json), { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip' });
    return send(res, 200, row.json, { 'Content-Type': 'application/json; charset=utf-8' });
  }

  if (req.method === 'PUT' || req.method === 'POST') {
    let buf = await readBody(req);
    if ((req.headers['content-encoding'] || '').includes('gzip')) {
      try { buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_BODY * 2 }); } catch { return sendJson(res, 400, { error: 'gzip rusak' }); }
    }
    let obj;
    try { obj = JSON.parse(buf.toString('utf8')); } catch { return sendJson(res, 400, { error: 'JSON tidak valid' }); }
    if (!obj || typeof obj.savedAt !== 'number' || !obj.state || typeof obj.state !== 'object' || obj.state.v !== 6) {
      return sendJson(res, 400, { error: 'format data tidak dikenali' });
    }
    const cur = store.get(id);
    if (cur && cur.savedAt > obj.savedAt && !obj.force) {
      return sendJson(res, 409, { error: 'data di server lebih baru', savedAt: cur.savedAt });
    }
    // simpan dengan savedAt di posisi paling depan (agar mudah dibaca tanpa parse penuh)
    const json = JSON.stringify({ savedAt: obj.savedAt, state: obj.state });
    store.put(id, obj.savedAt, json);
    return sendJson(res, 200, { ok: true, savedAt: obj.savedAt });
  }

  if (req.method === 'DELETE') { store.del(id); return sendJson(res, 200, { ok: true }); }
  return sendJson(res, 405, { error: 'metode tidak didukung' });
}

/* ---------------- STATIC ---------------- */
function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const isLogo = /^\/logos\/[A-Za-z0-9_-]+\.(svg|png|jpg|jpeg|webp)$/.test(p);
  if (!PUBLIC_FILES.has(p) && !isLogo) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
    send(res, 200, buf, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': isLogo ? 'public, max-age=86400' : 'no-cache' });
  });
}

http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOW_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Content-Encoding');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, url);
  } catch (err) {
    sendJson(res, err.status || 500, { error: err.message || 'server error' });
  }
}).listen(PORT, HOST, () => {
  console.log(`\n  Bursa Nusantara berjalan  (database: ${store.kind})`);
  console.log(`  Komputer ini : http://localhost:${PORT}`);
  try {
    const nets = require('os').networkInterfaces();
    for (const list of Object.values(nets)) for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) console.log(`  HP / tablet  : http://${n.address}:${PORT}   (satu Wi-Fi)`);
    }
  } catch { /* abaikan */ }
  console.log('');
  // Data emiten riil: ambil saat start bila belum ada / sudah > 12 jam, lalu cek tiap 6 jam
  const maybeSync = () => { if (emitenAge() > 12 * 36e5) runEmitenSync(false); };
  maybeSync();
  setInterval(maybeSync, 6 * 36e5).unref();
});
