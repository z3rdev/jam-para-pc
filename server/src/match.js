// Jam Match: compatibilidade musical entre quem está na Jam e músicas em comum.
//
// Cada extensão manda um "perfil" tirado da biblioteca do próprio Spotify (músicas curtidas e
// artistas seguidos; a Web API de Top fica bloqueada com 429 no app desktop). O servidor guarda só
// em memória, por sala, e devolve a todos apenas o que é EM COMUM: porcentagem, artistas que os dois
// curtem e músicas sugeridas. A lista completa de ninguém sai do servidor.

const enrich = require('./enrich');

const ID = /^[A-Za-z0-9]{22}$/;
const TOP_ENRICH = 40; // artistas mais fortes de cada pessoa que ganham gêneros/parecidos
const IMG = /^[a-f0-9]{40}$/;
const MAX_TRACKS = 400;
const MAX_ARTISTS = 300;
const str = (v, n) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : '');

// raw = { tracks: [[id, nome, artistaId, artista, imagemId, duraçãoMs]], artists: [[id, nome]] }
function cleanProfile(raw) {
  if (!raw || !Array.isArray(raw.tracks) || !Array.isArray(raw.artists)) return null;
  const tracks = new Map();
  for (const t of raw.tracks.slice(0, MAX_TRACKS)) {
    if (!Array.isArray(t) || !ID.test(t[0]) || tracks.has(t[0])) continue;
    tracks.set(t[0], {
      id: t[0],
      name: str(t[1], 120) || 'Música',
      artistId: ID.test(t[2]) ? t[2] : '',
      artist: str(t[3], 80),
      img: IMG.test(t[4]) ? t[4] : '',
      dur: Number.isFinite(+t[5]) && +t[5] > 0 ? Math.round(+t[5]) : 0,
    });
  }
  const followed = new Map();
  for (const a of raw.artists.slice(0, MAX_ARTISTS)) if (Array.isArray(a) && ID.test(a[0])) followed.set(a[0], str(a[1], 80));
  // Peso de cada artista: quantas músicas curtidas dele (+3 se a pessoa segue).
  const weight = new Map();
  const names = new Map(followed);
  for (const t of tracks.values()) {
    if (!t.artistId) continue;
    weight.set(t.artistId, (weight.get(t.artistId) || 0) + 1);
    if (!names.has(t.artistId) && t.artist) names.set(t.artistId, t.artist);
  }
  for (const id of followed.keys()) weight.set(id, (weight.get(id) || 0) + 3);
  // Artistas que "contam": seguidos ou com 2+ curtidas (quem curtiu pouco: todos os curtidos).
  const strong = [...weight].filter(([, w]) => w >= 2).map(([id]) => id);
  const artists = new Set(strong.length >= 5 ? strong : weight.keys());
  if (!tracks.size && !artists.size) return null;
  const top = [...weight].sort((a, b) => b[1] - a[1]).slice(0, TOP_ENRICH).map(([id]) => id);
  return { tracks, artists, weight, names, top };
}

// Gêneros (com peso) e conjunto de artistas parecidos de uma pessoa, a partir do cache.
// onReady: chamado quando chegar informação nova de algum artista (para recalcular).
function taste(p, onReady) {
  const genres = new Map();
  const similar = new Set();
  let known = 0;
  for (const id of p.top) {
    const info = enrich.get(p.names.get(id) || '', onReady);
    if (!info) continue;
    known++;
    const w = p.weight.get(id) || 1;
    for (const g of info.genres) genres.set(g, (genres.get(g) || 0) + w);
    for (const s of info.similar) similar.add(s);
  }
  const topGenres = new Set([...genres].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([g]) => g));
  const topNames = new Set(p.top.map((id) => enrich.norm(p.names.get(id) || '')).filter(Boolean));
  return { genres, topGenres, similar, topNames, known };
}

// Sobreposição normalizada: 1 = iguais, 0 = nada em comum.
function overlap(a, b) {
  if (!a.size || !b.size) return { n: 0, v: 0, common: [] };
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  const common = [];
  for (const x of small) if (big.has(x)) common.push(x);
  return { n: common.length, v: common.length / Math.sqrt(a.size * b.size), common };
}

