// Gêneros e artistas parecidos para o Jam Match, de APIs gratuitas e sem chave, com cache no banco.
//
// Cadeia (a primeira que responder com dado vence):
//   artistas parecidos: Deezer /artist/:id/related  ->  ListenBrainz (via ID do MusicBrainz)
//   gêneros:            Deezer (gênero dos álbuns)  ->  TheAudioDB (chave pública de teste)  ->  MusicBrainz
// Só vai para fora o NOME do artista, nunca nada sobre as pessoas.
// Cada artista é consultado uma vez e fica 30 dias no cache (jam_artist_cache), mesmo quando não acha nada.
const db = require('./db');

const UA = 'JamPC/1.0'; // o MusicBrainz exige um User-Agent identificando o app
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 3 * 24 * 60 * 60 * 1000; // falha de rede: tenta de novo em 3 dias
const ENABLED = process.env.JAM_ENRICH !== '0';

const mem = new Map(); // nome normalizado -> { genres: [], similar: [], at }
const queue = [];
const queued = new Set();
const waiters = new Map(); // nome -> [callbacks]
let running = false;

const norm = (s) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' e ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

// Deezer manda gêneros em português; os do TheAudioDB/MusicBrainz vêm em inglês.
const GENRE_PT = {
  'hip-hop': 'Rap/Hip Hop', 'hip hop': 'Rap/Hip Hop', rap: 'Rap/Hip Hop', 'r&b': 'R&B', rnb: 'R&B', electronic: 'Electro', dance: 'Dance',
  rock: 'Rock', pop: 'Pop', country: 'Country', jazz: 'Jazz', blues: 'Blues', metal: 'Metal', 'heavy metal': 'Metal', reggae: 'Reggae',
  latin: 'Latina', classical: 'Clássica', soul: 'Soul & Funk', funk: 'Soul & Funk', folk: 'Folk', punk: 'Punk', alternative: 'Alternativo',
  'alternative rock': 'Alternativo', indie: 'Alternativo', 'new wave': 'New Wave', 'post-punk': 'Post-punk', sertanejo: 'Sertanejo',
  samba: 'Samba/Pagode', pagode: 'Samba/Pagode', mpb: 'MPB', forro: 'Axé/Forró', 'forró': 'Axé/Forró', axe: 'Axé/Forró', gospel: 'Música Religiosa',
  'funk carioca': 'Rap/Funk Brasileiro', 'brazilian funk': 'Rap/Funk Brasileiro', reggaeton: 'Reggaeton', 'bossa nova': 'MPB',
};
const genrePt = (g) => GENRE_PT[String(g || '').toLowerCase().trim()] || String(g || '').trim();

let fetcher = async (url) => {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (r.status === 429 || r.status === 503) throw Object.assign(new Error('limite'), { retry: true });
  if (!r.ok) return null;
  return r.json();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastMb = 0;
async function mbGet(url) {
  // MusicBrainz e ListenBrainz: no máximo 1 consulta por segundo.
  const wait = lastMb + 1100 - Date.now();
  if (wait > 0) await sleep(wait);
  lastMb = Date.now();
  return fetcher(url);
}

// ---------- fontes ----------
let deezerGenres = null; // id -> nome
async function fromDeezer(name) {
  const s = await fetcher(`https://api.deezer.com/search/artist?q=${encodeURIComponent(name)}&limit=5`);
  const list = (s && s.data) || [];
  const hit = list.find((a) => norm(a.name) === norm(name)) || null;
  if (!hit) return null;
  const out = { genres: [], similar: [] };
  const rel = await fetcher(`https://api.deezer.com/artist/${hit.id}/related?limit=20`);
  out.similar = ((rel && rel.data) || []).map((a) => a.name).filter(Boolean);
  const albums = await fetcher(`https://api.deezer.com/artist/${hit.id}/albums?limit=10`);
  if (!deezerGenres) {
    const g = await fetcher('https://api.deezer.com/genre');
    deezerGenres = new Map(((g && g.data) || []).map((x) => [x.id, x.name]));
  }
  const count = new Map();
  for (const al of (albums && albums.data) || []) {
    const n = deezerGenres.get(al.genre_id);
    if (n && al.genre_id > 0) count.set(n, (count.get(n) || 0) + 1);
  }
  out.genres = [...count].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n);
  return out;
}

