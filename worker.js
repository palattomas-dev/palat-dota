// Cloudflare Worker for palat-dota: serves the static app and a small read-only proxy to OddsPapi
// (fair price reference for the Tipsport report). Everything that is not /odds/... is a static file.
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/odds/')) return handleOdds(request, url, env, ctx);
    return env.ASSETS.fetch(request);
  }
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

// ── OddsPapi ──────────────────────────────────────────────────────────────────────────────────────
// The API key lives only in a Worker secret (ODDSPAPI_KEY; Cloudflare dashboard > Workers & Pages > palat-dota >
// Settings > Variables and Secrets). The monthly quota is shared with the Veto Predictor, so:
//  - every upstream answer is cached (fixture list 30 min, one fixture's odds 3 min, market list 30 days),
//  - /odds/ answers only the app itself (same-origin request with the X-Palat-Dota header),
//  - before any call that costs quota the free /account check runs and the Worker refuses
//    when fewer than OP_FLOOR calls would be left this month (they stay for the Veto Predictor).
// The browser only gets compact vig-free summaries, never the key.
const OP_BASE = 'https://api.oddspapi.io/v4';
const OP_SPORT_DOTA = 16;
const OP_SHARP = ['pinnacle', 'polymarket', 'kalshi'];
const OP_FLOOR = 10;
// Dota market ids. Series winner 161/162 = participant1/participant2 [verified: oddspapi.py, odds_cache.json].
// Other Dota markets are returned generically (every two-way market by id) until their ids are verified via /odds/markets.
const OP_MARKETS = { winner: [161, 161, 162] };

async function opCached(path) {
  const hit = await caches.default.match(new Request('https://oddspapi.cache/' + path));
  return hit ? await hit.json() : null;
}

