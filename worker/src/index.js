// argus-api — Cloudflare Worker port of argus/netlify/functions/{config,proxy,vessels}.js
// Routes: GET /config · GET /proxy?url=<https url on allowlist> · GET /vessels

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

const json = (status, obj, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json', ...extra },
  });

// ---- /config ---------------------------------------------------------------
function config(env) {
  return json(200, {
    maptilerApiKey: env.MAPTILER_API_KEY || '',
    cartoApiKey: env.CARTO_API_KEY || '',
  }, { 'Cache-Control': 'public, max-age=3600' });
}

// ---- /proxy ----------------------------------------------------------------
const FETCH_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 5_000_000;
const ALLOWLIST = [
  { host: 'celestrak.org', paths: [], fallback: true },
  { host: 'api.adsb.lol', paths: [] },
  { host: 'raw.githubusercontent.com', paths: ['/airframesio/data/'] },
];
// Per-isolate fallback cache (same semantics as the warm Netlify container cache),
// backed by the Cache API so a CelesTrak 403 window can still serve the last good TLE.
const fallbackCache = new Map();

function matchEntry(u) {
  const host = u.hostname.toLowerCase();
  for (const e of ALLOWLIST) {
    if (!(host === e.host || host.endsWith('.' + e.host))) continue;
    if (e.paths.length === 0 || e.paths.some(p => u.pathname.startsWith(p))) return e;
  }
  return null;
}