async function fromAudioDb(name) {
  const s = await fetcher(`https://www.theaudiodb.com/api/v1/json/123/search.php?s=${encodeURIComponent(name)}`);
  const a = s && s.artists && s.artists.find((x) => norm(x.strArtist) === norm(name));
  if (!a) return [];
  return [...new Set([a.strGenre, a.strStyle].filter(Boolean).map(genrePt))].slice(0, 3);
}

async function mbArtist(name) {
  const q = encodeURIComponent(`artist:"${name}"`);
  const s = await mbGet(`https://musicbrainz.org/ws/2/artist?query=${q}&fmt=json&limit=3`);
  const a = s && s.artists && s.artists.find((x) => x.score >= 95 && norm(x.name) === norm(name));
  return a || null;
}

async function fromListenBrainz(mbid) {
  const alg = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';
  const r = await mbGet(`https://labs.api.listenbrainz.org/similar-artists/json?artist_mbids=${mbid}&algorithm=${alg}`);
  return Array.isArray(r) ? r.slice(0, 20).map((x) => x.name).filter(Boolean) : [];
}

async function fromMusicBrainzGenres(mbid) {
  const r = await mbGet(`https://musicbrainz.org/ws/2/artist/${mbid}?inc=genres&fmt=json`);
  return ((r && r.genres) || []).sort((a, b) => b.count - a.count).slice(0, 3).map((g) => genrePt(g.name));
}

async function lookup(name) {
  let info = { genres: [], similar: [] };
  try {
    info = (await fromDeezer(name)) || info;
  } catch (e) {
    if (e.retry) throw e;
  }
  if (!info.genres.length) {
    try {
      info.genres = await fromAudioDb(name);
    } catch {}
  }
  if (!info.similar.length || !info.genres.length) {
    try {
      const mb = await mbArtist(name);
      if (mb) {
        if (!info.similar.length) info.similar = await fromListenBrainz(mb.id).catch(() => []);
        if (!info.genres.length) info.genres = await fromMusicBrainzGenres(mb.id).catch(() => []);
      }
    } catch {}
  }
  return info;
}

// ---------- fila ----------
async function run() {
  if (running) return;
  running = true;
  while (queue.length) {
    const name = queue.shift();
    const key = norm(name);
    let info;
    let ttl = TTL_MS;
    try {
      info = await lookup(name);
    } catch {
      info = { genres: [], similar: [] };
      ttl = MISS_TTL_MS;
      await sleep(5000); // limite da API: respira antes da próxima
    }
    const rec = { genres: info.genres, similar: info.similar.map(norm), at: Date.now() - (TTL_MS - ttl) };
    mem.set(key, rec);
    queued.delete(key);
    db.saveArtistInfo(key, rec).catch(() => {});
    for (const cb of waiters.get(key) || []) cb();
    waiters.delete(key);
    await sleep(200); // Deezer: ~50 consultas a cada 5 s; 3 por artista
  }
  running = false;
}

// Devolve o que já se sabe (ou null) e, se faltar, põe na fila; `onReady` é chamado quando chegar.
function get(name, onReady) {
  const key = norm(name);
  if (!key) return null;
  const rec = mem.get(key);
  if (rec && Date.now() - rec.at < TTL_MS) return rec;
  if (!ENABLED) return rec || null;
  if (onReady) waiters.set(key, [...(waiters.get(key) || []), onReady]);
  if (!queued.has(key)) {
    queued.add(key);
    queue.push(name);
    run();
  }
  return rec || null;
}

async function init() {
  for (const r of await db.loadArtistInfo()) mem.set(r.key, r.data);
  if (mem.size) console.log(`[match] ${mem.size} artista(s) no cache de gêneros/parecidos`);
}

// Testes: troca as chamadas de rede por uma função falsa.
function setFetcherForTest(fn) {
  fetcher = fn;
  lastMb = 0;
}
const pending = () => queue.length + (running ? 1 : 0);

module.exports = { init, get, norm, setFetcherForTest, pending };
