// Overhead relay: a Cloudflare Worker that fetches flight data for the Overhead
// glasses app and adds the header browsers need. It forwards only the two kinds
// of request the app makes, so it cannot be used as an open proxy.
const HEADERS = {
  'access-control-allow-origin': '*',
  'content-type': 'application/json',
  'cache-control': 'public, max-age=5',
};
const reply = (body, status = 200) => new Response(body, { status, headers: HEADERS });

async function get(url) {
  const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'overhead-relay' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/') return reply('{"ok":true,"service":"overhead-relay"}');

    // Aircraft near a point: /v2/point/<lat>/<lon>/<radius in nautical miles>
    let m = path.match(/^\/v2\/point\/(-?\d{1,2}(?:\.\d+)?)\/(-?\d{1,3}(?:\.\d+)?)\/(\d{1,3})$/);
    if (m) {
      const [, lat, lon, nm] = m;
      const feeds = [
        `https://api.adsb.lol/v2/point/${lat}/${lon}/${nm}`,
        `https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${nm}`,
      ];
      for (const url of feeds) {
        try { return reply(await get(url)); } catch (e) { /* try the next network */ }
      }
      return reply('{"error":"flight networks unavailable"}', 502);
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
