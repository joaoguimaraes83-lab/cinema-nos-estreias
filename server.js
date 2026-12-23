// Cinema NOS Estreias - Stremio/Nuvio/Arvio catalog addon (no dependencies, Node 18+)
// Reads the public Cinemas NOS billboard (cinemas.nos.pt/filmes) and film pages,
// caches for 6 hours, so when NOS updates posters/films the catalog follows.
// Optional env: TMDB_API_KEY - maps titles to IMDb ids (tt...) so stream/subtitle
// addons can find sources. Without it, items use nos:<id> and meta still works.
const http = require('http');
// A non-numeric PORT would make listen() open a unix socket instead of TCP.
const PORT = /^\d+$/.test(process.env.PORT || '') ? +process.env.PORT : 7000;
const NOS = 'https://www.cinemas.nos.pt';
const TTL = 6 * 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000; // min gap between refresh attempts (backoff)
const NEGATIVE_MS = 60 * 1000;  // fail fast instead of hammering a down upstream
let cache = { at: 0, films: [] };
let inflight = null;
let lastAttempt = 0;
let lastError = null;

const manifest = {
  id: 'org.cinema.nos.estreias', version: '0.1.8', name: 'Cinema NOS Estreias',
  description: 'Filmes em cartaz nos Cinemas NOS, atualizado automaticamente',
  resources: ['catalog', 'meta'], types: ['movie'], idPrefixes: ['tt', 'nos:'],
  catalogs: [
    { type: 'movie', id: 'cinema-nos-cartaz', name: 'Cinema NOS - Em Cartaz', extra: [{ name: 'skip', isRequired: false }] },
    { type: 'movie', id: 'cinema-nos-estreias', name: 'Cinema NOS - Estreias Recentes', extra: [{ name: 'skip', isRequired: false }] },
    { type: 'movie', id: 'cinema-nos-breve', name: 'Cinema NOS - Proximas Estreias', extra: [{ name: 'skip', isRequired: false }] },
  ],
  behaviorHints: { configurable: false },
};

const str = (v, max = 2000) => typeof v === 'string' ? v.slice(0, max) : '';
const decode = s => (s || '').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&').trim();
const stripTags = s => decode((s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));

// Fetch with a hard size cap and redirect host allowlist: an upstream that
// returns a huge body (or redirects elsewhere) must not OOM / SSRF us.
async function fetchCapped(url, { headers, timeout = 12000, maxBytes = 5 * 1024 * 1024, hosts } = {}) {
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    const u = new URL(current);
    if (u.protocol !== 'https:' || (hosts && !hosts.includes(u.hostname)))
      throw new Error('blocked upstream host ' + u.hostname);
    const r = await fetch(u, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      await r.body?.cancel().catch(() => {});
      current = new URL(r.headers.get('location'), u).href;
      continue;
    }
    if (!r.ok) { await r.body?.cancel().catch(() => {}); return { ok: false, status: r.status, text: '' }; }
    const len = +(r.headers.get('content-length') || 0);
    if (len > maxBytes) { await r.body?.cancel().catch(() => {}); throw new Error('upstream body too large'); }
    const reader = r.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) { await reader.cancel().catch(() => {}); throw new Error('upstream body too large'); }
      chunks.push(value);
    }
    return { ok: true, status: r.status, text: Buffer.concat(chunks).toString('utf8') };
  }
  throw new Error('too many upstream redirects');
}
const tmdbPath = p => typeof p === 'string' && /^\/[\w.\-]+$/.test(p) ? p : null;

