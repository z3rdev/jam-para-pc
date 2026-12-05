require('dotenv').config();
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const db = require('./db');
const { Room } = require('./room');
const fs = require('fs');
const path = require('path');
const { versions, renderInvite, renderHome, ASSETS, ASSETS_DIR, MANIFEST, EXT_FILE, extensionAvailable, INSTALLER_FILE, installerAvailable } = require('./invite');

const PORT = Number(process.env.PORT) || 8787;
const HOST = (process.env.HOST || '').trim() || undefined; // ex.: 127.0.0.1 atrás do Caddy
const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // sala vazia some depois de 6h
const HOST_HANDOFF_MS = 60 * 1000; // host offline por 60s passa o controle

const rooms = new Map(); // code -> Room
const persistTimers = new Map();

// ---------- helpers ----------
function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (const b of crypto.randomBytes(6)) code += alphabet[b % alphabet.length];
  } while (rooms.has(code));
  return code;
}

function send(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcast(room, msg) {
  const data = JSON.stringify(msg);
  for (const m of room.members.values()) if (m.ws && m.ws.readyState === 1) m.ws.send(data);
}

function schedulePersist(room) {
  clearTimeout(persistTimers.get(room.code));
  persistTimers.set(
    room.code,
    setTimeout(() => {
      db.saveRoom(room.code, room.hostUid, room.persistable()).catch((e) => console.error('[db] saveRoom', e.message));
    }, 1000)
  );
}

const hooks = {
  onChange(room) {
    broadcast(room, { t: 'state', state: room.snapshot() });
    schedulePersist(room);
  },
  onPlay(room, item) {
    db.logPlay(room.code, item).catch((e) => console.error('[db] logPlay', e.message));
  },
};

function getRoom(code) {
  return rooms.get(String(code || '').toUpperCase().trim());
}

// ---------- HTTP (health, convite, download da extensão) ----------
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, time: Date.now(), versions: versions() }));
  }
  if (url === '/version') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify(versions()));
  }
  const base = `${String(req.headers['x-forwarded-proto'] || 'https').split(',')[0]}://${req.headers['x-forwarded-host'] || req.headers.host || ''}`;
  if (ASSETS[url]) {
    const [file, type] = ASSETS[url];
    res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=604800' });
    return fs.createReadStream(path.join(ASSETS_DIR, file)).pipe(res);
  }
  if (url === '/site.webmanifest') {
    res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'public, max-age=86400' });
    return res.end(MANIFEST);
  }
  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(renderHome(base));
  }
  const inv = url.match(/^\/j\/([A-Za-z0-9]{4,12})\/?$/);
  if (inv) {
    const code = inv[1].toUpperCase();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(renderInvite(code, getRoom(code), base));
  }
  if ((url === '/download' || url === '/Jam-para-PC.exe') && installerAvailable()) {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="Jam-para-PC.exe"',
      'content-length': fs.statSync(INSTALLER_FILE).size,
      'cache-control': 'no-cache',
    });
    return fs.createReadStream(INSTALLER_FILE).pipe(res);
  }
  if (url === '/jam.js' && extensionAvailable()) {
    res.writeHead(200, {
      'content-type': 'text/javascript; charset=utf-8',
      'content-disposition': 'attachment; filename="jam.js"',
      'cache-control': 'no-cache',
    });
    return fs.createReadStream(EXT_FILE).pipe(res);
  }
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Spotify Jam server ok');
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.ctx = { uid: null, room: null, msgCount: 0, windowStart: Date.now() };
  // Conta para a extensão qual é a versão mais nova (ela mostra o aviso de atualização).
  send(ws, { t: 'hello', ext: versions().extension });

  ws.on('message', (raw) => {
    // limite simples: 60 msgs/s por conexão
    const c = ws.ctx;
    const t = Date.now();
    if (t - c.windowStart > 1000) {
      c.windowStart = t;
      c.msgCount = 0;
    }
    if (++c.msgCount > 60) return;

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    try {
      handle(ws, msg);
    } catch (e) {
      console.error('handle error', e);
      send(ws, { t: 'error', error: 'internal' });
    }
  });

  ws.on('close', () => leave(ws, false));
});

