// Cinema NOS Estreias - Stremio/Nuvio/Arvio catalog addon (no dependencies, Node 18+)
// Reads the public Cinemas NOS billboard (cinemas.nos.pt/filmes) and film pages,
// caches for 6 hours, so when NOS updates posters/films the catalog follows.
// Optional env: TMDB_API_KEY - maps titles to IMDb ids (tt...) so stream/subtitle
// addons can find sources. Without it, items use nos:<id> and meta still works.
const http = require('http');
const PORT = process.env.PORT || 7000;
const NOS = 'https://www.cinemas.nos.pt';
const TTL = 6 * 60 * 60 * 1000;
let cache = { at: 0, films: [] };
let inflight = null;

const manifest = {
  id: 'org.cinema.nos.estreias', version: '0.1.4', name: 'Cinema NOS Estreias',
  description: 'Filmes em cartaz nos Cinemas NOS, atualizado automaticamente',
  resources: ['catalog', 'meta'], types: ['movie'], idPrefixes: ['tt', 'nos:'],
  catalogs: [
    { type: 'movie', id: 'cinema-nos-cartaz', name: 'Cinema NOS - Em Cartaz', extra: [{ name: 'genre', isRequired: false }] },
    { type: 'movie', id: 'cinema-nos-estreias', name: 'Cinema NOS - Estreias Recentes', extra: [{ name: 'genre', isRequired: false }] },
    { type: 'movie', id: 'cinema-nos-breve', name: 'Cinema NOS - Proximas Estreias', extra: [{ name: 'genre', isRequired: false }] },
  ],
  behaviorHints: { configurable: false },
};