async function tmdbImdb(film) {
  const key = process.env.TMDB_API_KEY;
  if (!key) return null;
  try {
    // "(VP)"/"(VO)"/format suffixes in NOS titles hurt TMDB matching.
    const cleanTitle = (film.originalTitle || film.title)
      .replace(/\s*\((VP|VO|3D|4DX|IMAX|ATMOS)[^)]*\)\s*$/i, '').trim();
    const q = encodeURIComponent(cleanTitle);
    const yr = film.year ? `&year=${film.year}` : '';
    const opts = { timeout: 5000, maxBytes: 1024 * 1024, hosts: ['api.themoviedb.org'] };
    const r = await fetchCapped(`https://api.themoviedb.org/3/search/movie?api_key=${encodeURIComponent(key)}&query=${q}${yr}&language=pt-PT`, opts);
    if (!r.ok) return null;
    const hit = (JSON.parse(r.text).results || [])[0];
    if (!hit || !Number.isInteger(hit.id)) return null;
    const r2 = await fetchCapped(`https://api.themoviedb.org/3/movie/${hit.id}?api_key=${encodeURIComponent(key)}`, opts);
    if (!r2.ok) return null;
    const full = JSON.parse(r2.text);
    // pt-PT overview is often empty for upcoming titles (audit 2026-12-23:
    // 12/23 "Proximas Estreias" had no description). Fall back to the
    // English overview of the SAME TMDB id rather than showing nothing.
    let overview = typeof hit.overview === 'string' ? hit.overview : '';
    if (!overview) {
      const r3 = await fetchCapped(`https://api.themoviedb.org/3/movie/${hit.id}?api_key=${key}&language=en-US`, opts);
      if (r3.ok) { const en = JSON.parse(r3.text); if (typeof en.overview === 'string') overview = en.overview; }
    }
    const poster = tmdbPath(hit.poster_path), background = tmdbPath(hit.backdrop_path);
    const tmdbYear = /^\d{4}-/.test(hit.release_date || '') ? +hit.release_date.slice(0, 4) : undefined;
    return { imdb: /^tt\d{5,}$/.test(full.imdb_id || '') && !/^tt0+$/.test(full.imdb_id)
        ? full.imdb_id : null,
      poster: poster ? 'https://image.tmdb.org/t/p/w500' + poster : null,
      background: background ? 'https://image.tmdb.org/t/p/w1280' + background : null,
      // NOS list query has no synopsis and getMoviesSoon no releasedate:
      // without these fallbacks no film had a description and "Proximas
      // Estreias" had no year at all (audit 2026-12-23).
      description: overview ? overview.slice(0, 2000) : null,
      year: tmdbYear >= 1900 && tmdbYear <= 2100 ? tmdbYear : undefined };
  } catch (e) { return null; }
}

// Public persisted GraphQL queries used by cinemas.nos.pt itself
async function nosQuery(name) {
  const r = await fetchCapped(`${NOS}/graphql/execute.json/cinemas/${name}`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CinemaNOSEstreias/0.1.5)', 'Accept-Language': 'pt-PT' },
      timeout: 12000, hosts: ['www.cinemas.nos.pt', 'cinemas.nos.pt'] });
  if (!r.ok) throw new Error(name + ' -> ' + r.status);
  const d = JSON.parse(r.text);
  const items = d && d.data && d.data.movieList && d.data.movieList.items;
  return Array.isArray(items) ? items : [];
}
// Only http(s) image URLs reach clients (blocks javascript:/data: posters).
const img = o => {
  const p = o && typeof o.path === 'string' ? o.path : '';
  if (!p) return '';
  try {
    const u = new URL(p.startsWith('//') ? 'https:' + p : p, NOS);
    return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '';
  } catch (e) { return ''; }
};
const splitList = v => typeof v === 'string'
  ? v.split(',').map(x => x.trim().slice(0, 120)).filter(Boolean).slice(0, 20) : undefined;