function handle(ws, msg) {
  const ctx = ws.ctx;

  // Sincronia de relógio estilo NTP: o cliente manda c (seu relógio), recebe s (relógio do servidor).
  if (msg.t === 'ping') return send(ws, { t: 'pong', c: msg.c, s: Date.now() });

  if (msg.t === 'create' || msg.t === 'join') {
    const uid = String(msg.uid || '').slice(0, 64);
    const name = String(msg.name || 'Convidado').slice(0, 40);
    if (!uid) return send(ws, { t: 'error', error: 'uid obrigatório' });
    const rejoinSame = msg.t === 'join' && ctx.room && ctx.room === getRoom(msg.code);
    if (ctx.room && !rejoinSame) leave(ws, true);

    let room;
    if (msg.t === 'create') {
      room = new Room(makeCode(), uid, hooks);
      rooms.set(room.code, room);
    } else {
      room = getRoom(msg.code);
      if (!room) return send(ws, { t: 'error', error: 'Sala não encontrada', code: 'notfound' });
      // Removido pelo anfitrião: fica 10 min sem poder voltar (o dono da Jam salva sempre pode).
      const banUntil = room.kicked && room.kicked.get(uid);
      if (banUntil && banUntil > Date.now() && !(room.saved && room.saved.ownerUid === uid)) {
        return send(ws, { t: 'error', code: 'kicked', error: 'O anfitrião tirou você desta Jam. Tente de novo mais tarde.' });
      }
      if (!room.active) {
        // Jam salva desligada: só o dono liga (entrando nela).
        if (room.saved && room.saved.ownerUid === uid) {
          room.active = true;
          room.emptySince = null;
        } else {
          return send(ws, {
            t: 'error',
            code: 'off',
            error: `A Jam "${room.saved ? room.saved.name : room.code}" está desligada. Quando o dono ligar, é só entrar de novo.`,
          });
        }
      }
    }
    const existing = room.members.get(uid);
    if (existing && existing.ws && existing.ws !== ws) {
      send(existing.ws, { t: 'kicked', reason: 'Você entrou nesta Jam em outro lugar' });
      existing.ws.ctx.room = null;
      existing.ws.close();
    }
    const device = typeof msg.device === 'string' ? msg.device.slice(0, 60) : null;
    const ver = typeof msg.ver === 'string' && /^\d+\.\d+\.\d+$/.test(msg.ver) ? msg.ver : null;
    room.members.set(uid, { uid, name, ws, drift: null, lastSeen: Date.now(), device, synced: !!(device && msg.synced), ver });
    room.emptySince = null;
    if (room.saved && room.saved.ownerUid === uid) room.hostUid = uid; // o dono volta a ser o anfitrião
    ctx.uid = uid;
    ctx.room = room;
    send(ws, { t: 'joined', code: room.code, you: uid });
    send(ws, { t: 'chat:history', messages: room.chat });
    room.changed();
    notifyWatchers(room); // liga (dono entrou) ou muda quantas pessoas estão nela
    return;
  }

  // Lista de Jams salvas: as do dono (uid) e as que a pessoa guardou (codes).
  if (msg.t === 'lobby') {
    const uid = String(msg.uid || '').slice(0, 64);
    const codes = Array.isArray(msg.codes) ? msg.codes.slice(0, 50).map((c) => String(c).toUpperCase()) : [];
    const list = [];
    const missing = [];
    for (const r of rooms.values()) if (uid && r.saved && r.saved.ownerUid === uid) list.push(lobbyInfo(r, true));
    for (const c of codes) {
      if (list.some((x) => x.code === c)) continue;
      const r = rooms.get(c);
      if (r && r.saved) list.push(lobbyInfo(r, false));
      else missing.push(c);
    }
    // Guarda o que este PC está olhando: quando uma dessas Jams ligar/desligar, avisa na hora.
    ctx.watch = new Set(list.map((x) => x.code));
    ctx.watchUid = uid;
    return send(ws, { t: 'lobby', rooms: list, missing });
  }

  const room = ctx.room;
  if (!room) return send(ws, { t: 'error', error: 'Entre em uma sala primeiro' });
  const me = room.members.get(ctx.uid);
  if (me) me.lastSeen = Date.now();

  switch (msg.t) {
    case 'leave':
      return leave(ws, true);

    case 'away': // a pessoa está ouvindo em outro aparelho (celular, TV): fora da sincronia
      if (me) {
        me.device = typeof msg.device === 'string' ? msg.device.slice(0, 60) : null;
        me.synced = !!(me.device && msg.synced);
        me.drift = null;
        room.changed();
      }
      return;

    case 'report': // o cliente informa seu erro de sincronia, só para exibir
      if (me) me.drift = Number.isFinite(msg.drift) ? Math.round(msg.drift) : null;
      return;

    case 'duration':
      return room.setDuration(msg.uri, msg.ms);

    case 'meta':
      return room.setMeta(msg.uri, msg.meta);

    case 'queue:add': {
      const items = Array.isArray(msg.items) ? msg.items.slice(0, 100) : [msg.item];
      let added = 0;
      if (!room.can(ctx.uid, 'add')) return denied(ws, 'O anfitrião desligou adicionar músicas para convidados');
      for (const it of items) if (room.add(it, me ? me.name : '', { playNext: !!msg.playNext, uid: ctx.uid })) added++;
      return send(ws, { t: 'ack', op: 'queue:add', added });
    }

    case 'queue:remove': {
      const before = room.queue.length;
      room.remove(msg.id, ctx.uid);
      if (room.queue.length === before && room.queue.some((q) => q.id === msg.id)) denied(ws, 'Você só pode remover as músicas que você adicionou');
      return;
    }

    case 'queue:move':
      if (!room.can(ctx.uid, 'reorder')) return denied(ws, 'O anfitrião desligou reordenar a fila para convidados');
      return room.move(msg.id, msg.to);

    case 'settings':
      if (ctx.uid !== room.hostUid) return denied(ws);
      if (typeof msg.guestsControl === 'boolean') room.setPerms({ control: msg.guestsControl, reorder: msg.guestsControl });
      if (msg.perms && typeof msg.perms === 'object') room.setPerms(msg.perms);
      if (typeof msg.autoplay === 'boolean') room.settings.autoplay = msg.autoplay;
      return room.changed();

    case 'autoplay':
      room.autoplay(msg.item, { pos: msg.pos, at: msg.at }, !!msg.playing);
      return;

    case 'kick': { // anfitrião tira alguém da Jam
      if (ctx.uid !== room.hostUid || msg.uid === ctx.uid || !room.members.has(msg.uid)) return denied(ws, 'Só o anfitrião tira pessoas da Jam');
      if (room.saved && room.saved.ownerUid === msg.uid) return denied(ws, 'O dono da Jam salva não pode ser removido');
      const m = room.members.get(msg.uid);
      room.members.delete(msg.uid);
      room.setCohost(msg.uid, false);
      if (!room.kicked) room.kicked = new Map();
      room.kicked.set(msg.uid, Date.now() + 10 * 60 * 1000);
      if (m.ws) {
        m.ws.ctx.room = null;
        send(m.ws, { t: 'kicked', reason: 'Jam: o anfitrião tirou você da Jam' });
      }
      return room.changed();
    }

    case 'role': // anfitrião dá ou tira co-anfitrião
      if (ctx.uid !== room.hostUid || !room.members.has(msg.uid)) return denied(ws, 'Só o anfitrião muda os papéis');
      room.setCohost(msg.uid, !!msg.cohost);
      return room.changed();

    case 'transfer': {
      if (ctx.uid !== room.hostUid || !room.members.has(msg.uid)) return denied(ws, 'Só o anfitrião passa o controle');
      const old = room.hostUid;
      room.hostUid = msg.uid;
      room.setCohost(msg.uid, false);
      room.setCohost(old, true); // quem passou continua com controle, como co-anfitrião
      return room.changed();
    }

    case 'cmd': {
      // Pausar é sempre permitido: qualquer pessoa da Jam pode pausar para todos.
      if (msg.op !== 'pause' && !room.canControl(ctx.uid)) {
        denied(ws);
        return send(ws, { t: 'state', state: room.snapshot() }); // força o cliente a voltar ao estado da sala
      }
      const by = { uid: ctx.uid, name: me ? me.name : '' };
      const hint = msg.pos != null && msg.at != null ? { pos: msg.pos, at: msg.at } : null;
      switch (msg.op) {
        case 'play':
          return room.play(by, hint);
        case 'pause':
          return room.pause(by, hint);
        case 'seek':
          return room.seek(msg.ms);
        case 'next':
          return room.next();
        case 'prev':
          return room.prev();
        case 'playNow':
          return room.playNow(msg.id);
      }
      return;
    }

    case 'chat': {
      if (!room.can(ctx.uid, 'chat')) return denied(ws, 'O anfitrião desligou o chat para convidados');
      const t = Date.now();
      if (t - (ctx.lastChat || 0) < 300) return;
      ctx.lastChat = t;
      const m = room.addChat(ctx.uid, me ? me.name : '', msg.text);
      if (!m) return;
      broadcast(room, { t: 'chat', msg: m });
      db.saveMessage(room.code, m).catch((e) => console.error('[db] saveMessage', e.message));
      return;
    }

    case 'room:save': {
      // Primeira vez: o anfitrião salva e vira o dono. Depois: só o dono renomeia.
      const owner = room.saved ? room.saved.ownerUid : room.hostUid;
      if (ctx.uid !== owner) return denied(ws, 'Só o anfitrião pode salvar a Jam');
      if (!room.saved && [...rooms.values()].filter((r) => r.saved && r.saved.ownerUid === ctx.uid).length >= 20) {
        return send(ws, { t: 'error', error: 'Você já tem 20 Jams salvas. Apague uma antes.' });
      }
      const name = String(msg.name || '').replace(/\s+/g, ' ').trim().slice(0, 40) || `Jam de ${me ? me.name : 'alguém'}`;
      room.saved = { name, ownerUid: ctx.uid };
      return room.changed();
    }

    case 'room:unsave':
      if (!room.saved || room.saved.ownerUid !== ctx.uid) return denied(ws, 'Só o dono pode apagar a Jam salva');
      room.saved = null;
      return room.changed();

    case 'room:off':
      if (!room.saved || room.saved.ownerUid !== ctx.uid) return denied(ws, 'Só o dono pode desligar a Jam');
      return turnOff(room, `${me ? me.name : 'O dono'} desligou a Jam "${room.saved.name}". O código ${room.code} continua o mesmo.`);

    case 'resync':
      return send(ws, { t: 'state', state: room.snapshot() });
  }
}

