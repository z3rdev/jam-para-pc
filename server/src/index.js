require('dotenv').config();
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const db = require('./db');
const { Room, cleanService, SERVICES } = require('./room');
const { uidFromKey, legacyUid } = require('./auth');
const accounts = require('./accounts');
const storage = require('./storage');
const match = require('./match');
const enrich = require('./enrich');
const fs = require('fs');
const path = require('path');
const { renderYtm, YTM_FILE, ytmAvailable, versions, renderInvite, renderHome, ASSETS, ASSETS_DIR, MANIFEST, EXT_FILE, extensionAvailable, INSTALLER_FILE, installerAvailable } = require('./invite');

const PORT = Number(process.env.PORT) || 8787;
const HOST = (process.env.HOST || '').trim() || undefined; // ex.: 127.0.0.1 atrás do Caddy
const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // sala vazia some depois de 6h
const HOST_HANDOFF_MS = 60 * 1000; // host offline por 60s passa o controle
// Limites de criação de salas (protege a memória do servidor contra quem cria salas sem parar).
const limits = {
  maxRooms: Number(process.env.MAX_ROOMS) || 1000, // total de salas guardadas (inclui Jams salvas)
  perIpHour: Number(process.env.CREATE_PER_IP_HOUR) || 20, // salas novas por IP, por hora
  perMin: Number(process.env.CREATE_PER_MIN) || 60, // salas novas no servidor todo, por minuto
};

const rooms = new Map(); // code -> Room
const persistTimers = new Map();
const createdGlobal = []; // instantes das últimas criações (todo o servidor)
const createdByIp = new Map(); // ip -> instantes das criações da última hora
const AUTH_PER_IP = 20; // tentativas de entrar/criar conta por IP a cada 15 min (contra adivinhar senha)
const authByIp = new Map(); // ip -> instantes das tentativas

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

// IP de quem conectou. Só confia no X-Forwarded-For quando a conexão vem de rede privada (o Nginx
// Proxy Manager na rede do Docker); o último valor é o que o proxy acrescentou, o resto o cliente inventa.
function clientIp(req) {
  const remote = String((req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  const xff = req && req.headers && req.headers['x-forwarded-for'];
  const privateNet = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd])/i.test(remote);
  if (xff && privateNet) return String(xff).split(',').pop().trim() || remote;
  return remote || 'desconhecido';
}

// Salas comuns vazias (ninguém online) somem antes das 6h quando o servidor está no limite.
function evictEmptyRooms() {
  for (const r of rooms.values()) {
    if (r.saved || [...r.members.values()].some((m) => m.ws)) continue;
    r.destroy();
    rooms.delete(r.code);
    db.deleteRoom(r.code).catch(() => {});
    db.deleteMessages(r.code).catch(() => {});
  }
}

// Pode criar mais uma sala? Devolve o motivo da recusa, ou null.
function createRefused(ip) {
  const t = Date.now();
  while (createdGlobal.length && t - createdGlobal[0] > 60 * 1000) createdGlobal.shift();
  const mine = (createdByIp.get(ip) || []).filter((x) => t - x < 60 * 60 * 1000);
  createdByIp.set(ip, mine);
  if (mine.length >= limits.perIpHour) return 'Você criou Jams demais na última hora. Espere um pouco ou entre numa Jam que já existe.';
  if (createdGlobal.length >= limits.perMin) return 'Muitas Jams sendo criadas agora. Tente de novo em um minuto.';
  if (rooms.size >= limits.maxRooms) evictEmptyRooms();
  if (rooms.size >= limits.maxRooms) return 'O servidor da Jam está cheio agora. Tente de novo mais tarde.';
  mine.push(t);
  createdGlobal.push(t);
  return null;
}

