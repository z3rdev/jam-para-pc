// Lógica de uma sala de Jam. O servidor é a fonte da verdade:
// a posição da música é descrita como (positionMs no instante `at` do relógio do servidor),
// e cada cliente calcula onde deveria estar usando o relógio do servidor sincronizado.
const crypto = require('crypto');

const LEAD_MS = Number(process.env.TRACK_START_LEAD_MS) || 1200;
const MAX_QUEUE = 500;

function now() {
  return Date.now();
}

function newId() {
  return crypto.randomBytes(6).toString('hex');
}

// Permissões dos convidados (anfitrião e co-anfitriões podem tudo). Pausar é sempre liberado.
const PERMS = {
  control: true, // tocar, pular, voltar, arrastar a música e escolher o que toca
  add: true, // adicionar músicas à fila
  reorder: true, // mudar a ordem da fila
  remove: true, // remover músicas dos outros (as próprias sempre pode)
  chat: true, // mandar mensagens
};

// Serviço de música da sala: cada sala é de um só, escolhido por quem cria, e só aceita músicas dele.
const SERVICES = {
  spotify: { name: 'Spotify', uri: /^spotify:(track|episode):[A-Za-z0-9]{10,40}$/ },
  ytmusic: { name: 'YouTube Music', uri: /^ytmusic:track:[A-Za-z0-9_-]{11}$/ },
};
// Extensões antigas não mandam o serviço: são todas do Spotify.
const cleanService = (s) => (Object.hasOwn(SERVICES, s) ? s : 'spotify');

function cleanItem(raw, addedBy, addedByUid, service = 'spotify') {
  if (!raw || typeof raw.uri !== 'string') return null;
  if (!SERVICES[service].uri.test(raw.uri)) return null;
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
  const dur = Number(raw.durationMs);
  return {
    id: newId(),
    uri: raw.uri,
    name: str(raw.name, 300) || raw.uri,
    artists: str(raw.artists, 300),
    image: /^https:\/\//.test(raw.image || '') ? str(raw.image, 500) : '',
    durationMs: Number.isFinite(dur) && dur > 0 ? Math.round(dur) : 0,
    addedBy: str(addedBy, 60),
    addedByUid: str(addedByUid, 64),
  };
}

class Room {
  constructor(code, hostUid, hooks = {}, service = 'spotify') {
    this.code = code;
    this.service = cleanService(service);
    this.hostUid = hostUid;
    this.hooks = hooks; // { onChange(room), onPlay(room, item) }
    this.settings = { guestsControl: true, autoplay: true, perms: { ...PERMS } };
    this.cohosts = []; // uids com os mesmos poderes de controle do anfitrião
    this.members = new Map(); // uid -> { uid, name, ws, drift, lastSeen }
    this.queue = [];
    this.history = [];
    this.playback = { item: null, playing: false, positionMs: 0, at: now() };
    this.endTimer = null;
    this.version = 0;
    // Jam salva: código fixo, não expira; o dono liga e desliga. null = Jam comum (some depois de 6h vazia).
    this.saved = null; // { name, ownerUid }
    this.active = true;
    this.chat = []; // últimas mensagens (o banco guarda todas)
    // Fila vazia com recomendações ligadas: as próximas que o Spotify do PC que escolhe a recomendação
    // vai tocar (só para mostrar; quem decide continua sendo o Spotify dele). Não vai para o banco.
    this.upNext = { forUri: null, items: [] };
  }

  clean(raw, addedBy, addedByUid) {
    return cleanItem(raw, addedBy, addedByUid, this.service);
  }
  get recLabel() {
    return `Recomendação do ${SERVICES[this.service].name}`;
  }