function toFilm(it, state) {
  if (!it || typeof it !== 'object') return null;
  const detail = str(it.detailurl, 500).replace(/\.html$/, '');
  const path = /^\/[\w\-./~%]+$/.test(detail) && !detail.startsWith('//') ? detail : '';
  const idM = path.match(/-(\d+)$/);
  const nosId = idM ? idM[1] : (typeof it.uuid === 'string' && /^[\w-]{1,64}$/.test(it.uuid) ? it.uuid : '');
  const title = str(it.aggregatetitle || it.title, 300).trim();
  if (!title || !nosId) return null;
  const date = /^\d{4}-\d{2}-\d{2}/.test(str(it.releasedate, 30)) ? it.releasedate.slice(0, 10) : '';
  const year = date ? +date.slice(0, 4) : undefined;
  return {
    nosId, path, state, title,
    originalTitle: str(it.originaltitle, 300).trim(),
    description: it.synopsis && typeof it.synopsis === 'object'
      ? str(it.synopsis.plaintext, 2000) || stripTags(str(it.synopsis.html, 20000)).slice(0, 2000) : '',
    poster: img(it.portraitimages), background: img(it.landscapeimages),
    releaseDate: date,
    year: year >= 1900 && year <= 2100 ? year : undefined,
    runtime: (typeof it.duration === 'number' || typeof it.duration === 'string') && it.duration !== ''
      ? String(it.duration).slice(0, 10) + ' min' : undefined,
    genres: typeof it.genre === 'string' && it.genre ? [it.genre.slice(0, 80)] : undefined,
    cast: splitList(it.cast),
    director: splitList(it.director),
    trailer: typeof it.trailer === 'string' ? it.trailer.slice(0, 500) : undefined,
  };
}
async function pool(jobs, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, async () => {
    while (i < jobs.length) { const k = i++; await fn(jobs[k]).catch(() => null); }
  }));
}
async function loadFilms() {
  // Serve stale cache instantly, refresh in background; share one in-flight load.
  if (cache.films.length) {
    if (Date.now() - cache.at >= TTL && !inflight && Date.now() - lastAttempt >= RETRY_MS)
      refreshFilms().catch(e => console.log('refresh', e.message));
    return cache.films;
  }
  if (lastError && Date.now() - lastAttempt < NEGATIVE_MS) throw lastError;
  return refreshFilms();
}
function refreshFilms() {
  if (inflight) return inflight;
  lastAttempt = Date.now();
  inflight = doLoadFilms()
    .then(films => { lastError = null; return films; })
    .catch(e => { lastError = e; throw e; })
    .finally(() => { inflight = null; });
  return inflight;
}
async function doLoadFilms() {
  // Partial failure is fine: cartaz alone still makes a usable catalog.
  const settled = await Promise.allSettled([nosQuery('getMoviesInTheaters'), nosQuery('getMoviesSoon')]);
  if (settled.every(s => s.status === 'rejected')) throw settled[0].reason;
  settled.forEach(s => { if (s.status === 'rejected') console.log('nos query', s.reason.message); });
  const inTheaters = settled[0].status === 'fulfilled' ? settled[0].value : [];
  const soon = settled[1].status === 'fulfilled' ? settled[1].value : [];
  const byTitle = new Map();
  for (const [items, state] of [[inTheaters, 'cartaz'], [soon, 'breve']]) {
    for (const it of items) {
      let f = null;
      try { f = toFilm(it, state); } catch (e) { continue; } // one bad item must not kill the catalog
      if (!f) continue;
      const base = f.title.replace(/\s*\((4DX|IMAX|VP|VO|3D|ATMOS|ScreenX|Infinity Vision|NOS XVision|XL Vision)[^)]*\)\s*/gi, '').toLowerCase();
      const key = state + '|' + base;
      if (!byTitle.has(key)) byTitle.set(key, f);
    }
  }
  const unique = [...byTitle.values()];
  if (!unique.length) throw new Error('NOS returned no films'); // keep old cache / negative-cache
  const deadline = Date.now() + 30000; // cold catalog must not wait minutes on TMDB
  await pool(unique, 8, async f => {
    const mapped = Date.now() < deadline ? await tmdbImdb(f) : null;
    f.id = (mapped && mapped.imdb) || ('nos:' + f.nosId);
    if (mapped && mapped.poster && !f.poster) f.poster = mapped.poster;
    if (mapped && mapped.background && !f.background) f.background = mapped.background;
    if (mapped && mapped.description && !f.description) f.description = mapped.description;
    if (mapped && mapped.year && !f.year) f.year = mapped.year;
  });
  unique.sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''));
  cache = { at: Date.now(), films: unique };
  console.log('NOS films loaded:', unique.length,
    'cartaz:', unique.filter(f => f.state === 'cartaz').length,
    'breve:', unique.filter(f => f.state === 'breve').length,
    'with imdb:', unique.filter(f => f.id.startsWith('tt')).length);
  return unique;
}