// Antes da 1.7.0 o uid era escolhido pelo cliente. Na primeira vez que o PC entra com chave, as
// Jams salvas do uid antigo passam para o uid novo (depois disso o uid antigo não serve para nada).
// Também usada ao entrar numa conta: as Jams salvas do PC (uid da chave) passam para a conta.
function migrateLegacyOwner(oldUid, uid) {
  if (!oldUid || oldUid === uid) return;
  for (const r of rooms.values()) {
    if (!r.saved || r.saved.ownerUid !== oldUid) continue;
    r.saved = { ...r.saved, ownerUid: uid };
    if (r.hostUid === oldUid) r.hostUid = uid;
    r.cohosts = r.cohosts.filter((u) => u !== oldUid);
    r.changed();
    console.log(`[auth] Jam salva ${r.code} migrada para o uid novo`);
  }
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
  const av = url.match(/^\/avatar\/([A-Za-z0-9_-]{8,40})$/);
  if (av) {
    const user = accounts.byUid(av[1]);
    if (!user || !user.avatar) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('sem foto');
    }
    storage
      .get(user.avatar.key)
      .then((body) => {
        if (!body) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          return res.end('sem foto');
        }
        // A URL leva ?v=<versão da foto>: pode guardar em cache à vontade.
        res.writeHead(200, { 'content-type': user.avatar.type, 'cache-control': 'public, max-age=604800', 'x-content-type-options': 'nosniff' });
        if (Buffer.isBuffer(body)) return res.end(body);
        body.on('error', () => res.destroy());
        body.pipe(res);
      })
      .catch((e) => {
        console.error('[fotos] leitura', e.message);
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('erro');
      });
    return;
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
  if (url === '/youtube-music') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(renderYtm(base));
  }
  if (url === '/jam-youtube-music.zip' && ytmAvailable()) {
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': 'attachment; filename="jam-youtube-music.zip"',
      'content-length': fs.statSync(YTM_FILE).size,
      'cache-control': 'no-cache',
    });
    return fs.createReadStream(YTM_FILE).pipe(res);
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
// 192 KB por causa do perfil do Jam Match (até 400 músicas); qualquer outra mensagem acima de 64 KB é descartada.
const wss = new WebSocketServer({ server, maxPayload: 192 * 1024 });

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.ctx = { uid: null, room: null, msgCount: 0, windowStart: Date.now(), ip: clientIp(req) };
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
    if (raw.length > 64 * 1024 && (!msg || msg.t !== 'match:profile')) return;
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
    // A identidade vem da conta (sessão desta conexão) ou da chave secreta do PC, nunca do uid que o cliente manda.
    const account = currentAccount(ws);
    const uid = account ? account.uid : uidFromKey(msg.key);
    const name = account ? account.username : accounts.guestName(String(msg.name || 'Convidado').slice(0, 40)) || 'Convidado';
    if (!uid) {
      return send(ws, { t: 'error', code: 'update', error: 'Atualize a Jam para PC: abra o instalador e clique em Atualizar.' });
    }
    migrateLegacyOwner(legacyUid(msg.legacyUid), uid);
    const rejoinSame = msg.t === 'join' && ctx.room && ctx.room === getRoom(msg.code);
    if (msg.t === 'create') {
      const refused = createRefused(ctx.ip);
      if (refused) return send(ws, { t: 'error', code: 'limit', error: refused });
    }
    if (ctx.room && !rejoinSame) leave(ws, true);

    const service = cleanService(msg.service);
    let room;
    if (msg.t === 'create') {
      room = new Room(makeCode(), uid, hooks, service);
      rooms.set(room.code, room);
    } else {
      room = getRoom(msg.code);
      if (!room) return send(ws, { t: 'error', error: 'Sala não encontrada', code: 'notfound' });
      // Sala de outro serviço. O código é 'notfound' porque as extensões antigas só desistem de entrar com ele.
      if (room.service !== service) {
        const name = SERVICES[room.service].name;
        return send(ws, { t: 'error', code: 'notfound', service: room.service, error: `Esta Jam é do ${name}. Abra o convite no ${name} para entrar.` });
      }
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
    room.members.set(uid, {
      uid,
      name,
      ws,
      drift: null,
      lastSeen: Date.now(),
      device,
      synced: !!(device && msg.synced),
      ver,
      verified: !!account,
      av: account && account.avatar ? account.avatar.v : null,
    });
    room.emptySince = null;
    if (room.saved && room.saved.ownerUid === uid) room.hostUid = uid; // o dono volta a ser o anfitrião
    ctx.uid = uid;
    ctx.room = room;
    send(ws, { t: 'joined', code: room.code, you: uid });
    send(ws, { t: 'chat:history', messages: room.chat });
    if (room.matchResult) send(ws, { t: 'match', ...room.matchResult });
    room.changed();
    notifyWatchers(room); // liga (dono entrou) ou muda quantas pessoas estão nela
    return;
  }

  // Lista de Jams salvas: as do dono (uid) e as que a pessoa guardou (codes).
  if (msg.t === 'lobby') {
    const account = currentAccount(ws);
    const uid = account ? account.uid : uidFromKey(msg.key); // sem chave: só as Jams pelos códigos, nenhuma como "minha"
    if (uid && !account) migrateLegacyOwner(legacyUid(msg.legacyUid), uid);
    const codes = Array.isArray(msg.codes) ? msg.codes.slice(0, 50).map((c) => String(c).toUpperCase()) : [];
    const service = cleanService(msg.service); // cada extensão só vê as Jams do serviço dela
    const list = [];
    const missing = [];
    for (const r of rooms.values()) if (r.service === service && uid && r.saved && r.saved.ownerUid === uid) list.push(lobbyInfo(r, true));
    for (const c of codes) {
      if (list.some((x) => x.code === c)) continue;
      const r = rooms.get(c);
      if (r && r.service !== service) continue;
      if (r && r.saved) list.push(lobbyInfo(r, false));
      else missing.push(c);
    }
    // Guarda o que este PC está olhando: quando uma dessas Jams ligar/desligar, avisa na hora.
    ctx.watch = new Set(list.map((x) => x.code));
    ctx.watchUid = uid;
    return send(ws, { t: 'lobby', rooms: list, missing });
  }

  if (typeof msg.t === 'string' && msg.t.startsWith('account:')) {
    handleAccount(ws, msg).catch((e) => {
      console.error('[contas]', e);
      send(ws, { t: 'error', code: 'account', error: 'Não deu para concluir agora. Tente de novo.' });
    });
    return;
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

    case 'ad': // começou ou acabou um anúncio para esta pessoa (YouTube Music sem Premium)
      if (me && !!me.ad !== !!msg.on) {
        me.ad = !!msg.on;
        me.drift = null;
        room.changed();
      }
      return;

    case 'report': // o cliente informa seu erro de sincronia, só para exibir
      if (me) me.drift = Number.isFinite(msg.drift) ? Math.round(msg.drift) : null;
      if (me && msg.lab && typeof msg.lab === 'object') me.lab = cleanLab(msg.lab); // métricas para o Jam Sync Lab
      return;

    case 'match:profile': { // Jam Match: perfil da biblioteca desta pessoa (ou off: sai do Match)
      if (!room.matchProfiles) room.matchProfiles = new Map();
      const t = Date.now();
      if (!msg.off && t - (ctx.lastProfile || 0) < 10000) return; // no máximo 1 perfil a cada 10 s
      ctx.lastProfile = t;
      const prof = msg.off ? null : match.cleanProfile(msg);
      if (prof) room.matchProfiles.set(ctx.uid, prof);
      else room.matchProfiles.delete(ctx.uid);
      return scheduleMatch(room);
    }

    // Duração e metadados mudam a faixa de todo mundo (a duração decide quando a sala troca de
    // música): só quem pode controlar a reprodução manda, e só para completar o que falta.
    case 'duration':
      if (!room.canControl(ctx.uid)) return;
      return room.setDuration(msg.uri, msg.ms);

    case 'meta':
      if (!room.canControl(ctx.uid)) return;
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

    case 'autoplay': // escolher a próxima música é controlar a reprodução
      if (!room.canControl(ctx.uid)) return;
      room.autoplay(msg.item, { pos: msg.pos, at: msg.at }, !!msg.playing);
      return;

    case 'upnext': // prévia das recomendações que o Spotify de quem escolhe vai tocar
      if (!room.canControl(ctx.uid)) return;
      room.setUpNext(msg.items, msg.forUri);
      return;

    case 'kick': { // anfitrião tira alguém da Jam
      if (ctx.uid !== room.hostUid || msg.uid === ctx.uid || !room.members.has(msg.uid)) return denied(ws, 'Só o anfitrião tira pessoas da Jam');
      if (room.saved && room.saved.ownerUid === msg.uid) return denied(ws, 'O dono da Jam salva não pode ser removido');
      const m = room.members.get(msg.uid);
      room.members.delete(msg.uid);
      if (room.matchProfiles) room.matchProfiles.delete(msg.uid);
      scheduleMatch(room);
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
        case 'playHistory': // tocar de novo uma música do Histórico
          return room.playHistory(msg.id, by);
        case 'pick': // escolheu uma música no próprio Spotify: vira a da Jam numa troca só
          return room.pick(msg.item, by, hint);
      }
      return;
    }

    case 'beeps': { // teste de eco: liga/desliga os bipes de teste em todos os PCs da Jam
      const t = Date.now();
      if (t - (ctx.lastBeeps || 0) < 1000) return;
      ctx.lastBeeps = t;
      return broadcast(room, { t: 'beeps', on: !!msg.on, by: me ? me.name : '' });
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

// ---------- contas ----------
// A conta vale enquanto a sessão existir: sair em outro lugar (logout) derruba aqui também.
function currentAccount(ws) {
  const c = ws.ctx;
  if (!c.token) return null;
  const u = accounts.userFromToken(c.token);
  if (!u) c.token = null;
  return u;
}

function authRefused(ip) {
  const t = Date.now();
  const list = (authByIp.get(ip) || []).filter((x) => t - x < 15 * 60 * 1000);
  authByIp.set(ip, list);
  if (list.length >= AUTH_PER_IP) return true;
  list.push(t);
  return false;
}

async function handleAccount(ws, msg) {
  const ctx = ws.ctx;
  const reply = (user, token) => send(ws, { t: 'account', user: accounts.publicUser(user), ...(token ? { token } : {}) });
  switch (msg.t) {
    case 'account:me': {
      // Ao conectar, a extensão manda o token guardado: se ainda vale, esta conexão fica na conta.
      const u = accounts.userFromToken(msg.token);
      ctx.token = u ? msg.token : null;
      return send(ws, { t: 'account', user: accounts.publicUser(u), ...(u ? {} : { expired: !!msg.token }) });
    }
    case 'account:register':
    case 'account:login': {
      if (authRefused(ctx.ip)) return send(ws, { t: 'error', code: 'limit', error: 'Tentativas demais. Espere 15 minutos e tente de novo.' });
      const r = msg.t === 'account:register' ? await accounts.register(msg.username, msg.password) : await accounts.login(msg.username, msg.password);
      if (r.error) return send(ws, { t: 'error', code: r.code, error: r.error });
      ctx.token = r.token;
      // As Jams salvas deste PC passam para a conta (o PC prova que é ele com a chave).
      const deviceUid = uidFromKey(msg.key);
      if (deviceUid) migrateLegacyOwner(deviceUid, r.user.uid);
      reply(r.user, r.token);
      return rebind(ws, r.user.uid, r.user);
    }
    case 'account:logout': {
      if (ctx.token) await accounts.logout(ctx.token);
      ctx.token = null;
      reply(null);
      const deviceUid = uidFromKey(msg.key);
      if (deviceUid) rebind(ws, deviceUid, null, msg.name);
      return;
    }
    case 'account:avatar': {
      const u = currentAccount(ws);
      if (!u) return send(ws, { t: 'error', code: 'account', error: 'Entre na sua conta para trocar a foto.' });
      const t = Date.now();
      if (t - (ctx.lastAvatar || 0) < 3000) return send(ws, { t: 'error', code: 'limit', error: 'Espere um pouco antes de trocar a foto de novo.' });
      ctx.lastAvatar = t;
      const r = await accounts.setAvatar(u, msg.remove ? null : msg.data);
      if (r.error) return send(ws, { t: 'error', code: r.code, error: r.error });
      reply(u);
      for (const room of rooms.values()) {
        const m = room.members.get(u.uid);
        if (m) {
          m.av = u.avatar ? u.avatar.v : null;
          room.changed();
        }
      }
      return;
    }
  }
}

// Entrou ou saiu da conta estando numa Jam: a mesma pessoa continua na sala com a identidade nova.
function rebind(ws, newUid, account, guestName) {
  const ctx = ws.ctx;
  const room = ctx.room;
  if (!room) return;
  const old = room.members.get(ctx.uid);
  if (!old || old.ws !== ws) return;
  const other = room.members.get(newUid);
  if (other && other.ws && other.ws !== ws) {
    send(other.ws, { t: 'kicked', reason: 'Você entrou nesta Jam em outro lugar' });
    other.ws.ctx.room = null;
    other.ws.close();
  }
  room.members.delete(ctx.uid);
  const name = account ? account.username : accounts.guestName(String(guestName || old.name || 'Convidado').slice(0, 40)) || 'Convidado';
  room.members.set(newUid, { ...old, uid: newUid, name, verified: !!account, av: account && account.avatar ? account.avatar.v : null });
  if (room.hostUid === ctx.uid) room.hostUid = newUid;
  if (room.cohosts.includes(ctx.uid)) room.cohosts = room.cohosts.map((u) => (u === ctx.uid ? newUid : u));
  if (room.saved && room.saved.ownerUid === newUid) room.hostUid = newUid;
  if (room.matchProfiles && room.matchProfiles.has(ctx.uid)) {
    room.matchProfiles.set(newUid, room.matchProfiles.get(ctx.uid));
    room.matchProfiles.delete(ctx.uid);
    scheduleMatch(room);
  }
  ctx.uid = newUid;
  send(ws, { t: 'joined', code: room.code, you: newUid });
  room.changed();
  notifyWatchers(room);
}

// ---------- Jam Match ----------
// Recalcula pouco depois da última mudança (perfis chegam juntos quando a Jam começa).
function scheduleMatch(room) {
  if (!room.matchProfiles) return;
  clearTimeout(room.matchTimer);
  room.matchTimer = setTimeout(() => {
    const people = [];
    for (const [uid, profile] of room.matchProfiles) {
      const m = room.members.get(uid);
      if (m && m.ws) people.push({ uid, name: m.name, profile });
    }
    const skip = new Set(room.queue.map((q) => q.uri));
    if (room.playback.item) skip.add(room.playback.item.uri);
    // Gêneros/parecidos que ainda não estão no cache chegam depois: recalcula (no máximo a cada 3 s).
    const later = () => {
      if (room.matchLater) return;
      room.matchLater = setTimeout(() => {
        room.matchLater = null;
        scheduleMatch(room);
      }, 3000);
    };
    const result = match.compute(people, skip, later);
    const key = JSON.stringify(result);
    room.matchResult = result;
    if (key === room.matchKey) return; // nada mudou: não reenvia (quem entra recebe o último ao entrar)
    room.matchKey = key;
    broadcast(room, { t: 'match', ...result });
  }, 600);
}

// ---------- Jam Sync Lab ----------
const LAB_HIST = 90; // 90 pontos a cada 2 s = 3 minutos
const num = (v, min, max) => (Number.isFinite(+v) ? Math.max(min, Math.min(max, Math.round(+v))) : null);
function cleanLab(l) {
  return {
    rtt: num(l.rtt, 0, 60000), // ida e volta até o servidor (ms)
    jitter: num(l.jitter, 0, 60000), // variação do RTT (desvio padrão, ms)
    offset: num(l.offset, -86400000, 86400000), // diferença do relógio do PC para o do servidor
    precision: num(l.precision, 0, 60000), // incerteza do relógio (metade do menor RTT)
    seekLat: num(l.seekLat, 0, 5000), // latência aprendida do seek
    seeks: num(l.seeks, 0, 1e9), // seeks de correção desde que a extensão abriu
    manual: num(l.manual, -1500, 1500), // ajuste manual de atraso (eco com outro PC), em Ajustes
    outLat: num(l.outLat, 0, 5000), // demora estimada da saída de som (AudioContext.outputLatency), experimento
    baseLat: num(l.baseLat, 0, 5000), // AudioContext.baseLatency
    remote: !!l.remote,
  };
}
const isDevUid = (uid) => {
  const u = accounts.byUid(uid);
  return !!(u && u.isDev);
};
let loopLag = 0;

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
    if (explicit) {
      room.members.delete(ctx.uid);
      if (room.matchProfiles) room.matchProfiles.delete(ctx.uid);
    } else m.ws = null; // desconexão: mantém o membro para reconectar
    scheduleMatch(room);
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
  const t = Date.now();
  for (const [ip, list] of createdByIp) if (!list.some((x) => t - x < 60 * 60 * 1000)) createdByIp.delete(ip);
  for (const [ip, list] of authByIp) if (!list.some((x) => t - x < 15 * 60 * 1000)) authByIp.delete(ip);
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
      members: [...room.members.values()].map((m) => ({
        uid: m.uid,
        name: m.name,
        drift: m.drift,
        online: !!m.ws,
        device: m.device || null,
        synced: !!m.synced,
        ad: !!m.ad,
        ver: m.ver || null,
        verified: !!m.verified,
        av: m.av || null,
      })),
    });
    // Jam Sync Lab: guarda o histórico e manda só para contas de desenvolvimento.
    for (const m of room.members.values()) {
      if (!m.ws) continue;
      if (!m.labHist) m.labHist = [];
      m.labHist.push({ t, drift: m.drift, rtt: m.lab ? m.lab.rtt : null, jitter: m.lab ? m.lab.jitter : null });
      if (m.labHist.length > LAB_HIST) m.labHist.shift();
    }
    const devs = online.filter((m) => isDevUid(m.uid));
    if (devs.length) {
      const lab = {
        t: 'lab',
        at: t,
        server: { loopLag, conns: wss.clients.size, rooms: rooms.size, uptime: Math.round(process.uptime()), mem: Math.round(process.memoryUsage().rss / 1048576) },
        members: online.map((m) => ({ uid: m.uid, name: m.name, device: m.device || null, ver: m.ver || null, drift: m.drift, cur: m.lab || null, hist: m.labHist })),
      };
      for (const d of devs) send(d.ws, lab);
    }
  }
}, 2000);