function denied(ws, text) {
  send(ws, { t: 'error', error: text || 'Só o anfitrião pode controlar esta Jam' });
}

// Avisa quem está com a lista de Jams salvas aberta (fora de Jam) que esta mudou: ligou, desligou, gente entrou.
function notifyWatchers(room) {
  if (!room.saved) return;
  for (const c of wss.clients) {
    const x = c.ctx;
    if (!x || x.room || !x.watch || !x.watch.has(room.code)) continue;
    send(c, { t: 'lobby:update', room: lobbyInfo(room, room.saved.ownerUid === x.watchUid) });
  }
}

function lobbyInfo(r, mine) {
  const online = [...r.members.values()].filter((m) => m.ws).length;
  const it = r.playback.item;
  return { code: r.code, name: r.saved.name, active: r.active, online, mine, now: it ? `${it.name} · ${it.artists}` : '' };
}

// Desliga uma Jam salva: todo mundo sai, mas fila, histórico e chat ficam guardados.
function turnOff(room, reason) {
  room.pause();
  room.active = false;
  for (const m of room.members.values()) {
    if (m.ws) {
      send(m.ws, { t: 'kicked', reason, off: true });
      m.ws.ctx.room = null;
    }
  }
  room.members.clear();
  room.emptySince = Date.now();
  room.changed();
  notifyWatchers(room);
}