  // ---------- chat ----------
  addChat(uid, name, text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!t) return null;
    const msg = { id: newId(), uid, name: String(name || '').slice(0, 40), text: t, at: now() };
    this.chat.push(msg);
    if (this.chat.length > 100) this.chat.shift();
    return msg;
  }

  // ---------- estado ----------
  positionAt(t = now()) {
    const p = this.playback;
    if (!p.item) return 0;
    const dur = p.item.durationMs || Infinity;
    if (!p.playing) return Math.min(p.positionMs, dur);
    return Math.min(dur, Math.max(0, p.positionMs + (t - p.at)));
  }

  snapshot() {
    return {
      code: this.code,
      service: this.service,
      hostUid: this.hostUid,
      settings: this.settings,
      cohosts: this.cohosts,
      saved: this.saved,
      active: this.active,
      version: this.version,
      members: [...this.members.values()].map((m) => ({
        uid: m.uid,
        name: m.name,
        drift: m.drift,
        online: !!m.ws,
        device: m.device || null,
        synced: !!m.synced,
        ad: !!m.ad, // ouvindo um anúncio (YouTube Music sem Premium)
        ver: m.ver || null,
        verified: !!m.verified, // tem conta: nome fixo e único
        av: m.av || null, // versão da foto de perfil (GET /avatar/<uid>?v=)
      })),
      playback: this.playback,
      queue: this.queue,
      upNext: this.upNextItems(),
      history: this.history.slice(-30),
      serverTime: now(),
    };
  }

  persistable() {
    return {
      service: this.service,
      settings: this.settings,
      cohosts: this.cohosts,
      saved: this.saved,
      active: this.active,
      queue: this.queue,
      history: this.history.slice(-50),
      playback: { ...this.playback, positionMs: this.positionAt(), at: now(), playing: false },
    };
  }

  restore(state) {
    if (!state) return;
    this.service = cleanService(state.service);
    const st = state.settings || {};
    // Salas antigas só tinham guestsControl: vira a permissão "control" (e "reorder").
    const legacy = typeof st.guestsControl === 'boolean' ? { control: st.guestsControl, reorder: st.guestsControl } : {};
    this.settings = { guestsControl: true, autoplay: true, ...st, perms: { ...PERMS, ...legacy, ...(st.perms || {}) } };
    this.settings.guestsControl = this.settings.perms.control;
    this.cohosts = Array.isArray(state.cohosts) ? state.cohosts.filter((u) => typeof u === 'string') : [];
    this.saved = state.saved && state.saved.ownerUid ? state.saved : null;
    this.active = state.active !== false;
    const uniq = (list) => list.filter((x, i) => x && list.findIndex((y) => y && y.uri === x.uri) === i);
    this.queue = Array.isArray(state.queue) ? uniq(state.queue) : []; // fila sem repetidas
    // histórico: fica a vez mais recente de cada música
    this.history = Array.isArray(state.history) ? uniq(state.history.slice().reverse()).reverse() : [];
    if (state.playback && state.playback.item) this.playback = { ...state.playback, playing: false, at: now() };
  }

  changed() {
    this.version++;
    this.scheduleEnd();
    if (this.hooks.onChange) this.hooks.onChange(this);
  }

  // ---------- fim da faixa automático ----------
  scheduleEnd() {
    clearTimeout(this.endTimer);
    this.endTimer = null;
    const p = this.playback;
    if (!p.item || !p.playing || !p.item.durationMs) return;
    const remaining = p.item.durationMs - this.positionAt();
    this.endTimer = setTimeout(() => this.next('auto'), Math.max(0, remaining) + 150);
  }

  // ---------- permissões ----------
  isCohost(uid) {
    return uid === this.hostUid || this.cohosts.includes(uid);
  }
  can(uid, perm) {
    return this.isCohost(uid) || !!this.settings.perms[perm];
  }
  canControl(uid) {
    return this.can(uid, 'control');
  }
  setPerms(p) {
    for (const k of Object.keys(PERMS)) if (typeof p[k] === 'boolean') this.settings.perms[k] = p[k];
    this.settings.guestsControl = this.settings.perms.control; // para extensões antigas
  }
  setCohost(uid, on) {
    this.cohosts = this.cohosts.filter((u) => u !== uid);
    if (on && uid !== this.hostUid) this.cohosts.push(uid);
  }

  // ---------- comandos de reprodução ----------
  startItem(item, at = null) {
    if (this.playback.item) {
      // Histórico sem repetidas: a música volta para o topo em vez de aparecer duas vezes.
      const uri = this.playback.item.uri;
      this.history = this.history.filter((h) => h.uri !== uri);
      this.history.push(this.playback.item);
      if (this.history.length > 50) this.history.shift();
    }
    // Começa um pouco no futuro para todos os PCs carregarem a faixa e iniciarem juntos.
    // Troca manual: começa um pouco no futuro (todos carregam e iniciam juntos).
    // Troca automática no fim da faixa: `at` = instante em que a anterior acabou, sem espera —
    // a extensão já carregou a próxima nesse momento, então ninguém precisa pausar.
    this.playback = { item, playing: !!item, positionMs: 0, at: at != null ? at : now() + LEAD_MS };
    if (item && this.hooks.onPlay) this.hooks.onPlay(this, item);
    this.changed();
  }

  // `by` = { uid, name } de quem apertou, para os outros verem quem pausou/voltou.
  // hint = { pos, at }: quando a pessoa apertou play/pause no próprio Spotify, o PC dela já
  // tocou/parou naquele instante. Usar a posição e o horário exatos dela (em vez da hora em que a
  // mensagem chegou) deixa quem apertou sem correção nenhuma e todos os outros parados no mesmo ponto.
  validHint(hint, refPos) {
    if (!hint) return null;
    const pos = Number(hint.pos);
    const at = Number(hint.at);
    if (!Number.isFinite(pos) || !Number.isFinite(at) || pos < 0) return null;
    if (Math.abs(at - now()) > 3000 || Math.abs(pos - refPos) > 3000) return null;
    const dur = this.playback.item && this.playback.item.durationMs;
    return { pos: dur ? Math.min(pos, dur - 500) : pos, at };
  }

  play(by = null, hint = null) {
    const p = this.playback;
    if (!p.item) return this.next('play');
    if (p.playing) return;
    // Parada no fim da faixa (a fila tinha acabado): vai para a próxima, ou recomeça se não houver.
    if (p.item.durationMs && p.positionMs >= p.item.durationMs - 1000) {
      if (this.queue.length) return this.next('play');
      this.playback = { ...p, playing: true, positionMs: 0, at: now() + 300, by };
      return this.changed();
    }
    const h = this.validHint(hint, p.positionMs);
    // Sem dica (botão da Jam): agenda 300 ms no futuro para todos começarem juntos.
    this.playback = h ? { ...p, playing: true, positionMs: h.pos, at: h.at, by } : { ...p, playing: true, positionMs: p.positionMs, at: now() + 300, by };
    this.changed();
  }

  pause(by = null, hint = null) {
    const p = this.playback;
    if (!p.item || !p.playing) return;
    const h = this.validHint(hint, this.positionAt());
    this.playback = { ...p, playing: false, positionMs: h ? h.pos : this.positionAt(), at: now(), by };
    this.changed();
  }

  seek(ms) {
    const p = this.playback;
    if (!p.item) return;
    let pos = Math.max(0, Number(ms) || 0);
    if (p.item.durationMs) pos = Math.min(pos, p.item.durationMs - 500);
    this.playback = { ...p, positionMs: pos, at: now() + (p.playing ? 250 : 0) };
    this.changed();
  }

  next(reason) {
    const p0 = this.playback;
    const endAt = p0.item && p0.playing && p0.item.durationMs ? p0.at + (p0.item.durationMs - p0.positionMs) : null;
    let item = this.queue.shift() || null;
    // Fila vazia e alguém apertou Próxima: toca a primeira de "A seguir" (a prévia das recomendações
    // do Spotify). No fim natural da faixa quem emenda continua sendo o Spotify do PC que escolhe.
    if (!item && reason !== 'auto') {
      const rec = this.upNextItems()[0];
      if (rec) item = { ...rec, id: newId() };
    }
    if (!item) {
      // Fila acabou: para no fim da faixa atual.
      if (this.playback.item) {
        this.playback = { ...this.playback, playing: false, positionMs: this.positionAt(), at: now() };
        this.changed();
      }
      return;
    }
    this.startItem(item, reason === 'auto' && endAt != null ? Math.min(endAt, now()) : null);
  }

  // A fila acabou e o Spotify de um PC emendou uma recomendação: ela vira a música da Jam.
  // hint = { pos, at }: onde aquele PC já está tocando, para os outros entrarem no mesmo ponto.
  autoplay(raw, hint, playing) {
    if (this.settings.autoplay === false || this.queue.length) return false;
    const p = this.playback;
    if (!p.item || !p.item.durationMs) return false;
    const pos = p.playing ? this.positionAt() : p.positionMs;
    if (pos < p.item.durationMs - 3000) return false; // só vale no fim da faixa
    if (!p.playing && now() - p.at > 20000) return false; // parou faz tempo: alguém teria escolhido
    const item = this.clean(raw, this.recLabel, '');
    if (!item || item.uri === p.item.uri) return false;
    item.auto = true;
    const hp = Number(hint && hint.pos);
    const ha = Number(hint && hint.at);
    const ok = playing && Number.isFinite(hp) && Number.isFinite(ha) && hp >= 0 && hp < 30000 && Math.abs(ha - now()) <= 3000;
    this.startItem(item, ok ? ha - hp : null);
    return true;
  }

  // Prévia das recomendações: vale só para a música que está tocando, com a fila vazia.
  upNextItems() {
    const cur = this.playback.item && this.playback.item.uri;
    if (this.settings.autoplay === false || this.queue.length || !cur || this.upNext.forUri !== cur) return [];
    return this.upNext.items;
  }

  setUpNext(raw, forUri) {
    const cur = this.playback.item && this.playback.item.uri;
    if (!cur || forUri !== cur || !Array.isArray(raw)) return false;
    const seen = new Set([cur]);
    const items = [];
    for (const r of raw.slice(0, 10)) {
      const it = this.clean(r, this.recLabel, '');
      if (!it || seen.has(it.uri)) continue;
      seen.add(it.uri);
      it.auto = true;
      items.push(it);
      if (items.length >= 5) break;
    }
    const sig = (u) => u.forUri + '|' + u.items.map((i) => i.uri).join(',');
    const next = { forUri: cur, items };
    if (sig(next) === sig(this.upNext)) return false;
    this.upNext = next;
    this.changed();
    return true;
  }

  prev() {
    // Se passou de 4s, volta ao começo; senão toca a anterior do histórico.
    if (this.positionAt() > 4000 || this.history.length === 0) return this.seek(0);
    const prev = this.history.pop();
    if (this.playback.item) this.queue.unshift(this.playback.item);
    this.playback.item = null; // evita duplicar no histórico
    this.startItem(prev);
  }

  // Alguém escolheu uma música no próprio Spotify: vira a música da Jam numa troca só. Antes eram dois
  // comandos (adicionar na fila + pular) e o estado do meio, ainda com a música anterior, fazia o PC dessa
  // pessoa recarregar a anterior: ficava sem som e a escolhida entrava atrasada.
  // hint = { pos, at }: onde o PC dela já está tocando. A sala começa nesse ponto: o som dela não corta
  // e os outros entram junto, no mesmo ponto.
  pick(raw, by, hint) {
    const item = this.clean(raw, (by && by.name) || '', (by && by.uid) || '');
    if (!item) return false;
    if (this.playback.item && this.playback.item.uri === item.uri) return false;
    this.queue = this.queue.filter((q) => q.uri !== item.uri);
    const hp = Number(hint && hint.pos);
    const ha = Number(hint && hint.at);
    const ok = Number.isFinite(hp) && Number.isFinite(ha) && hp >= 0 && hp < 30000 && Math.abs(ha - now()) <= 3000;
    this.startItem(item, ok ? ha - hp : null);
    return true;
  }

  playNow(id) {
    const idx = this.queue.findIndex((q) => q.id === id);
    if (idx < 0) return;
    const [item] = this.queue.splice(idx, 1);
    this.startItem(item);
  }

  // Toca de novo uma música do histórico (botão de play no Histórico). Vira "adicionada por" quem apertou.
  playHistory(id, by) {
    const idx = this.history.findIndex((h) => h.id === id);
    if (idx < 0) return false;
    const [old] = this.history.splice(idx, 1);
    const item = { ...old, id: newId(), addedBy: (by && by.name) || old.addedBy, addedByUid: (by && by.uid) || old.addedByUid };
    this.queue = this.queue.filter((q) => q.uri !== item.uri); // se também estava na fila, não toca duas vezes
    this.startItem(item);
    return true;
  }

  // ---------- fila ----------
  add(raw, addedBy, { playNext = false, uid = '' } = {}) {
    if (this.queue.length >= MAX_QUEUE) return null;
    const item = this.clean(raw, addedBy, uid);
    if (!item) return null;
    if (this.queue.some((q) => q.uri === item.uri)) return null; // já está na fila
    if (playNext) {
      // "Tocar a seguir": entra depois das outras que também foram "a seguir" (quem pediu antes toca
      // antes) e um lote de várias músicas mantém a ordem dele.
      item.next = true;
      let last = -1;
      this.queue.forEach((q, i) => q.next && (last = i));
      this.queue.splice(last + 1, 0, item);
    } else this.queue.push(item);
    // Se nada está tocando, começa já.
    if (!this.playback.item) this.next();
    else this.changed();
    return item;
  }

  remove(id, uid = null) {
    const before = this.queue.length;
    // uid: só remove se tiver permissão ou se foi essa pessoa que adicionou
    this.queue = this.queue.filter((q) => q.id !== id || (uid && !this.can(uid, 'remove') && q.addedByUid !== uid));
    if (this.queue.length !== before) this.changed();
  }

  move(id, to) {
    const idx = this.queue.findIndex((q) => q.id === id);
    if (idx < 0) return;
    const [item] = this.queue.splice(idx, 1);
    delete item.next; // mudou de lugar à mão: a ordem escolhida vale
    const dest = Math.max(0, Math.min(this.queue.length, Number(to) || 0));
    this.queue.splice(dest, 0, item);
    this.changed();
  }

  // O cliente informa a duração real quando a faixa veio sem metadado. Só completa o que falta:
  // uma duração já conhecida não muda (senão alguém encurtava a música de todo mundo).
  setDuration(uri, ms) {
    const p = this.playback;
    const d = Math.round(Number(ms));
    if (!p.item || p.item.uri !== uri || !Number.isFinite(d) || d < 1000 || d > 6 * 60 * 60 * 1000) return;
    // YouTube Music: a fila traz a duração arredondada em segundos; o player manda a exata, uma vez só.
    const refine = this.service === 'ytmusic' && p.item.durationMs && !p.item.durExact && Math.abs(p.item.durationMs - d) <= 2000;
    if (p.item.durationMs && !refine) return;
    if (refine) p.item.durExact = true;
    p.item.durationMs = d;
    this.changed();
  }

  setMeta(uri, meta) {
    const p = this.playback;
    if (!p.item || p.item.uri !== uri || !meta) return;
    const c = this.clean({ uri, ...meta }, p.item.addedBy, p.item.addedByUid);
    if (!c) return;
    let dirty = false;
    for (const k of ['name', 'artists', 'image']) {
      if (c[k] && (!p.item[k] || p.item[k] === uri)) {
        p.item[k] = c[k];
        dirty = true;
      }
    }
    if (dirty) this.changed();
  }

  destroy() {
    clearTimeout(this.endTimer);
  }
}

module.exports = { Room, cleanItem, cleanService, SERVICES, LEAD_MS, PERMS };