// Jam Match: confere de novo a cada 30 s (fila, música tocando e gêneros que chegaram depois mudam as sugestões).
setInterval(() => {
  for (const room of rooms.values()) {
    if (room.active && room.matchProfiles && room.matchProfiles.size && [...room.members.values()].some((m) => m.ws)) scheduleMatch(room);
  }
}, 30000).unref();

// Atraso do loop de eventos do servidor (Jam Sync Lab): quanto um timer de 1 s atrasa.
{
  let expect = Date.now() + 1000;
  setInterval(() => {
    const n = Date.now();
    loopLag = Math.max(0, n - expect);
    expect = n + 1000;
  }, 1000).unref();
}

// Conta marcada como desenvolvimento no banco: vale em até 1 minuto, sem deploy.
setInterval(() => {
  accounts
    .refreshDevs()
    .then((changed) => {
      for (const u of changed) {
        for (const c of wss.clients) if (c.ctx && c.ctx.token && accounts.userFromToken(c.ctx.token) === u) send(c, { t: 'account', user: accounts.publicUser(u) });
      }
    })
    .catch((e) => console.error('[contas] devs', e.message));
}, 60000).unref();

// ---------- start ----------
(async () => {
  storage.init();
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
      await accounts.init();
      await enrich.init();
    }
  } catch (e) {
    console.error('[db] falha ao conectar, seguindo só em memória:', e.message);
  }
  server.listen(PORT, HOST, () => console.log(`Jam server ouvindo em ${HOST || ''}:${PORT}`));
})();

module.exports = { server, rooms, limits, createdByIp, authByIp, accounts };