async function proxy(request, ctx) {
  const target = new URL(request.url).searchParams.get('url');
  if (!target) return json(400, { error: 'Missing ?url= parameter' });
  let u;
  try { u = new URL(target); } catch { return json(400, { error: 'Invalid URL' }); }
  if (u.protocol !== 'https:') return json(400, { error: 'Only https: URLs are proxied' });
  const entry = matchEntry(u);
  if (!entry) return json(403, { error: 'Domain not in allowlist' });

  const key = u.hostname.toLowerCase() + u.pathname + u.search;
  const cacheReq = new Request('https://argus-fallback.invalid/' + encodeURIComponent(key));

  async function fallback(reason) {
    if (!entry.fallback) return null;
    let c = fallbackCache.get(key);
    if (!c) {
      const hit = await caches.default.match(cacheReq);
      if (hit) c = { contentType: hit.headers.get('content-type'), body: await hit.text(), ts: Number(hit.headers.get('x-ts')) || Date.now() };
    }
    if (!c) return null;
    return new Response(c.body, {
      status: 200,
      headers: {
        ...CORS,
        'Content-Type': c.contentType,
        'Cache-Control': 'public, max-age=60',
        'X-Proxy-Cache': 'stale',
        'X-Proxy-Fallback-Reason': reason,
        'X-Proxy-Fallback-Age': String(Math.floor((Date.now() - c.ts) / 1000)),
      },
    });
  }

  try {
    const resp = await fetch(u.toString(), {
      headers: { 'User-Agent': 'ARGUS-Intel-Globe/1.0' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const len = resp.headers.get('content-length');
    if (len && Number(len) > MAX_BODY_BYTES) return json(502, { error: 'Upstream response too large' });
    const body = await resp.text();
    if (body.length > MAX_BODY_BYTES) return json(502, { error: 'Upstream response too large' });
    const contentType = resp.headers.get('content-type') || 'application/json';

    if (resp.ok) {
      if (entry.fallback && body.length > 0 && !contentType.includes('text/html')) {
        const ts = Date.now();
        fallbackCache.set(key, { contentType, body, ts });
        ctx.waitUntil(caches.default.put(cacheReq, new Response(body, {
          headers: { 'content-type': contentType, 'x-ts': String(ts), 'Cache-Control': 'public, max-age=86400' },
        })));
      }
      return new Response(body, {
        status: resp.status,
        headers: { ...CORS, 'Content-Type': contentType, 'Cache-Control': 'public, max-age=120' },
      });
    }
    const fb = await fallback(`upstream-${resp.status}`);
    if (fb) return fb;
    return new Response(body, { status: resp.status, headers: { ...CORS, 'Content-Type': contentType } });
  } catch (err) {
    const timeout = err.name === 'TimeoutError' || err.name === 'AbortError';
    const fb = await fallback(timeout ? 'timeout' : 'fetch-error');
    if (fb) return fb;
    return json(502, { error: timeout ? 'Upstream timeout' : err.message });
  }
}

// ---- /vessels --------------------------------------------------------------
const WS_URL = 'https://stream.aisstream.io/v0/stream';
const COLLECT_MS = 4000;
const MIL_MMSI_PREFIXES = ['3669'];
const MIL_SHIP_TYPES = [35, 55];
const isMilitary = (mmsi, t) =>
  MIL_SHIP_TYPES.includes(t) || MIL_MMSI_PREFIXES.some(p => String(mmsi).startsWith(p));

async function vessels(env) {
  const extra = { 'Cache-Control': 'public, max-age=15' };
  if (!env.AISSTREAM_API_KEY) return json(503, { error: 'AISSTREAM_API_KEY not configured' }, extra);
  try {
    return json(200, await collectVessels(env.AISSTREAM_API_KEY), extra);
  } catch (err) {
    return json(502, { error: err.message }, extra);
  }
}

async function collectVessels(apiKey) {
  const resp = await fetch(WS_URL, { headers: { Upgrade: 'websocket' } });
  const ws = resp.webSocket;
  if (!ws) throw new Error('WebSocket closed before open (HTTP ' + resp.status + ')');
  ws.accept();

  return new Promise((resolve, reject) => {
    const found = new Map();
    let sawAnyMessage = false;
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); try { ws.close(); } catch {} fn(arg); } };
    const timer = setTimeout(() => finish(resolve, Array.from(found.values())), COLLECT_MS);

    ws.addEventListener('message', (ev) => {
      sawAnyMessage = true;
      try {
        const data = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data);
        const msg = JSON.parse(data);
        if (msg.error) return finish(reject, new Error('aisstream rejected request: ' + msg.error));
        if (!msg.MetaData || !msg.Message || !msg.Message.PositionReport) return;
        const meta = msg.MetaData, pos = msg.Message.PositionReport, mmsi = meta.MMSI;
        if (!mmsi || meta.latitude == null || meta.longitude == null) return;
        if (meta.latitude === 91 || meta.longitude === 181) return;
        if (!isMilitary(mmsi, meta.ShipType || pos.ShipType)) return;
        found.set(mmsi, {
          mmsi,
          name: (meta.ShipName || '').trim(),
          callsign: (meta.CallSign || '').trim() || null,
          shipType: meta.ShipType || pos.ShipType || null,
          lat: meta.latitude,
          lon: meta.longitude,
          speed: pos.Sog != null ? pos.Sog : null,
          course: pos.Cog != null ? pos.Cog : null,
          heading: pos.TrueHeading != null && pos.TrueHeading !== 511 ? pos.TrueHeading : null,
          status: pos.NavigationalStatus != null ? pos.NavigationalStatus : null,
        });
      } catch { /* skip malformed */ }
    });
    ws.addEventListener('error', (e) => finish(reject, new Error('WebSocket error: ' + (e.message || 'unknown'))));
    ws.addEventListener('close', (e) => {
      if (!sawAnyMessage) return finish(reject, new Error('aisstream closed with no data (code ' + e.code + ') — check AISSTREAM_API_KEY'));
      finish(resolve, Array.from(found.values()));
    });

    ws.send(JSON.stringify({
      APIKey: apiKey,
      BoundingBoxes: [[[-90, -180], [90, 180]]],
      FilterMessageTypes: ['PositionReport'],
    }));
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET') return json(405, { error: 'GET only' });
    const path = new URL(request.url).pathname.replace(/\/+$/, '');
    if (path === '/config') return config(env);
    if (path === '/proxy') return proxy(request, ctx);
    if (path === '/vessels') return vessels(env);
    return json(404, { error: 'Not found' });
  },
};
