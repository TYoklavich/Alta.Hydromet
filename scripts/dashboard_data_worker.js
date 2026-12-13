// Cloudflare Worker that holds the Synoptic token and PurpleAir key for Tyler's weather
// dashboards, so neither key ever reaches a browser or a repo.
//
// The pages call this worker; the worker adds the key, calls the API and caches the answer
// briefly. It only serves the dashboards' own requests: the stations, variables, sensor and
// sites listed below. Anything else gets a 403, so the worker URL is useless to anyone else.
//
// Setup (Cloudflare dashboard):
//   1. Workers & Pages > Create > Worker, name it dashboard-data, deploy, then Edit code and paste this file.
//   2. Settings > Variables and Secrets > Add, type Secret:
//        SYNOPTIC_TOKEN   a Synoptic API token
//        PURPLEAIR_KEY    a PurpleAir read key
// To add a station, variable or site later: edit the lists below and deploy again.
//
// Routes
//   GET /synoptic?stid=A,B&recent=1440&vars=air_temp,wind_speed&units=english
//   GET /synoptic?stid=A,B&start=YYYYMMDDHHMM&end=YYYYMMDDHHMM&vars=...&units=metric&obtimezone=UTC
//   GET /purpleair            the home sensor, pm2.5_10minute

const STATIONS = new Set([
  // Alta Hydromet
  'CLN', 'PC064', 'AGD', 'UTALC', 'ATB', 'ATH20', 'SBDU1', 'HDP', 'UTWLC', 'ELBUT', 'UTPLC', 'PC056', 'SPC',
  // Sagehen Hydromet
  'ILKC1', 'SGHEN', 'ICPC1', 'ICKC1', 'NV012', 'RNYC1', 'TADC1', 'SMDC1', 'CSSC1', 'TRUC1',
  // Tule Valley Hydromet
  'TULU1', 'TVWU1', 'KCWU1', 'NSNA',
  // Westmin, kiosk, St George
  'E6393', 'UCC55',
  // Snowcast
  'AMB', 'BRW', 'WBB', 'FPLU1', 'PC354', 'NWRU1', 'PC410',
]);

const VARS = new Set([
  'air_temp', 'wind_speed', 'wind_gust', 'wind_direction', 'relative_humidity', 'altimeter',
  'pressure', 'sea_level_pressure', 'precip_accum', 'precip_accum_ten_minute',
  'precip_accum_one_hour', 'snow_depth', 'solar_radiation', 'weather_cond_code',
]);

const ORIGINS = new Set([
  'https://tyoklavich.github.io',
  'https://snowcast.win',
  'https://www.snowcast.win',
  'http://localhost:8743',   // local previews
  'http://localhost:8744',
]);

const PURPLEAIR_SENSOR = 3388;
const MAX_STATIONS = 20;              // per request
const MAX_RECENT_MIN = 1440 * 7;      // recent= cap, 7 days
const MAX_SPAN_DAYS = 400;            // start/end cap, a water year plus margin

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Vary': 'Origin',
  };
}

function reply(status, body, origin, extra = {}) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(origin ? cors(origin) : {}), ...extra },
  });
}

const stamp = s => /^\d{12}$/.test(s) ? Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12)) : NaN;

// Checks a /synoptic query against the lists; returns [upstream query, cache seconds] or an error string.
export function synopticQuery(q) {
  const stids = (q.get('stid') || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  if (!stids.length || stids.length > MAX_STATIONS) return 'stid: 1 to ' + MAX_STATIONS + ' stations';
  const bad = stids.filter(s => !STATIONS.has(s));
  if (bad.length) return 'stid not served: ' + bad.join(',');

  const vars = (q.get('vars') || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!vars.length) return 'vars required';
  const badVars = vars.filter(v => !VARS.has(v));
  if (badVars.length) return 'vars not served: ' + badVars.join(',');

  const units = q.get('units') || 'metric';
  if (!['metric', 'english'].includes(units)) return 'units: metric or english';
  const tz = q.get('obtimezone') || 'UTC';
  if (!['UTC', 'local'].includes(tz)) return 'obtimezone: UTC or local';

  const out = new URLSearchParams({ stid: stids.join(','), vars: vars.join(','), units, obtimezone: tz });
  let ttl = 60;
  if (q.has('recent')) {
    const r = Number(q.get('recent'));
    if (!Number.isInteger(r) || r < 1 || r > MAX_RECENT_MIN) return 'recent: 1 to ' + MAX_RECENT_MIN + ' minutes';
    out.set('recent', String(r));
  } else {
    const a = stamp(q.get('start') || ''), b = stamp(q.get('end') || '');
    if (!(a < b)) return 'start and end: YYYYMMDDHHMM, start before end';
    if (b - a > MAX_SPAN_DAYS * 864e5) return 'start to end: at most ' + MAX_SPAN_DAYS + ' days';
    out.set('start', q.get('start'));
    out.set('end', q.get('end'));
    if (Date.now() - b > 2 * 36e5) ttl = 3600;   // a window that ended over 2 h ago will not change
  }
  return [out, ttl];
}

async function cached(request, ctx, ttl, makeUpstream) {
  const cache = caches.default;
  const key = new Request(new URL(request.url).toString(), { method: 'GET' });
  let res = await cache.match(key);
  if (res) return res;
  const up = await makeUpstream();
  const body = await up.text();
  res = new Response(body, {
    status: up.status,
    headers: { 'content-type': 'application/json', 'Cache-Control': 'public, max-age=' + ttl },
  });
  if (up.ok) ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    if (!origin || !ORIGINS.has(origin)) return reply(403, { error: 'This service only answers Tyler\'s dashboards.' });
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors(origin), 'Access-Control-Max-Age': '86400' } });
    if (request.method !== 'GET') return reply(405, { error: 'GET only' }, origin);

    const url = new URL(request.url);
    let res;
    if (url.pathname === '/synoptic') {
      const checked = synopticQuery(url.searchParams);
      if (typeof checked === 'string') return reply(403, { error: checked }, origin);
      const [query, ttl] = checked;
      query.set('token', env.SYNOPTIC_TOKEN);
      res = await cached(request, ctx, ttl, () => fetch('https://api.synopticdata.com/v2/stations/timeseries?' + query));
    } else if (url.pathname === '/purpleair') {
      res = await cached(request, ctx, 120, () => fetch(
        `https://api.purpleair.com/v1/sensors/${PURPLEAIR_SENSOR}?fields=pm2.5_10minute`,
        { headers: { 'X-API-Key': env.PURPLEAIR_KEY } }));
    } else {
      return reply(404, { error: 'routes: /synoptic, /purpleair' }, origin);
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors(origin))) out.headers.set(k, v);
    return out;
  },
};