async function opFetch(key, path, ctx, ttl) {
  const cacheKey = new Request('https://oddspapi.cache/' + path);
  const hit = await caches.default.match(cacheKey);
  if (hit) return { ok: true, data: await hit.json(), cached: true };
  // quota guard (the account endpoint itself is free)
  const acc = await opAccount(key);
  if (acc.ok && acc.limit != null && acc.used != null && acc.limit - acc.used <= OP_FLOOR) {
    return { ok: false, status: 429, error: 'quota floor', left: acc.limit - acc.used };
  }
  const sep = path.includes('?') ? '&' : '?';
  let up;
  try {
    up = await fetch(`${OP_BASE}/${path}${sep}apiKey=${encodeURIComponent(key)}`, { headers: { 'Accept': 'application/json', 'User-Agent': 'palat-dota personal analytics tool' } });
  } catch (e) {
    return { ok: false, status: 502, error: 'upstream unreachable' };
  }
  const text = await up.text();
  if (!up.ok) return { ok: false, status: up.status, error: 'upstream ' + up.status };
  const res = new Response(text, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` } });
  ctx.waitUntil(caches.default.put(cacheKey, res));
  return { ok: true, data: JSON.parse(text), cached: false };
}

async function opAccount(key) {
  let up;
  try { up = await fetch(`${OP_BASE}/account?apiKey=${encodeURIComponent(key)}`, { headers: { 'Accept': 'application/json' } }); }
  catch (e) { return { ok: false, status: 502, error: 'upstream unreachable' }; }
  if (!up.ok) return { ok: false, status: up.status, error: 'upstream ' + up.status };
  const d = await up.json();
  const sub = (d.subscriptions || []).find(x => x.is_active) || (d.subscriptions || [])[0] || {};
  // only the two counters leave the Worker (the upstream response also carries the key)
  return { ok: true, limit: sub.request_limit ?? null, used: sub.request_count ?? null };
}

function opPrice(book, mid, oid) {
  const m = book && book.markets && book.markets[String(mid)];
  const o = m && m.outcomes && m.outcomes[String(oid)];
  const pl = o && o.players && o.players['0'];
  if (!pl || pl.active === false) return null;
  const v = Number(pl.price);
  return v > 1 ? v : null;
}

function opAgg(rows) {
  const ps = rows.map(r => r.p1).sort((x, y) => x - y);
  const h = Math.floor(ps.length / 2);
  const median = ps.length % 2 ? ps[h] : (ps[h - 1] + ps[h]) / 2;
  const sharp = {};
  rows.filter(r => OP_SHARP.includes(r.name)).forEach(r => { sharp[r.name] = { p1: r.p1, odds1: r.a, odds2: r.c }; });
  return { n: rows.length, p1Median: median, sharp, best1: Math.max(...rows.map(r => r.a)), best2: Math.max(...rows.map(r => r.c)) };
}
function opRow(name, a, c) {
  if (!a || !c) return null;
  const over = 1 / a + 1 / c;
  if (over < 0.98 || over > 1.25) return null;
  return { name, a, c, p1: (1 / a) / over };
}

function opSummary(d) {
  const books = d.bookmakerOdds || {};
  const out = { fixtureId: d.fixtureId, startTime: d.startTime, statusId: d.statusId, p1: d.participant1Name || null, p2: d.participant2Name || null, markets: {}, other: {} };
  for (const [key, [mid, o1, o2]] of Object.entries(OP_MARKETS)) {
    const rows = [];
    for (const [name, b] of Object.entries(books)) {
      if (!b || b.suspended) continue;
      const r = opRow(name, opPrice(b, mid, o1), opPrice(b, mid, o2));
      if (r) rows.push(r);
    }
    if (rows.length) out.markets[key] = opAgg(rows);
  }
  // every other two-way market by id (outcome ids in ascending order), for labelling once the ids are verified
  const known = new Set(Object.values(OP_MARKETS).map(x => String(x[0])));
  const byMid = {};
  for (const [name, b] of Object.entries(books)) {
    if (!b || b.suspended || !b.markets) continue;
    for (const [mid, m] of Object.entries(b.markets)) {
      if (known.has(mid) || !m || !m.outcomes) continue;
      const oids = Object.keys(m.outcomes).sort((x, y) => Number(x) - Number(y));
      if (oids.length !== 2) continue;
      const r = opRow(name, opPrice(b, mid, oids[0]), opPrice(b, mid, oids[1]));
      if (!r) continue;
      (byMid[mid] = byMid[mid] || { o: oids, rows: [] }).rows.push(r);
    }
  }
  Object.entries(byMid).slice(0, 80).forEach(([mid, x]) => { out.other[mid] = { o: x.o, ...opAgg(x.rows) }; });
  return out;
}

async function handleOdds(request, url, env, ctx) {
  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);
  // only the app itself: a same-origin fetch with our header (blocks other sites and casual hits on the public URL)
  const site = request.headers.get('Sec-Fetch-Site');
  if (request.headers.get('X-Palat-Dota') !== '1' || (site && site !== 'same-origin')) return json({ error: 'forbidden' }, 403);
  const key = env.ODDSPAPI_KEY || env.OddsPapi || env.ODDSPAPI;
  if (!key) return json({ error: 'no key', hint: 'set the ODDSPAPI_KEY secret on the palat-dota Worker' }, 503);
  const p = url.pathname.slice(6);
  let m;
  if (p === 'account') {
    const a = await opAccount(key);
    if (!a.ok) return json({ error: a.error }, a.status);
    return json({ limit: a.limit, used: a.used, floor: OP_FLOOR });
  }
  if (p === 'fixtures') {
    const from = url.searchParams.get('from') || '', to = url.searchParams.get('to') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return json({ error: 'bad dates' }, 400);
    if ((Date.parse(to) - Date.parse(from)) / 864e5 > 9 || Date.parse(to) < Date.parse(from)) return json({ error: 'range over 9 days' }, 400);
    const r = await opFetch(key, `fixtures?sportId=${OP_SPORT_DOTA}&from=${from}&to=${to}`, ctx, 1800);
    if (!r.ok) return json({ error: r.error, left: r.left }, r.status);
    const list = (Array.isArray(r.data) ? r.data : []).map(f => ({ id: f.fixtureId, start: f.startTime, status: f.statusName,
      hasOdds: f.hasOdds, pinnacle: !!(f.externalProviders && f.externalProviders.pinnacleId), t1: f.participant1Name, t2: f.participant2Name, tour: f.tournamentName }));
    return json({ cached: r.cached, fixtures: list });
  }
  if ((m = p.match(/^fixture\/([A-Za-z0-9]{5,40})$/))) {
    const r = await opFetch(key, `odds?fixtureId=${m[1]}`, ctx, 180);
    if (!r.ok) return json({ error: r.error, left: r.left }, r.status);
    return json({ cached: r.cached, ...opSummary(r.data) });
  }
  if (p === 'markets') {
    // market names for Dota, fetched once and kept for 30 days (to verify the market ids)
    const r = await opFetch(key, `markets?sportId=${OP_SPORT_DOTA}`, ctx, 30 * 86400);
    if (!r.ok) return json({ error: r.error, left: r.left }, r.status);
    const arr = Array.isArray(r.data) ? r.data : Array.isArray(r.data && r.data.markets) ? r.data.markets : [];
    const list = arr.slice(0, 500).map(x => ({ id: x.marketId ?? x.id ?? null, name: x.marketName ?? x.name ?? null, type: x.marketType ?? x.type ?? null,
      period: x.period ?? null, handicap: x.handicap ?? null,
      outcomes: (Array.isArray(x.outcomes) ? x.outcomes : []).slice(0, 10).map(o => ({ id: o.outcomeId ?? o.id ?? null, name: o.outcomeName ?? o.name ?? null })) }));
    return json({ cached: r.cached, n: list.length, markets: list, keys: arr[0] ? Object.keys(arr[0]).slice(0, 30) : [] });
  }
  return json({ error: 'not found' }, 404);
}

export { opSummary };