function leave(ws, explicit) {
  const ctx = ws.ctx;
  const room = ctx.room;
  if (!room) return;
  ctx.room = null;
  const m = room.members.get(ctx.uid);
  if (m && m.ws === ws) {
    if (explicit) room.members.delete(ctx.uid);
    else m.ws = null; // desconexão: mantém o membro para reconectar
  }
  if (explicit) send(ws, { t: 'left' });
  room.changed();
  notifyWatchers(room);
}

// ---------- manutenção ----------
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

setInterval(() => {
  const t = Date.now();
  for (const room of rooms.values()) {
    if (!room.active) continue; // Jam salva desligada: fica guardada, parada
    const online = [...room.members.values()].filter((m) => m.ws);
    // remove quem está offline há mais de 10 min
    for (const m of room.members.values()) if (!m.ws && t - m.lastSeen > 10 * 60 * 1000) room.members.delete(m.uid);

    if (online.length === 0) {
      room.emptySince = room.emptySince || t;
      if (room.playback.playing) room.pause();
      if (t - room.emptySince > ROOM_TTL_MS) {
        if (room.saved) {
          // Salva: desliga sozinha depois de 6h vazia, mas não some.
          room.active = false;
          room.members.clear();
          room.changed();
        } else {
          room.destroy();
          rooms.delete(room.code);
          db.deleteRoom(room.code).catch(() => {});
          db.deleteMessages(room.code).catch(() => {});
        }
      }
      continue;
    }
    // passa o anfitrião se ele sumiu
    const host = room.members.get(room.hostUid);
    if ((!host || !host.ws) && (!host || t - host.lastSeen > HOST_HANDOFF_MS)) {
      room.hostUid = online[0].uid;
      room.changed();
      continue;
    }
    // atualização leve da sincronia de cada membro
    broadcast(room, {
      t: 'members',
      members: [...room.members.values()].map((m) => ({ uid: m.uid, name: m.name, drift: m.drift, online: !!m.ws, device: m.device || null, synced: !!m.synced, ver: m.ver || null })),
    });
  }
}, 2000);

// ---------- start ----------
(async () => {
  try {
    const ok = await db.init();
    if (ok) {
      for (const r of await db.loadRooms(ROOM_TTL_MS)) {
        const room = new Room(r.code, r.hostUid, hooks);
        room.restore(r.state);
        room.emptySince = Date.now();
        room.chat = await db.loadMessages(r.code, 100).catch(() => []);
        rooms.set(room.code, room);
      }
      if (rooms.size) console.log(`[db] ${rooms.size} sala(s) restaurada(s)`);
    }
  } catch (e) {
    console.error('[db] falha ao conectar, seguindo só em memória:', e.message);
  }
  server.listen(PORT, HOST, () => console.log(`Jam server ouvindo em ${HOST || ''}:${PORT}`));
})();

module.exports = { server, rooms };
