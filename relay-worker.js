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

// Two independent open flight networks. If one refuses, the other is tried.
const FEEDS = {
  lol: (lat, lon, nm) => 'https://api.adsb.lol/v2/point/' + lat + '/' + lon + '/' + nm,
  fi: (lat, lon, nm) => 'https://opendata.adsb.fi/api/v3/lat/' + lat + '/lon/' + lon + '/dist/' + nm,
};
// Last good answer per area, kept in memory. It absorbs bursts of requests and
// covers short outages, so the networks are asked at most once every few seconds.
const recent = new Map();
const FRESH_MS = 4000, STALE_MS = 90000;

async function get(url) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'overhead-relay' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const body = await r.text();
  if (body.charAt(0) !== '{') throw new Error('not JSON');
  return body;
}

export default {
  async fetch(request) {
    const url = new URL(request.url), path = url.pathname;
    if (path === '/') return reply('{"ok":true,"service":"overhead-relay","version":2}');

    // Aircraft near a point: /v2/point/<lat>/<lon>/<radius in nautical miles>
    let m = path.match(/^\/v2\/point\/(-?\d{1,2}(?:\.\d+)?)\/(-?\d{1,3}(?:\.\d+)?)\/(\d{1,3})$/);
    if (m) {
      const only = FEEDS[url.searchParams.get('src')] ? url.searchParams.get('src') : null;   // ?src=lol|fi for testing
      const hit = only ? null : recent.get(path), now = Date.now();
      if (hit && now - hit.t < FRESH_MS) return reply(hit.body, 200, hit.src + ' (recent)');
      const errors = [];
      for (const name of only ? [only] : ['lol', 'fi']) {
        try {
          const body = await get(FEEDS[name](m[1], m[2], m[3]));
          if (!only) { if (recent.size > 200) recent.clear(); recent.set(path, { t: Date.now(), body: body, src: name }); }
          return reply(body, 200, name);
        } catch (e) { errors.push(name + ': ' + e.message); }
      }
      if (hit && now - hit.t < STALE_MS) return reply(hit.body, 200, hit.src + ' (held)');
      return reply(JSON.stringify({ error: 'flight networks unavailable', detail: errors }), 502);
    }

    // Route for a callsign: /route/<callsign>
    m = path.match(/^\/route\/([A-Za-z0-9]{2,8})$/);
    if (m) {
      try { return reply(await get('https://api.adsbdb.com/v0/callsign/' + m[1].toUpperCase())); }
      catch (e) { return reply('{"response":"unknown callsign"}', 404); }
    }

    return reply('{"error":"not found"}', 404);
  },
};
