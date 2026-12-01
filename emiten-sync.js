'use strict';
/* =========================================================
   Sinkron data emiten RIIL (semua emiten BEI) -> data/emiten-data.json
   Sumber : TradingView Scanner (satu permintaan berisi seluruh saham BEI:
            harga, perubahan, kapitalisasi, saham beredar, kinerja 1B/YTD/1T/5T, volatilitas).
   CATATAN: endpoint ini tidak resmi, dan kode ini belum diuji langsung ke jaringan
   (lingkungan pengembangan tanpa internet). Bila gagal, game tetap memakai data bawaan.
   ========================================================= */
const fs = require('fs');
const path = require('path');

const URL_SCAN = 'https://scanner.tradingview.com/indonesia/scan';
const COLUMN_SETS = [
  ['name', 'description', 'close', 'change_abs', 'market_cap_basic', 'total_shares_outstanding', 'sector', 'industry',
    'Perf.1M', 'Perf.YTD', 'Perf.Y', 'Perf.5Y', 'Volatility.D'],
  ['name', 'description', 'close', 'change_abs', 'market_cap_basic', 'total_shares_outstanding', 'sector', 'industry'],
  ['name', 'description', 'close', 'change_abs', 'market_cap_basic', 'sector'],
];

// Sektor TradingView -> kunci sektor game
function mapSector(sector, industry) {
  const s = String(sector || ''), i = String(industry || '');
  if (/real estate/i.test(i)) return 'properti';
  if (/^Finance/i.test(s)) return 'bank';
  if (/Energy Minerals/i.test(s)) return 'energi';
  if (/Non-Energy Minerals|Process Industries/i.test(s)) return 'tambang';
  if (/Technology/i.test(s)) return 'teknologi';
  if (/Consumer|Retail|Distribution|Health/i.test(s)) return 'konsumer';
  if (/Communications|Utilities|Transportation/i.test(s)) return 'infra';
  return 'properti';   // industri, manufaktur, jasa komersial, lainnya
}

const finite = v => typeof v === 'number' && Number.isFinite(v);
const back = (price, perfPct) => (finite(perfPct) && perfPct > -95 ? Math.round(price / (1 + perfPct / 100)) : null);

// Ubah baris hasil scan menjadi daftar emiten untuk game
function transform(rows, columns) {
  const ix = Object.fromEntries(columns.map((c, k) => [c, k]));
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const d = r.d || [];
    const code = String(d[ix.name] || (r.s || '').split(':')[1] || '').toUpperCase();
    if (!/^[A-Z]{4}$/.test(code) || seen.has(code)) continue;          // hanya kode saham 4 huruf
    const close = d[ix.close];
    if (!finite(close) || close <= 0) continue;
    const price = Math.round(close);
    const chgAbs = finite(d[ix.change_abs]) ? d[ix.change_abs] : 0;
    const prev = Math.max(1, Math.round(close - chgAbs));
    let shares = d[ix.total_shares_outstanding];
    if (!finite(shares) || shares <= 0) shares = finite(d[ix.market_cap_basic]) ? d[ix.market_cap_basic] / close : 0;
    if (!finite(shares) || shares <= 0) continue;
    const vd = ix['Volatility.D'] != null ? d[ix['Volatility.D']] : null;
    const rec = {
      code,
      name: String(d[ix.description] || code).replace(/^PT\.?\s+/i, '').trim(),
      sector: mapSector(d[ix.sector], ix.industry != null ? d[ix.industry] : ''),
      price, prev,
      shares: Math.round(shares),
      vol: finite(vd) ? Math.min(0.06, Math.max(0.008, (vd / 100) * 0.7)) : null,
      p1m: ix['Perf.1M'] != null ? back(price, d[ix['Perf.1M']]) : null,
      pytd: ix['Perf.YTD'] != null ? back(price, d[ix['Perf.YTD']]) : null,
      p1y: ix['Perf.Y'] != null ? back(price, d[ix['Perf.Y']]) : null,
      p5y: ix['Perf.5Y'] != null ? back(price, d[ix['Perf.5Y']]) : null,
    };
    for (const k of Object.keys(rec)) if (rec[k] === null) delete rec[k];
    seen.add(code);
    out.push(rec);
  }
  return out;
}

async function scan(columns, fetchImpl) {
  const body = {
    filter: [{ left: 'type', operation: 'in_range', right: ['stock'] }],
    options: { lang: 'en' },
    markets: ['indonesia'],
    symbols: { query: { types: [] }, tickers: [] },
    columns,
    sort: { sortBy: 'market_cap_basic', sortOrder: 'desc' },
    range: [0, 1500],
  };
  const r = await fetchImpl(URL_SCAN, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://www.tradingview.com',
      Referer: 'https://www.tradingview.com/',
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (!j || !Array.isArray(j.data)) throw new Error('format respons tidak dikenali');
  return j.data;
}

async function syncEmiten({ dataDir, log = console.log, fetchImpl = globalThis.fetch, urlOverride } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('Butuh Node.js 18+ (fetch)');
  if (urlOverride) module.exports._url = urlOverride;
  let rows = null, cols = null, lastErr = null;
  for (const c of COLUMN_SETS) {
    try { rows = await scan(c, fetchImpl); cols = c; break; } catch (err) { lastErr = err; log('  percobaan kolom gagal:', err.message); }
  }
  if (!rows) throw lastErr || new Error('gagal mengambil data');
  const emiten = transform(rows, cols);
  if (emiten.length < 300) throw new Error(`data tidak lengkap (hanya ${emiten.length} emiten) — tidak disimpan`);
  const now = new Date();
  const payload = {
    asOf: now.toISOString().slice(0, 10), fetchedAt: now.toISOString(),
    source: 'TradingView Scanner', count: emiten.length, emiten,
  };
  const file = path.join(dataDir, 'emiten-data.json');
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload));
  fs.renameSync(tmp, file);
  log(`  data emiten diperbarui: ${emiten.length} emiten (${payload.asOf})`);
  return payload;
}

module.exports = { syncEmiten, transform, mapSector, URL_SCAN };