function pairScore(pa, pb, ta, tb) {
  const art = overlap(pa.artists, pb.artists);
  const tr = overlap(new Set(pa.tracks.keys()), new Set(pb.tracks.keys()));
  let raw = 0.65 * art.v + 0.35 * tr.v;
  let genres = [];
  let near = [];
  // Com gêneros/parecidos conhecidos: gostos parecidos sem artistas iguais deixam de dar 0%.
  if (ta && tb && ta.known && tb.known) {
    const gen = overlap(ta.topGenres, tb.topGenres);
    genres = gen.common.sort((x, y) => ta.genres.get(y) + tb.genres.get(y) - (ta.genres.get(x) + tb.genres.get(x))).slice(0, 3);
    const nearA = [...ta.topNames].filter((n) => tb.similar.has(n) && !tb.topNames.has(n));
    const nearB = [...tb.topNames].filter((n) => ta.similar.has(n) && !ta.topNames.has(n));
    const sim = (nearA.length + nearB.length) / Math.max(1, ta.topNames.size + tb.topNames.size);
    const nameOf = (p, n) => [...p.names.values()].find((x) => enrich.norm(x) === n) || n;
    near = [...nearA.map((n) => nameOf(pa, n)), ...nearB.map((n) => nameOf(pb, n))].slice(0, 4);
    // Gênero igual é comum entre amigos: pesa pouco. Artistas parecidos pesam um pouco mais.
    raw = 0.55 * art.v + 0.29 * tr.v + 0.06 * gen.v + 0.1 * Math.min(1, sim * 2);
  }
  // Bibliotecas grandes quase nunca passam de 10% de sobreposição: a curva espalha de 0 a 100.
  const pct = Math.round(100 * (1 - Math.exp(-12 * raw)));
  const artists = art.common
    .sort((x, y) => pa.weight.get(y) + pb.weight.get(y) - (pa.weight.get(x) + pb.weight.get(x)))
    .slice(0, 6)
    .map((id) => pa.names.get(id) || pb.names.get(id) || '')
    .filter(Boolean);
  return { pct, artists, artistIds: art.common, tracks: tr.n, genres, near };
}

const toItem = (t) => ({
  uri: `spotify:track:${t.id}`,
  name: t.name,
  artists: t.artist,
  image: t.img ? `https://i.scdn.co/image/${t.img}` : '',
  durationMs: t.dur,
});

// people = [{ uid, name, profile }]; skip = uris que já estão na fila/tocando.
function compute(people, skip = new Set(), onReady) {
  const tastes = new Map(people.map((p) => [p.uid, taste(p.profile, onReady)]));
  const pairs = [];
  const sharedArtists = new Map(); // artistaId -> nº de pares que têm em comum
  for (let i = 0; i < people.length; i++) {
    for (let j = i + 1; j < people.length; j++) {
      const s = pairScore(people[i].profile, people[j].profile, tastes.get(people[i].uid), tastes.get(people[j].uid));
      pairs.push({ a: people[i].uid, b: people[j].uid, pct: s.pct, artists: s.artists, tracks: s.tracks, genres: s.genres, near: s.near });
      for (const id of s.artistIds) sharedArtists.set(id, (sharedArtists.get(id) || 0) + 1);
    }
  }
  // 1º: músicas que 2+ pessoas curtem.
  const count = new Map(); // trackId -> { t, who: [nomes] }
  for (const p of people) {
    for (const t of p.profile.tracks.values()) {
      const c = count.get(t.id) || { t, who: [] };
      c.who.push(p.name);
      count.set(t.id, c);
    }
  }
  const suggestions = [];
  const used = new Set();
  const common = [...count.values()].filter((c) => c.who.length >= 2).sort((x, y) => y.who.length - x.who.length);
  for (const c of common) {
    if (suggestions.length >= 20) break;
    if (skip.has(`spotify:track:${c.t.id}`)) continue;
    used.add(c.t.id);
    suggestions.push({ ...toItem(c.t), likedBy: c.who.slice(0, 6), reason: 'curtida por' });
  }
  // 2º: músicas de artistas em comum que só uma pessoa curtiu (até 2 por artista).
  const byArtist = [...sharedArtists].sort((x, y) => y[1] - x[1]).map(([id]) => id);
  for (const aid of byArtist) {
    if (suggestions.length >= 20) break;
    let n = 0;
    for (const c of count.values()) {
      if (n >= 2 || suggestions.length >= 20) break;
      if (c.t.artistId !== aid || used.has(c.t.id) || skip.has(`spotify:track:${c.t.id}`)) continue;
      used.add(c.t.id);
      n++;
      suggestions.push({ ...toItem(c.t), likedBy: c.who.slice(0, 6), reason: 'artista em comum' });
    }
  }
  const roomPct = pairs.length ? Math.round(pairs.reduce((s, p) => s + p.pct, 0) / pairs.length) : null;
  // Gêneros da Jam: os que aparecem no gosto de 2+ pessoas (o de uma pessoa só não sai daqui).
  const gcount = new Map();
  for (const t of tastes.values()) for (const g of t.topGenres) gcount.set(g, (gcount.get(g) || 0) + 1);
  const roomGenres = [...gcount].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([g]) => g);
  return { participants: people.map((p) => p.uid), pairs, suggestions, roomPct, roomGenres };
}

module.exports = { cleanProfile, compute, pairScore };