const decode = s => (s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\\u0026/g, '&').replace(/\\\//g, '/').trim();
const stripTags = s => decode((s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));

async function tmdbImdb(film) {
  const key = process.env.TMDB_API_KEY;
  if (!key) return null;
  try {
    const q = encodeURIComponent(film.originalTitle || film.title);
    const yr = film.year ? `&year=${film.year}` : '';
    const r = await fetch(`https://api.themoviedb.org/3/search/movie?api_key=${key}&query=${q}${yr}&language=pt-PT`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const d = await r.json();
    const hit = (d.results || [])[0];
    if (!hit) return null;
    const r2 = await fetch(`https://api.themoviedb.org/3/movie/${hit.id}?api_key=${key}`, { signal: AbortSignal.timeout(8000) });
    if (!r2.ok) return null;
    const full = await r2.json();
    return { imdb: full.imdb_id || null,
      poster: hit.poster_path ? 'https://image.tmdb.org/t/p/w500' + hit.poster_path : null,
      background: hit.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + hit.backdrop_path : null };
  } catch (e) { return null; }
}

// Public persisted GraphQL queries used by cinemas.nos.pt itself
async function nosQuery(name) {
  const r = await fetch(`${NOS}/graphql/execute.json/cinemas/${name}`,
    { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CinemaNOSEstreias/0.1)', 'Accept-Language': 'pt-PT' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(name + ' -> ' + r.status);
  const d = await r.json();
  return (d.data && d.data.movieList && d.data.movieList.items) || [];
}
const img = o => o && o.path ? (o.path.startsWith('//') ? 'https:' + o.path : o.path) : '';
function toFilm(it, state) {
  const detail = (it.detailurl || '').replace(/\.html$/, '');
  const idM = detail.match(/-(\d+)$/);
  return {
    nosId: idM ? idM[1] : it.uuid, path: detail, state,
    title: (it.aggregatetitle || it.title || '').trim(),
    originalTitle: (it.originaltitle || '').trim(),
    description: it.synopsis ? (it.synopsis.plaintext || stripTags(it.synopsis.html)) : '',
    poster: img(it.portraitimages), background: img(it.landscapeimages),
    releaseDate: it.releasedate ? it.releasedate.slice(0, 10) : '',
    year: it.releasedate ? +it.releasedate.slice(0, 4) : undefined,
    runtime: it.duration ? it.duration + ' min' : undefined,
    genres: it.genre ? [it.genre] : undefined,
    cast: it.cast ? it.cast.split(',').map(x => x.trim()).filter(Boolean) : undefined,
    director: it.director ? it.director.split(',').map(x => x.trim()).filter(Boolean) : undefined,
    trailer: it.trailer || undefined,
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
    if (Date.now() - cache.at >= TTL && !inflight)
      refreshFilms().catch(e => console.log('refresh', e.message));
    return cache.films;
  }
  return refreshFilms();
}
function refreshFilms() {
  if (inflight) return inflight;
  inflight = doLoadFilms().finally(() => { inflight = null; });
  return inflight;
}
async function doLoadFilms() {
  const [inTheaters, soon] = await Promise.all([nosQuery('getMoviesInTheaters'), nosQuery('getMoviesSoon')]);
  const byTitle = new Map();
  for (const [items, state] of [[inTheaters, 'cartaz'], [soon, 'breve']]) {
    for (const it of items) {
      const f = toFilm(it, state);
      if (!f.title) continue;
      const base = f.title.replace(/\s*\((4DX|IMAX|VP|VO|3D|ATMOS|ScreenX|Infinity Vision|NOS XVision|XL Vision)[^)]*\)\s*/gi, '').toLowerCase();
      const key = state + '|' + base;
      if (!byTitle.has(key)) byTitle.set(key, f);
    }
  }
  const unique = [...byTitle.values()];
  await pool(unique, 8, async f => {
    const mapped = await tmdbImdb(f);
    f.id = (mapped && mapped.imdb) || ('nos:' + f.nosId);
    if (mapped && mapped.poster && !f.poster) f.poster = mapped.poster;
    if (mapped && mapped.background && !f.background) f.background = mapped.background;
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
  imdbRating: undefined, links: [{ name: 'Cinemas NOS', category: 'Cinemas NOS', url: NOS + f.path }] });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': code === 200 ? 'public, max-age=300, stale-while-revalidate=3600' : 'no-store' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS', 'Access-Control-Allow-Headers': '*' }); return res.end(); }
    if (url.pathname === '/' || url.pathname === '/health')
      return send(200, { ok: true, service: 'Cinema NOS Estreias', films: cache.films.length,
        updatedAt: cache.at ? new Date(cache.at).toISOString() : null, tmdbConfigured: Boolean(process.env.TMDB_API_KEY) });
    if (url.pathname === '/manifest.json') return send(200, manifest);
    // Nuvio appends the source genre as extra: /catalog/movie/<id>/genre=Em%20Cartaz.json
    // Accept any extra segment (genre/skip/search/...) and ignore it.
    let m = url.pathname.match(/^\/catalog\/movie\/(cinema-nos-cartaz|cinema-nos-estreias|cinema-nos-breve)(?:\/([^/]+))?\.json$/);
    if (m) {
      let films = await loadFilms();
      if (m[1] === 'cinema-nos-cartaz') films = films.filter(f => f.state === 'cartaz');
      if (m[1] === 'cinema-nos-breve') films = films.filter(f => f.state === 'breve');
      if (m[1] === 'cinema-nos-estreias') {
        const cutoff = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10);
        films = films.filter(f => f.state === 'cartaz' && f.releaseDate && f.releaseDate >= cutoff);
      }
      // Dedupe AFTER state filter: deduping first let a cartaz entry
      // swallow the same film's breve entry (and vice versa).
      const seenIds = new Set();
      films = films.filter(f => seenIds.has(f.id) ? false : seenIds.add(f.id));
      const skip = +(decodeURIComponent(m[2] || '').match(/skip=(\d+)/) || [])[1] || 0;
      return send(200, { metas: films.slice(skip, skip + 100).map(metaPreview) });
    }
    m = url.pathname.match(/^\/meta\/movie\/(.+)\.json$/);
    if (m) {
      const films = await loadFilms();
      const f = films.find(x => x.id === decodeURIComponent(m[1]));
      if (!f) return send(404, { meta: null });
      return send(200, { meta: { ...metaPreview(f), cast: f.cast, director: f.director,
        released: f.releaseDate ? f.releaseDate + 'T00:00:00.000Z' : undefined,
        trailerStreams: f.trailer ? [{ title: 'Trailer', ytId: (f.trailer.match(/[?&]v=([\w-]+)/) || [])[1] }].filter(t => t.ytId) : undefined } });
    }
    send(404, { error: 'not found' });
  } catch (e) { console.log(e); send(500, { error: String(e.message || e) }); }
});
server.listen(PORT, () => { console.log('Cinema NOS Estreias on', PORT); loadFilms().catch(e => console.log('warmup', e.message)); });