const metaPreview = f => ({ id: f.id, type: 'movie', name: f.title, poster: f.poster || undefined,
  posterShape: 'poster', background: f.background || undefined, description: f.description || undefined,
  releaseInfo: f.year ? String(f.year) : undefined, genres: f.genres, runtime: f.runtime,
  imdbRating: undefined, links: f.path ? [{ name: 'Cinemas NOS', category: 'Cinemas NOS', url: NOS + f.path }] : undefined });

const server = http.createServer(async (req, res) => {
  const send = (code, body) => {
    if (res.headersSent || res.writableEnded) return;
    const payload = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': code === 200 ? 'public, max-age=300, stale-while-revalidate=3600' : 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : payload);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'method not allowed' });
    if (url.pathname === '/' || url.pathname === '/health')
      return send(200, { ok: true, service: 'Cinema NOS Estreias', films: new Set(cache.films.map(f => f.id)).size,
        updatedAt: cache.at ? new Date(cache.at).toISOString() : null, tmdbConfigured: Boolean(process.env.TMDB_API_KEY) });
    if (url.pathname === '/manifest.json') return send(200, manifest);
    // Nuvio appends the source genre as extra: /catalog/movie/<id>/genre=Em%20Cartaz.json
    // Accept any extra segment (genre/skip/search/...) and ignore it.
    let m = url.pathname.match(/^\/catalog\/movie\/(cinema-nos-cartaz|cinema-nos-estreias|cinema-nos-breve)(?:\/([^/]+))?\.json$/);
    if (m) {
      let extra = '';
      try { extra = decodeURIComponent(m[2] || ''); } catch (e) { return send(400, { error: 'bad request' }); }
      let films = await loadFilms();
      if (m[1] === 'cinema-nos-cartaz') films = films.filter(f => f.state === 'cartaz');
      if (m[1] === 'cinema-nos-breve') {
        // Audit: a film already in cartaz (released days ago) also sat
        // in "Proximas Estreias". Breve = not in cartaz and not past-dated.
        const cartazIds = new Set(films.filter(f => f.state === 'cartaz').map(f => f.id));
        const today = new Date().toISOString().slice(0, 10);
        films = films.filter(f => f.state === 'breve' && !cartazIds.has(f.id)
          && (!f.releaseDate || f.releaseDate > today));
      }
      if (m[1] === 'cinema-nos-estreias') {
        const cutoff = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10);
        films = films.filter(f => f.state === 'cartaz' && f.releaseDate && f.releaseDate >= cutoff);
      }
      // Dedupe AFTER state filter: deduping first let a cartaz entry
      // swallow the same film's breve entry (and vice versa).
      const seenIds = new Set();
      films = films.filter(f => seenIds.has(f.id) ? false : seenIds.add(f.id));
      const skip = Math.min(+(extra.match(/skip=(\d{1,6})/) || [])[1] || 0, 10000);
      return send(200, { metas: films.slice(skip, skip + 100).map(metaPreview) });
    }
    m = url.pathname.match(/^\/meta\/movie\/(.{1,128})\.json$/);
    if (m) {
      let id;
      try { id = decodeURIComponent(m[1]); } catch (e) { return send(400, { error: 'bad request' }); }
      const films = await loadFilms();
      const f = films.find(x => x.id === id);
      if (!f) return send(404, { meta: null });
      return send(200, { meta: { ...metaPreview(f), cast: f.cast, director: f.director,
        released: f.releaseDate ? f.releaseDate + 'T00:00:00.000Z' : undefined,
        trailerStreams: f.trailer ? [{ title: 'Trailer', ytId: (f.trailer.match(/[?&]v=([\w-]+)/) || [])[1] }].filter(t => t.ytId) : undefined } });
    }
    send(404, { error: 'not found' });
  } catch (e) { console.log(e); send(500, { error: 'internal error' }); }
});
server.headersTimeout = 15000;
server.requestTimeout = 120000;
server.keepAliveTimeout = 5000;
server.maxConnections = 200;
process.on('unhandledRejection', e => console.log('unhandledRejection', e && e.message));
for (const sig of ['SIGTERM', 'SIGINT'])
  process.on(sig, () => server.close(() => process.exit(0)));
server.listen(PORT, () => { console.log('Cinema NOS Estreias on', PORT); loadFilms().catch(e => console.log('warmup', e.message)); });
