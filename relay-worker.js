// Overhead relay: a Cloudflare Worker that fetches flight data for the Overhead
// glasses app and adds the header browsers need. It forwards only the two kinds
// of request the app makes, so it cannot be used as an open proxy.
const HEADERS = {
  'access-control-allow-origin': '*',
  'content-type': 'application/json',
  'cache-control': 'no-store',
};
const reply = (body, status, source) =>
  new Response(body, { status: status || 200, headers: source ? Object.assign({ 'x-source': source }, HEADERS) : HEADERS });

// Four independent open flight networks. Seen from Cloudflare (Dec 2026 logs),
// adsb.lol answers but often says "too many requests", because Cloudflare's
// outgoing addresses are shared with other people's Workers. The other three
// refuse Cloudflare outright (403) but cost almost nothing to ask.
const FEEDS = {
  lol: (lat, lon, nm) => 'https://api.adsb.lol/v2/point/' + lat + '/' + lon + '/' + nm,
  fi: (lat, lon, nm) => 'https://opendata.adsb.fi/api/v3/lat/' + lat + '/lon/' + lon + '/dist/' + nm,
  live: (lat, lon, nm) => 'https://api.airplanes.live/v2/point/' + lat + '/' + lon + '/' + nm,
  one: (lat, lon, nm) => 'https://api.adsb.one/v2/point/' + lat + '/' + lon + '/' + nm,
};
const ORDER = ['lol', 'fi', 'live', 'one'];
// Last good answer per area, kept in memory. It absorbs bursts of requests and
// covers short outages, so the networks are asked at most once every few seconds.
const recent = new Map();
let probeHit = null;
const FRESH_MS = 4000, STALE_MS = 150000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url, ms) {
  // A time limit each, so one slow network cannot use up the app's patience.
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'overhead-relay' }, signal: AbortSignal.timeout(ms || 3500) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const body = await r.text();
  if (body.charAt(0) !== '{') throw new Error('not JSON');
  return body;
}

// Routes, airframes and photos rarely change, so answers are kept for an hour.
const facts = new Map();
async function lookup(key, url) {
  const hit = facts.get(key);
  if (hit && Date.now() - hit.t < 3600000) return reply(hit.body, hit.status);
  let body, status = 200;
  try { body = await get(url); } catch (e) { body = JSON.stringify({ response: 'not found', detail: e.message }); status = 404; }
  if (facts.size > 500) facts.clear();
  if (status === 200 || /HTTP 404/.test(body)) facts.set(key, { t: Date.now(), body: body, status: status });
  return reply(body, status);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname;
    if (path === '/') return reply('{"ok":true,"service":"overhead-relay","version":6}');

    // Compass test readings sent by the glasses, kept for a week so the heading
    // math can be checked against what the sensors really report.
    if (path === '/diag') {
      if (request.method !== 'POST' || !env || !env.DIAG) return reply('{"error":"not available"}', 405);
      const body = await request.text();
      if (body.length > 100000 || body.charAt(0) !== '{') return reply('{"error":"rejected"}', 400);
      await env.DIAG.put('latest', body, { expirationTtl: 604800 });
      return reply('{"ok":true}');
    }

    // Health check of each flight network as seen from Cloudflare: /probe
    if (path === '/probe') {
      const now = Date.now();
      if (probeHit && now - probeHit.t < 30000) return reply(probeHit.body);
      const out = { colo: (request.cf && request.cf.colo) || '', feeds: {} };
      await Promise.all(ORDER.map(async name => {
        const t = Date.now();
        try { const j = JSON.parse(await get(FEEDS[name]('31.34', '-85.60', '40'))); out.feeds[name] = { ok: true, aircraft: (j.ac || j.aircraft || []).length, ms: Date.now() - t }; }
        catch (e) { out.feeds[name] = { ok: false, why: e.message, ms: Date.now() - t }; }
      }));
      probeHit = { t: now, body: JSON.stringify(out) };
      return reply(probeHit.body);
    }

    // Aircraft near a point: /v2/point/<lat>/<lon>/<radius in nautical miles>
    let m = path.match(/^\/v2\/point\/(-?\d{1,2}(?:\.\d+)?)\/(-?\d{1,3}(?:\.\d+)?)\/(\d{1,3})$/);
    if (m) {
      const only = FEEDS[url.searchParams.get('src')] ? url.searchParams.get('src') : null;   // ?src=lol|fi for testing
      const hit = only ? null : recent.get(path), now = Date.now();
      if (hit && now - hit.t < FRESH_MS) return reply(hit.body, 200, hit.src + ' (recent)');
      const errors = [];
      // adsb.lol first; a "too many requests" or a stall gets two more goes after short waits.
      const plan = only ? [[only, 0]] : [['lol', 0], ['lol', 500], ['fi', 0], ['live', 0], ['one', 0], ['lol', 900]];
      for (const [name, wait] of plan) {
        try {
          if (wait) await sleep(wait + Math.random() * 300);
          const body = await get(FEEDS[name](m[1], m[2], m[3]), name === 'lol' ? 3000 : 2000);
          if (!only) { if (recent.size > 200) recent.clear(); recent.set(path, { t: Date.now(), body: body, src: name }); }
          if (errors.length) console.log('served by', name, 'after', errors.join('; '));
          return reply(body, 200, name);
        } catch (e) { errors.push(name + ': ' + e.message); }
      }
      const colo = (request.cf && request.cf.colo) || '';
      console.warn('all flight networks failed', colo, path, errors.join('; '));
      if (hit && now - hit.t < STALE_MS) return reply(hit.body, 200, hit.src + ' (held)');
      return reply(JSON.stringify({ error: 'flight networks unavailable', colo: colo, detail: errors }), 502);
    }

    // Route for a callsign: /route/<callsign>
    m = path.match(/^\/route\/([A-Za-z0-9]{2,8})$/);
    if (m) return lookup(path, 'https://api.adsbdb.com/v0/callsign/' + m[1].toUpperCase());

    // Airframe details for an aircraft's hex code: /aircraft/<hex>
    m = path.match(/^\/aircraft\/([A-Fa-f0-9]{6})$/);
    if (m) return lookup(path, 'https://api.adsbdb.com/v0/aircraft/' + m[1].toLowerCase());

    // Photo of an aircraft by hex code: /photo/<hex>
    m = path.match(/^\/photo\/([A-Fa-f0-9]{6})$/);
    if (m) return lookup(path, 'https://api.planespotters.net/pub/photos/hex/' + m[1].toLowerCase());

    return reply('{"error":"not found"}', 404);
  },
};
