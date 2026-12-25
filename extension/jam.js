// @ts-nocheck
// NAME: Jam para PC
// AUTHOR: Jota
// DESCRIPTION: Jam (ouvir junto) no Spotify Desktop e no YouTube Music, com sincronia precisa por relógio do servidor e fila compartilhada.
// VERSION: 1.25.0

(function JamForDesktop() {
  // Versão da extensão. Suba este número a cada mudança: o servidor e o instalador leem daqui.
  const JAM_VERSION = '1.25.0';
  // Espera o Spicetify carregar.
  if (
    !window.Spicetify ||
    !Spicetify.Player ||
    !Spicetify.Player.addEventListener ||
    !Spicetify.Topbar ||
    !Spicetify.ContextMenu ||
    !Spicetify.LocalStorage ||
    !Spicetify.URI
  ) {
    setTimeout(JamForDesktop, 300);
    return;
  }

  // Este arquivo roda em dois lugares: no Spotify (Spicetify) e no YouTube Music, onde o
  // extension-ytm/adapter.js imita as partes do Spicetify usadas aqui e define window.JamHost com o que é
  // diferente lá. Sem JamHost, vale o Spotify.
  const HOST = window.JamHost || {};
  const SERVICE = HOST.service || 'spotify';
  const APP = HOST.app || 'Spotify';
  const ITEM_RE = HOST.itemRe || /^spotify:(track|episode):/;
  const html = HOST.html || ((x) => x); // o YouTube Music só aceita innerHTML com Trusted Types
  const busy = () => !!(HOST.busy && HOST.busy()); // anúncio tocando: a posição não é a da música
  const stalled = () => !!(HOST.stalled && HOST.stalled()); // carregando/sem buffer
  const HAS_MATCH = HOST.match !== false;

  // O Spicetify troca o objeto Spicetify.Player depois que as extensões carregam: guardar a
  // referência deixava a extensão presa a um player vazio (sem música atual nem eventos).
  // P sempre lê o player atual, e os eventos são religados quando o objeto muda.
  const playerListeners = [];
  let boundPlayer = null;
  function bindPlayerEvents() {
    const cur = Spicetify.Player;
    if (!cur || !cur.addEventListener || cur === boundPlayer) return;
    if (boundPlayer) {
      for (const [ev, fn] of playerListeners) {
        try {
          boundPlayer.removeEventListener(ev, fn);
        } catch {}
      }
    }
    for (const [ev, fn] of playerListeners) cur.addEventListener(ev, fn);
    boundPlayer = cur;
  }
  const P = new Proxy(
    {},
    {
      get(_, k) {
        if (k === 'addEventListener') {
          return (ev, fn) => {
            playerListeners.push([ev, fn]);
            if (boundPlayer) boundPlayer.addEventListener(ev, fn);
            else bindPlayerEvents();
          };
        }
        const pl = Spicetify.Player;
        const v = pl[k];
        return typeof v === 'function' ? v.bind(pl) : v;
      },
    }
  );
  setInterval(bindPlayerEvents, 1000);

  // Servidor padrão: vazio no código. O instalador grava aqui o servidor configurado nele, e o deploy
  // grava o do dono na cópia que o site serve. Sem servidor, a pessoa configura em Ajustes → Avançado.
  const DEFAULT_SERVER = '';
  const LS = Spicetify.LocalStorage;
  const KEY = (k) => `jam-pc:${k}`;

  // ---------------- configurações locais ----------------
  const cfg = {
    get server() {
      return LS.get(KEY('server')) || DEFAULT_SERVER;
    },
    set server(v) {
      LS.set(KEY('server'), v);
    },
    get name() {
      return LS.get(KEY('name')) || '';
    },
    set name(v) {
      LS.set(KEY('name'), v);
    },
    // Ajuste fino manual em ms (ex.: fone bluetooth atrasado → valor positivo adianta).
    get offset() {
      return Number(LS.get(KEY('offset')) || 0);
    },
    set offset(v) {
      LS.set(KEY('offset'), String(v));
    },
    // Tocando em outro aparelho (celular, TV) pelo Spotify Connect: segue sincronizando por este PC.
    get syncRemote() {
      return LS.get(KEY('syncRemote')) !== 'false';
    },
    set syncRemote(v) {
      LS.set(KEY('syncRemote'), v ? 'true' : 'false');
    },
    get offRoom() {
      return LS.get(KEY('offRoom')) || '';
    },
    set offRoom(v) {
      LS.set(KEY('offRoom'), v || '');
    },
    get lastRoom() {
      return LS.get(KEY('room')) || '';
    },
    set lastRoom(v) {
      LS.set(KEY('room'), v || '');
    },
    // Jams salvas que esta pessoa já entrou (as que ela é dona vêm do servidor pelo uid).
    get savedJams() {
      try {
        const v = JSON.parse(LS.get(KEY('saved')) || '[]');
        return Array.isArray(v) ? v : [];
      } catch {
        return [];
      }
    },
    set savedJams(v) {
      LS.set(KEY('saved'), JSON.stringify(v.slice(0, 30)));
    },
    // Chave secreta deste PC: prova para o servidor quem é você. Nunca aparece para os outros.
    get key() {
      let k = LS.get(KEY('key')) || '';
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(k)) {
        const b = new Uint8Array(32);
        crypto.getRandomValues(b);
        k = b64url(b);
        LS.set(KEY('key'), k);
      }
      return k;
    },
    // uid público, derivado da chave (o servidor confirma no "joined").
    get uid() {
      return LS.get(KEY('me')) || '';
    },
    set uid(v) {
      LS.set(KEY('me'), v || '');
    },
    // Jam Match: ligado por padrão; quem não quiser desliga nos Ajustes.
    get matchOn() {
      return LS.get(KEY('match')) !== '0';
    },
    set matchOn(v) {
      LS.set(KEY('match'), v ? '1' : '0');
    },
    // Sessão da conta (opcional). Vazio = sem conta, a identidade é a chave do PC.
    get token() {
      return LS.get(KEY('token')) || '';
    },
    set token(v) {
      LS.set(KEY('token'), v || '');
    },
    // uid de antes da 1.7.0 (escolhido pelo próprio PC): só serve para o servidor passar as Jams salvas dele para o uid novo.
    get legacyUid() {
      return LS.get(KEY('uid')) || '';
    },
  };

  function b64url(bytes) {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  // Mesmo cálculo do servidor (server/src/auth.js): 'u' + sha256('jam-uid:' + chave) em base64url, 24 caracteres.
  async function computeUid() {
    try {
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('jam-uid:' + cfg.key));
      cfg.uid = 'u' + b64url(new Uint8Array(d)).slice(0, 24);
    } catch {}
  }

  // ---------------- estado ----------------
  const S = {
    account: null, // { uid, username, av, dev? } quando entrou na conta
    match: null, // último resultado do Jam Match vindo do servidor
    lab: null, // métricas do Jam Sync Lab (só contas de desenvolvimento recebem)
    seekCount: 0, // seeks de correção desde que a extensão abriu (Lab)
    authMode: null, // null | 'login' | 'register': formulário de conta aberto
    authBusy: false,
    authErr: '',
    ws: null,
    connected: false,
    room: null, // snapshot da sala vinda do servidor
    receivedAt: 0,
    reconnectDelay: 1000,
    wantRoom: cfg.lastRoom, // sala para (re)entrar ao conectar
    clockSamples: [], // {rtt, offset}
    clockOffset: 0, // serverTime ≈ Date.now() + clockOffset
    rtt: 0,
    guardUntil: 0, // até quando ignorar eventos do player causados por nós
    loadingUri: null,
    loadingSince: 0,
    lastSeekAt: 0,
    // ms aprendidos: quanto o seek "chega atrasado". Fica guardado no PC: abrir o Spotify não volta para 80.
    seekLatency: Math.max(0, Math.min(600, Number(Spicetify.LocalStorage.get('jam-pc:seekLatency')) || 80)),
    // O mesmo para começar a tocar a partir do pause (seek parado + play): é outro atraso, bem menor.
    startLatency: Math.max(0, Math.min(400, Number(Spicetify.LocalStorage.get('jam-pc:startLatency')) || 50)),
    remoteLatency: 250, // o mesmo, quando o som sai em outro aparelho (comando vai pela internet)
    device: null, // nome do aparelho do Spotify Connect que está tocando (null = este PC)
    startTimer: null,
    drift: null,
    lastTick: { t: 0, p: 0 },
    lastSongUri: null,
    remote: null, // nome do aparelho quando a conta está tocando em outro lugar (celular, TV…)
    chat: [], // mensagens da Jam atual
    unread: 0,
    lobby: null, // Jams salvas (do servidor)
    saving: false, // mostrando o campo "nome da Jam"
    confirmOff: false,
  };

  // Estávamos numa Jam salva quando o dono desligou: quando ela religar (até 12 h), entra sozinho.
  function rejoinIfBack(j) {
    let off = null;
    try {
      off = JSON.parse(cfg.offRoom || 'null');
    } catch {}
    if (!off || off.code !== j.code || !j.active || inJam() || S.wantRoom) return;
    cfg.offRoom = '';
    if (Date.now() - off.at > 12 * 3600e3) return;
    notify(`Jam: "${j.name}" foi ligada de novo, entrando`);
    S.wantRoom = j.code;
    send({ t: 'join', code: j.code, name: myName(), device: S.device || null, synced: !!(S.device && !S.remote) });
  }

  function requestLobby() {
    send({ t: 'lobby', codes: cfg.savedJams.map((j) => j.code) });
  }
  function rememberJam(code, name) {
    const list = cfg.savedJams.filter((j) => j.code !== code);
    list.unshift({ code, name });
    cfg.savedJams = list;
  }

  // ---------------- relógio que não dorme em segundo plano ----------------
  // Com o Spotify minimizado ou atrás de outras janelas, o Chromium dele freia os timers da página (até
  // 1 vez por minuto): o laço de sincronia, o início agendado e o "segura no 0:00" atrasavam, o PC
  // dessincronizava e, ao voltar, confundia a diferença com um pulo da pessoa e mandava para a sala.
  // Timers de um Web Worker não são freados; se o worker não puder ser criado, usa os timers normais.
  const BgTimer = (() => {
    let w = null;
    let seq = 0;
    const cbs = new Map();
    const native = (id, c) => {
      c.native = c.rep ? setInterval(c.fn, c.ms) : setTimeout(() => (cbs.delete(id), c.fn()), c.ms);
    };
    const fallback = (why) => {
      if (!w) return;
      try {
        w.terminate();
      } catch {}
      w = null;
      jlog('relógio em segundo plano', { modo: 'timers normais', motivo: why });
      for (const [id, c] of cbs) native(id, c);
    };
    try {
      if (HOST.makeWorker) w = HOST.makeWorker();
      const src =
        'const t=new Map();onmessage=(e)=>{const[k,id,ms]=e.data;' +
        'if(k==="s")t.set(id,setTimeout(()=>{t.delete(id);postMessage(id)},ms));' +
        'else if(k==="i")t.set(id,setInterval(()=>postMessage(id),ms));' +
        'else{clearTimeout(t.get(id));clearInterval(t.get(id));t.delete(id)}}';
      if (!w) w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      w.onmessage = (e) => {
        const c = cbs.get(e.data);
        if (!c) return;
        if (!c.rep) cbs.delete(e.data);
        try {
          c.fn();
        } catch (err) {
          console.error('[Jam]', err);
        }
      };
      w.onerror = () => fallback('erro no worker');
    } catch (e) {
      w = null;
      setTimeout(() => jlog('relógio em segundo plano', { modo: 'timers normais', motivo: String((e && e.message) || e) }), 0);
    }
    const add = (fn, ms, rep) => {
      const id = 'j' + ++seq;
      const c = { fn, ms: Math.max(0, ms || 0), rep };
      cbs.set(id, c);
      if (w) w.postMessage([rep ? 'i' : 's', id, c.ms]);
      else native(id, c);
      return id;
    };
    return {
      worker: () => !!w,
      timeout: (fn, ms) => add(fn, ms, false),
      interval: (fn, ms) => add(fn, ms, true),
      clear(id) {
        const c = id && cbs.get(id);
        if (!c) return;
        cbs.delete(id);
        if (c.native) {
          clearTimeout(c.native);
          clearInterval(c.native);
        } else if (w) w.postMessage(['c', id]);
      },
    };
  })();
  // Ciclo atrasado (timers freados) ou janela que acabou de voltar: a posição local pode estar velha.
  // Nesse intervalo o PC só se corrige sozinho e não manda pulo/pausa/troca de música para a sala.
  const quietSync = () => Date.now() < (S.quietUntil || 0);
  document.addEventListener('visibilitychange', () => {
    jlog('janela do ' + APP, { oculta: document.hidden });
    if (!document.hidden) {
      S.quietUntil = Math.max(S.quietUntil || 0, Date.now() + 2000);
      S.lastTick = {};
    }
  });

  const serverNow = () => Date.now() + S.clockOffset;

  // Posição do player. Em outro aparelho (Spotify Connect) o Spotify estima a posição com o
  // horário que vem do celular/servidores do Spotify contra o relógio DESTE PC: se o relógio do
  // Windows estiver errado (ex.: 2 s atrasado), a posição sai errada pelo mesmo tanto e a Jam
  // deixaria o celular sempre adiantado/atrasado. Descobrimos em qual relógio vêm os horários
  // (watchTimestamps) e, se for o "de verdade", usamos o relógio da Jam (sincronizado) no lugar.
  const progress = () => {
    const v = P.getProgress();
    if (S.device && (S.tsVotes || 0) >= 1 && P.isPlaying()) return v + S.clockOffset;
    return v;
  };
  function watchTimestamps() {
    if (!S.device) return;
    const ts = Number((P.data || {}).timestamp);
    if (!ts || ts === S.lastTs) return;
    S.lastTs = ts;
    // Estado novo acabou de chegar: no relógio certo, o horário dele é "agora" menos o atraso da rede.
    const ok = (d) => d >= -200 && d <= 1500;
    const local = ok(Date.now() - ts);
    const real = ok(serverNow() - ts);
    if (local === real) return; // relógios quase iguais (não faz diferença) ou estado velho
    S.tsVotes = Math.max(-3, Math.min(3, (S.tsVotes || 0) + (real ? 1 : -1)));
  }
  const isHost = () => S.room && S.room.hostUid === cfg.uid;
  // Permissões: anfitrião e co-anfitriões podem tudo; convidados dependem do que o anfitrião ligou.
  const isCohost = () => !!S.room && (isHost() || (S.room.cohosts || []).includes(cfg.uid));
  const perms = () => {
    const st = (S.room && S.room.settings) || {};
    return st.perms || { control: !!st.guestsControl, add: true, reorder: !!st.guestsControl, remove: true, chat: true };
  };
  const can = (p) => !!S.room && (isCohost() || !!perms()[p]);
  const canControl = () => can('control');
  const inJam = () => !!S.room;

  function notify(text, isError) {
    try {
      Spicetify.showNotification(text, !!isError);
    } catch {
      console.log('[Jam]', text);
    }
  }

  // ---------------- registro de eventos (Jam Sync Lab → Baixar log) ----------------
  // Fica só na memória deste PC (últimos 3000 eventos) e só sai quando a pessoa baixa o arquivo.
  // Nunca guarda chave, token, senha, foto nem texto do chat.
  const LOG_MAX = 3000;
  const evLog = [];
  const SECRET = new Set(['key', 'legacyUid', 'token', 'password', 'pass', 'data', 'text', 'tracks', 'artists']);
  function slim(v, depth = 0) {
    if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
    if (typeof v === 'string') return v.length > 160 ? v.slice(0, 160) + '…' : v;
    if (depth > 2) return '…';
    if (Array.isArray(v)) return v.length > 6 ? `[${v.length} itens]` : v.map((x) => slim(x, depth + 1));
    if (typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) o[k] = SECRET.has(k) ? '(omitido)' : slim(v[k], depth + 1);
      return o;
    }
    return String(v);
  }
  function jlog(type, data) {
    evLog.push([Date.now(), type, data === undefined ? null : slim(data)]);
    if (evLog.length > LOG_MAX) evLog.splice(0, evLog.length - LOG_MAX);
  }
  const pbInfo = (pb) => pb && { playing: !!pb.playing, uri: pb.item ? pb.item.uri : null, positionMs: pb.positionMs, at: pb.at, by: pb.by ? pb.by.name : null };

  // ---------------- conexão ----------------
  function connect() {
    try {
      if (S.ws) S.ws.close();
    } catch {}
    if (!cfg.server) {
      if (!S.noServerWarned) notify('Jam: configure o endereço do servidor em Ajustes → Avançado', true);
      S.noServerWarned = true;
      return;
    }
    let ws;
    try {
      ws = new WebSocket(cfg.server);
    } catch (e) {
      notify('Jam: endereço do servidor inválido', true);
      return;
    }
    S.ws = ws;
    ws.onopen = () => {
      jlog('conectado', { server: cfg.server });
      S.connected = true;
      S.reconnectDelay = 1000;
      S.clockSamples = [];
      burstClockSync();
      if (cfg.token) send({ t: 'account:me', token: cfg.token }); // antes do join: entra na Jam já com a conta
      if (S.wantRoom) send({ t: 'join', code: S.wantRoom, name: myName(), device: S.device || null, synced: !!(S.device && !S.remote) });
      requestLobby();
      render();
    };
    ws.onclose = (ev) => {
      if (S.ws !== ws) return;
      jlog('desconectado', { code: ev && ev.code, retryMs: S.reconnectDelay });
      S.connected = false;
      render();
      BgTimer.timeout(connect, S.reconnectDelay);
      S.reconnectDelay = Math.min(S.reconnectDelay * 2, 15000);
    };
    ws.onerror = () => {};
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.t === 'state') jlog('recebido', { t: 'state', playback: pbInfo(msg.state && msg.state.playback), queue: msg.state && (msg.state.queue || []).length });
      else if (msg.t === 'members') {
        const k = JSON.stringify((msg.members || []).map(({ drift, ...m }) => m)); // o drift muda a cada 2 s: não conta
        if (k !== S.lastMembersLog) jlog('recebido', msg);
        S.lastMembersLog = k;
      } else if (!['pong', 'lab', 'chat:history', 'chat', 'match', 'lobby', 'lobby:update'].includes(msg.t)) jlog('recebido', msg);
      onMessage(msg);
    };
  }

  function send(msg) {
    if (msg.t === 'join' || msg.t === 'create') msg.ver = JAM_VERSION; // os outros veem quem está desatualizado
    if (msg.t === 'join' || msg.t === 'create' || msg.t === 'lobby') {
      msg.service = SERVICE; // cada sala é de um serviço só
      msg.key = cfg.key; // o servidor tira o uid daqui
      if (cfg.legacyUid) msg.legacyUid = cfg.legacyUid;
      delete msg.uid;
    }
    if (msg.t !== 'ping' && msg.t !== 'report' && msg.t !== 'match:profile' && msg.t !== 'chat') jlog('enviado', msg);
    if (S.ws && S.ws.readyState === 1) {
      S.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  function myName() {
    if (S.account) return S.account.username; // conta: nome fixo
    return cfg.name || S.displayName || 'Convidado';
  }

  // ---------------- relógio (estilo NTP) ----------------
  // Mede várias vezes e usa a amostra com menor RTT: é a que tem menos incerteza.
  function burstClockSync() {
    let n = 0;
    const iv = BgTimer.interval(() => {
      send({ t: 'ping', c: Date.now() });
      if (++n >= 10) BgTimer.clear(iv);
    }, 150);
  }
  BgTimer.interval(() => S.connected && send({ t: 'ping', c: Date.now() }), 5000);

  function onPong(msg) {
    const t1 = Date.now();
    const rtt = t1 - msg.c;
    if (rtt < 0 || rtt > 5000) return;
    const offset = msg.s - (msg.c + rtt / 2);
    S.clockSamples.push({ rtt, offset, at: t1 });
    (S.clockLog = S.clockLog || []).push([t1, rtt, Math.round(offset)]);
    if (S.clockLog.length > 400) S.clockLog.shift();
    if (S.clockSamples.length > 20) S.clockSamples.shift();
    const best = S.clockSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    S.clockOffset = best.offset;
    S.rtt = best.rtt;
  }

  // ---------------- mensagens do servidor ----------------
  function onMessage(msg) {
    switch (msg.t) {
      case 'pong':
        return onPong(msg);
      case 'hello':
        // O servidor conta qual é a versão mais nova da extensão.
        S.serverExt = msg.ext || null;
        if (msg.ext && newerVersion(msg.ext, JAM_VERSION) && S.latest !== msg.ext) {
          S.latest = msg.ext;
          notify(`Jam: versão nova disponível (v${msg.ext}). ${HOST.updateHint || 'Abra o instalador e clique em Atualizar.'}`);
          render();
        }
        return;
      case 'joined':
        if (!S.room || S.room.code !== msg.code) {
          S.chat = [];
          S.unread = 0;
          S.saving = false;
        }
        if (msg.you) cfg.uid = msg.you; // o servidor confirma o uid tirado da chave
        setTimeout(sendMatchProfile, 800); // Jam Match: manda o perfil da biblioteca
        S.wantRoom = msg.code;
        cfg.lastRoom = msg.code;
        cfg.offRoom = ''; // entrou numa Jam: esquece a que estava esperando religar
        return;
      case 'chat:history':
        S.chat = Array.isArray(msg.messages) ? msg.messages : [];
        if (tab === 'chat') render();
        return;
      case 'chat': {
        const m = msg.msg;
        if (!m) return;
        S.chat.push(m);
        if (S.chat.length > 200) S.chat.shift();
        const box = panel.querySelector('.chat');
        if (box && box.scrollHeight - box.scrollTop - box.clientHeight > 40 && m.uid !== cfg.uid) S.chatNew = true;
        const looking = panel.classList.contains('open') && tab === 'chat';
        if (m.uid !== cfg.uid && !looking) {
          S.unread++;
          notify(`${m.name || 'Alguém'}: ${m.text.length > 80 ? m.text.slice(0, 80) + '…' : m.text}`);
        }
        render();
        return;
      }
      case 'lobby': {
        const missing = new Set(msg.missing || []);
        if (missing.size) cfg.savedJams = cfg.savedJams.filter((j) => !missing.has(j.code));
        S.lobby = msg.rooms || [];
        for (const j of S.lobby) rejoinIfBack(j);
        if (!inJam()) render();
        return;
      }
      case 'lobby:update': {
        // Uma Jam salva da lista mudou (ligou, desligou, gente entrou): atualiza sem precisar recarregar.
        const j = msg.room;
        if (!j || !j.code) return;
        const list = (S.lobby || []).filter((x) => x.code !== j.code);
        const idx = (S.lobby || []).findIndex((x) => x.code === j.code);
        list.splice(idx < 0 ? list.length : idx, 0, j);
        S.lobby = list;
        rejoinIfBack(j);
        if (!inJam()) render();
        return;
      }
      case 'state': {
        const prevUri = S.room && S.room.playback.item && S.room.playback.item.uri;
        const wasPlaying = S.room && S.room.playback.playing;
        S.room = msg.state;
        if (S.room.saved) rememberJam(S.room.code, S.room.saved.name);
        const pb = S.room.playback;
        const by = pb.by;
        if (wasPlaying != null && pb.item && pb.playing !== wasPlaying && by && by.uid !== cfg.uid) {
          notify(`Jam: ${by.name || 'alguém'} ${pb.playing ? 'voltou a tocar' : 'pausou para todos'}`);
        }
        S.receivedAt = Date.now();
        const uri = S.room.playback.item && S.room.playback.item.uri;
        if (uri !== prevUri && S.loadingUri !== uri) S.loadingUri = null;
        S.awaitSeekUntil = 0; // a sala respondeu: aplica o estado novo
        {
          const pb = S.room.playback || {};
          const key = `${pb.item && pb.item.id}|${pb.playing}|${pb.positionMs}|${pb.at}`;
          if (key !== S.playbackKey) (S.playbackKey = key), (S.playbackAt = Date.now()); // a sala mudou de posição
        }
        if (HOST.prefetch && S.room.queue[0]) HOST.prefetch(S.room.queue[0].uri);
        applySync(true);
        scheduleLocalEnd();
        render();
        return;
      }
      case 'members':
        if (S.room) {
          S.room.members = msg.members;
          renderMembers();
        }
        return;
      case 'left':
        S.room = null;
        S.wantRoom = '';
        cfg.lastRoom = '';
        requestLobby();
        render();
        return;
      case 'kicked':
        // Jam salva desligada pelo dono: lembra dela para entrar sozinho quando ela religar.
        if (msg.off && S.room) cfg.offRoom = JSON.stringify({ code: S.room.code, at: Date.now() });
        S.room = null;
        S.wantRoom = '';
        cfg.lastRoom = '';
        notify(msg.reason || 'Você saiu da Jam');
        requestLobby();
        render();
        return;
      case 'error':
        if (S.authBusy && ['invalid', 'taken', 'badlogin', 'limit', 'account'].includes(msg.code)) {
          S.authBusy = false;
          S.authErr = msg.error;
          render();
        }
        notify('Jam: ' + msg.error, true);
        if (msg.code === 'notfound' || msg.code === 'off' || msg.code === 'kicked' || msg.code === 'update' || msg.error === 'Sala não encontrada') {
          S.wantRoom = '';
          cfg.lastRoom = '';
          render();
        }
        return;
      case 'match':
        S.match = msg;
        if (tab === 'match') render();
        return;
      case 'beeps':
        if (msg.on) startBeeps(msg.by);
        else stopBeeps();
        return;
      case 'lab':
        S.lab = msg;
        S.labAt = Date.now();
        S.labSrv = [...(S.labSrv || []), { loopLag: msg.server && msg.server.loopLag, mem: msg.server && msg.server.mem }].slice(-90);
        if (tab === 'lab') render();
        renderLab();
        return;
      case 'account':
        if (msg.token) cfg.token = msg.token;
        if (!msg.user) cfg.token = '';
        if (msg.expired) notify('Jam: sua sessão expirou, entre na conta de novo');
        S.account = msg.user || null;
        if (msg.user) cfg.uid = msg.user.uid;
        else computeUid(); // sem conta: volta para o uid da chave do PC
        S.authBusy = false;
        S.authErr = '';
        if (msg.user && S.authMode) {
          notify(`Jam: você entrou como ${msg.user.username}`);
          S.authMode = null;
        }
        requestLobby();
        render();
        return;
      case 'ack':
        if (msg.op === 'queue:add') notify(msg.added ? `Jam: ${msg.added} música(s) adicionada(s)` : 'Jam: nada adicionado');
        return;
    }
  }

  // ---------------- leitura do player local ----------------
  function currentItem() {
    const d = P.data || {};
    return d.item || d.track || null;
  }
  function currentUri() {
    const it = currentItem();
    return it && it.uri;
  }
  function spotifyImage(url) {
    if (!url) return '';
    if (url.startsWith('spotify:image:')) return 'https://i.scdn.co/image/' + url.slice('spotify:image:'.length);
    return url.startsWith('https://') ? url : '';
  }
  function itemFromPlayer() {
    const it = currentItem();
    if (!it) return null;
    const md = it.metadata || {};
    const artists = (it.artists && it.artists.map((a) => a.name).join(', ')) || md.artist_name || '';
    return {
      uri: it.uri,
      name: it.name || md.title || '',
      artists,
      image: spotifyImage(md.image_url || md.image_large_url || (it.images && it.images[0] && it.images[0].url)),
      durationMs: (it.duration && it.duration.milliseconds) || Number(md.duration) || P.getDuration() || 0,
    };
  }

  function guard(ms = 1500) {
    S.guardUntil = Date.now() + ms;
  }

  // O que a própria Jam mandou o player fazer por último. Play/pause que não bate com isso foi a pessoa.
  // Guarda o último play e o último pause que a Jam mandou, separados: o evento de um pause nosso
  // pode chegar depois do play seguinte e ainda assim é nosso, não da pessoa.
  function intend(what) {
    S.intent = what;
    S.intentAt = Date.now();
    (S.intents = S.intents || {})[what] = Date.now();
  }
  const ourIntent = (playing, ms = 2500) => {
    const at = S.intents && S.intents[playing ? 'play' : 'pause'];
    return !!at && Date.now() - at < ms;
  };
  const playerReady = () => !!(Spicetify.Player && Spicetify.Player.origin);
  function localPlay() {
    if (!playerReady()) return;
    jlog('tocar (local)', { pos: Math.round(progress()) });
    intend('play');
    P.play();
  }
  function localPause() {
    if (!playerReady()) return;
    setRate(1);
    jlog('pausar (local)', { pos: Math.round(progress()) });
    intend('pause');
    P.pause();
  }
  function localSeek(ms) {
    jlog('seek (correção)', { de: Math.round(progress()), para: Math.round(ms), drift: S.drift == null ? null : Math.round(S.drift), seekLat: Math.round(lat()) });
    S.seekCount++;
    setRate(1);
    guard();
    S.lastSeekAt = Date.now();
    S.pendingSeekCheck = { target: ms, at: Date.now() };
    P.seek(Math.max(0, Math.round(ms)));
  }
  // Começa a tocar a partir do pause no ponto certo. Usa a latência de começar (não a do seek com a música
  // tocando) e aprende com o resultado.
  function startFromPause(pos) {
    jlog('começar do pause', { pos: Math.round(pos), startLat: Math.round(startLat()) });
    localSeek(pos + startLat());
    S.pendingSeekCheck = null; // não ensina a latência do seek
    localPlay();
    S.pendingStartCheck = { at: Date.now() };
    markResume();
  }
  function localLoad(uri) {
    if (!playerReady()) return; // Spotify ainda abrindo: tenta no próximo ciclo
    jlog('carregar música', { uri });
    setRate(1);
    intend('play');
    guard(4000);
    S.loadingUri = uri;
    S.loadingSince = Date.now();
    try {
      P.playUri(uri);
    } catch (e) {
      console.error('[Jam] playUri falhou', e);
    }
  }

  // ---------------- correção suave (só onde dá para mudar a velocidade: YouTube Music) ----------------
  // Erro pequeno: toca 2,5% ou 5% mais rápido/devagar até acertar, sem o corte de um seek.
  const NUDGE_MAX = 400; // ms: acima disso um seek resolve melhor
  function setRate(r) {
    if (!HOST.setRate || (S.rate || 1) === r) return;
    S.rate = r;
    HOST.setRate(r);
  }
  // Devolve true se cuidou do erro (o applySync não precisa de seek).
  function nudge(drift) {
    const a = Math.abs(drift);
    if (a > NUDGE_MAX) {
      setRate(1);
      return false;
    }
    if (S.pendingSeekCheck || S.pendingStartCheck) {
      setRate(1); // medindo o atraso do último seek: não mexe
      return true;
    }
    const going = (S.rate || 1) !== 1 && drift > 0 === S.rate < 1;
    if (a <= 8 || (!going && a <= (S.calib ? 12 : 25))) setRate(1);
    else setRate(1 + (drift > 0 ? -1 : 1) * (a > 150 ? 0.05 : 0.025));
    return true;
  }

  // ---------------- o coração: sincronia ----------------
  // Posição esperada agora = posição no instante `at` + tempo decorrido no relógio do servidor.
  function expectedPosition() {
    const p = S.room.playback;
    const dur = (p.item && p.item.durationMs) || Infinity;
    if (!p.playing) return Math.min(p.positionMs, dur);
    return Math.min(dur, p.positionMs + (serverNow() - p.at) + cfg.offset);
  }
  // Últimos instantes da faixa da sala: não corrige nada, só deixa acabar (e carrega a próxima).
  // Recomendação no fim da fila: um PC só (o anfitrião, ou o primeiro online se ele não estiver)
  // deixa o Spotify emendar a recomendação e avisa a sala; os outros param e esperam.
  const autoplayOn = () => !!S.room && (S.room.settings || {}).autoplay !== false;
  function autoplayLeader() {
    const ms = (S.room && S.room.members) || [];
    // O servidor só aceita a recomendação de quem pode controlar a reprodução.
    const r = S.room || {};
    const ctl = (u) => u === r.hostUid || (r.cohosts || []).includes(u) || !!perms().control;
    const ok = (m) => m.online && !m.ad && (!m.device || m.synced) && ctl(m.uid);
    const l = ms.find((m) => m.uid === S.room.hostUid && ok(m)) || ms.find(ok);
    return !!l && l.uid === cfg.uid;
  }
  const letAutoplay = () => autoplayOn() && !S.room.queue.length && autoplayLeader();
  function roomEnded() {
    const p = S.room && S.room.playback;
    const dur = p && p.item && p.item.durationMs;
    if (!dur) return false;
    if (p.playing) return expectedPosition() >= dur - 3000;
    return p.positionMs >= dur - 1500 && serverNow() - p.at < 20000;
  }
  function sendAutoplay() {
    const uri = currentUri();
    if (!uri || !ITEM_RE.test(uri) || S.autoplaySent === uri) return false;
    const it = itemFromPlayer();
    if (!it) return false;
    S.autoplaySent = uri;
    send({ t: 'autoplay', item: it, playing: P.isPlaying(), pos: Math.round(progress()), at: Math.round(serverNow()) });
    return true;
  }

  function nearRoomEnd(ms = 2000) {
    const p = S.room && S.room.playback;
    const dur = p && p.item && p.item.durationMs;
    return !!(p && p.playing && dur && expectedPosition() >= dur - ms);
  }

  // Uns 250 ms antes da faixa acabar, a Jam mesma carrega a próxima da fila. Assim o Spotify não escolhe
  // outra música sozinho e ninguém precisa pausar/esperar: o servidor começa a próxima no instante do fim.
  function scheduleLocalEnd() {
    BgTimer.clear(S.endTimer);
    S.endTimer = null;
    const p = S.room && S.room.playback;
    if (!p || !p.playing || !p.item || !p.item.durationMs || S.remote) return;
    const next = S.room.queue[0];
    if (!next) return;
    const endServer = p.at + (p.item.durationMs - p.positionMs) - cfg.offset;
    const fireIn = endServer - serverNow() - 250;
    if (fireIn < -1500 || fireIn > 3600e3) return;
    const id = p.item.id;
    S.endTimer = BgTimer.timeout(() => {
      if (!inJam() || S.remote) return;
      const r = S.room.playback;
      const q = S.room.queue[0];
      if (r.playing && r.item && r.item.id === id && q && q.uri === next.uri && currentUri() === r.item.uri) {
        S.preloaded = next.uri;
        localLoad(next.uri);
      }
    }, Math.max(0, fireIn));
  }

  const lat = () => (S.device ? S.remoteLatency : S.seekLatency);
  const startLat = () => (S.device ? S.remoteLatency : S.startLatency);
  const markResume = () => {
    if (S.device) S.resumeCheck = { at: Date.now(), left: 2 };
  };
  const DRIFT_TOLERANCE = 120; // ms: abaixo disso não mexe (seek tem custo audível)
  const SEEK_COOLDOWN = 2000;
  const FINE_TOLERANCE = 35; // ms: erro pequeno e estável que vale um ajuste fino
  const CALIB_TOLERANCE = 15; // ms: logo depois do ajuste manual de eco
  const AUDIBLE_DRIFT = 80; // ms: acima disso já dá para perceber (faixa verde do Lab); corrige em ~3 s

  // Spotify Connect: com a mesma conta tocando no celular/TV, o player deste PC passa a controlar
  // aquele aparelho. Com "sincronizar em outro aparelho" ligado, a Jam segue mandando nele daqui
  // (o som sai lá). Desligado, a Jam não mexe em nada (S.remote), para não brigar com o celular.
  function remoteDevice() {
    try {
      const a = Spicetify.Platform.ConnectAPI.state.activeDevice;
      if (a && a.isLocal === false) return a.name || 'outro aparelho';
    } catch {}
    return null;
  }
  function checkDevice(force) {
    const r = remoteDevice();
    const key = `${r}|${cfg.syncRemote}`;
    if (key === S.deviceKey && !force) return;
    const first = S.deviceKey == null;
    S.deviceKey = key;
    const wasDevice = S.device;
    const wasRemote = S.remote;
    S.device = r;
    S.deviceAt = Date.now();
    S.remote = r && !cfg.syncRemote ? r : null;
    S.wasPlaying = false;
    S.drift = null;
    S.smallDriftTicks = 0;
    if (inJam()) {
      send({ t: 'away', device: r, synced: !!(r && cfg.syncRemote) });
      if (!first) {
        if (S.remote) notify(`Jam pausada neste PC: você está ouvindo em ${r}. Toque de novo pelo PC para voltar a sincronizar.`);
        else if (r && r !== wasDevice) notify(`Jam: tocando em ${r}, continua sincronizado por este PC`);
        else if (!r && (wasDevice || wasRemote)) notify('Jam: de volta neste PC, sincronizando');
      }
      if (!S.remote) {
        markResume();
        applySync(true);
      }
    }
    render();
  }

  function applySync(fromState) {
    if (!inJam() || S.remote) return;
    if (busy()) {
      S.drift = null; // anúncio: espera acabar e só então volta para o ponto da sala
      setRate(1);
      return;
    }
    const p = S.room.playback;

    if (!p.item) {
      S.wasPlaying = false;
      if (P.isPlaying() && fromState) localPause();
      S.drift = null;
      return;
    }

    const localUri = currentUri();
    const expected = expectedPosition();
    const dur = p.item.durationMs || P.getDuration() || 0;

    if (S.localPick && (p.item.uri === S.localPick.uri || Date.now() > S.localPick.until)) S.localPick = null;
    // Música errada carregada.
    if (localUri !== p.item.uri) {
      S.wasPlaying = false;
      // Esta pessoa acabou de escolher esta música: espera a sala trocar, sem voltar para a anterior.
      if (S.localPick && localUri === S.localPick.uri) return;
      const nextQ = S.room.queue[0];
      // A Jam já carregou a próxima (fim da faixa pelo relógio do próprio player): espera o servidor trocar.
      if (p.playing && nextQ && localUri === nextQ.uri && S.preloaded === nextQ.uri && Date.now() - S.loadingSince < 10000) return;
      // Fila acabou e o Spotify deste PC emendou uma recomendação: ela vira a música da Jam.
      if (letAutoplay() && roomEnded() && localUri && !S.loadingUri && !quietSync()) {
        sendAutoplay();
        return;
      }
      // Fila acabou e a sala parou no fim: só fica parado, não recarrega a última música.
      if (!p.playing && dur && p.positionMs >= dur - 1500) {
        if (P.isPlaying()) localPause();
        return;
      }
      // Fim da faixa: o Spotify local pode ter pulado sozinho alguns ms antes do servidor. Só pausa e espera.
      if (p.playing && dur && expected >= dur - 2000) {
        const next = S.room.queue[0];
        if (next && localUri === next.uri) return; // já carregamos a próxima: espera o servidor trocar
        if (next) {
          if (S.loadingUri !== next.uri) {
            S.preloaded = next.uri;
            localLoad(next.uri);
          }
          return;
        }
        if (P.isPlaying()) localPause(); // fila vazia: para no fim
        return;
      }
      const loadingStale = Date.now() - S.loadingSince > 6000;
      if (S.loadingUri !== p.item.uri || loadingStale) {
        localLoad(p.item.uri);
        if (p.playing && expected < -150) holdUntilStart(p);
      }
      return;
    }
    S.loadingUri = null;

    // YouTube Music: a fila traz a duração arredondada em segundos. Quem controla manda a exata, uma vez.
    if (HOST.refineDuration && dur && !p.item.durExact && S.refined !== p.item.id && canControl() && !stalled()) {
      const real = Math.round(P.getDuration() || 0);
      if (real > 0) {
        S.refined = p.item.id;
        if (Math.abs(real - dur) > 30 && Math.abs(real - dur) <= 2000) send({ t: 'duration', uri: p.item.uri, ms: real });
      }
    }

    // Pausado na sala: todo mundo parado exatamente no mesmo ponto (ajustar parado não se ouve),
    // assim o próximo play começa junto, sem pulo.
    if (!p.playing) {
      S.wasPlaying = false;
      setRate(1);
      if (P.isPlaying()) localPause();
      // Parada no fim (fila acabou): fica 1 s antes do fim, senão o Spotify pula para outra música.
      const stopAt = dur ? Math.min(p.positionMs, dur - 1000) : p.positionMs;
      const ps = S.pausedSeek;
      const fresh = ps && ps.target === Math.round(stopAt) && Date.now() - ps.at < (S.device ? 2500 : 1000);
      if (!P.isPlaying() && Math.abs(progress() - stopAt) > 60 && !fresh) {
        guard();
        S.pausedSeek = { target: Math.round(stopAt), at: Date.now() };
        P.seek(Math.max(0, Math.round(stopAt)));
      }
      S.drift = null;
      return;
    }

    // Início agendado no futuro: fica parado no ponto certo e dispara exatamente na hora.
    if (expected < 0) {
      const startKey = `${p.item.id}|${p.at}|${p.positionMs}`;
      if (S.startDone === startKey) return; // este início já disparou (o timer sai 40 ms antes)
      const freshLoad = Date.now() - (S.loadingSince || 0) < 4000;
      // Já tocando esta faixa (ex.: alguém pulou para outro ponto): sem pause/play, só acerta na hora.
      // Música recém-carregada: fica parada no ponto certo até a hora.
      const rolling = P.isPlaying() && -expected < 1500 && !freshLoad;
      if (!rolling) {
        S.wasPlaying = false;
        if (P.isPlaying()) localPause();
        if (Math.abs(progress() - p.positionMs) > 300) localSeek(p.positionMs);
      }
      // Um timer por início. Os ciclos seguintes não o cancelam (antes cancelavam a cada 500 ms e, se um
      // ciclo seguisse outro caminho, o início se perdia e a música entrava ~1 s atrasada). Na hora ele
      // confere se a sala ainda é a mesma.
      if (S.startTimerKey === startKey) return;
      BgTimer.clear(S.startTimer);
      S.startTimerKey = startKey;
      S.startTimer = BgTimer.timeout(() => {
        S.startTimerKey = null;
        const r = inJam() && !S.remote && S.room.playback;
        if (!r || !r.playing || !r.item || `${r.item.id}|${r.at}|${r.positionMs}` !== startKey || currentUri() !== r.item.uri) return; // a sala mudou: o laço decide
        S.startDone = startKey;
        if (P.isPlaying()) localSeek(Math.max(0, expectedPosition()) + lat());
        else startFromPause(Math.max(0, expectedPosition()));
      }, Math.max(0, -expected - 40));
      return;
    }

    // A duração da sala pode ser um pouco maior que a do áudio. Pelo relógio do próprio player,
    // ~300 ms antes de acabar a Jam carrega a próxima, antes do Spotify tocar outra coisa sozinho.
    const nextQ = S.room.queue[0];
    const ldur = P.getDuration();
    if (p.playing && nextQ && P.isPlaying() && ldur > 0 && S.preloadFor !== p.item.id) {
      const left = ldur - progress();
      if (left < 1500) {
        S.preloadFor = p.item.id;
        const itemId = p.item.id;
        BgTimer.timeout(() => {
          const r = S.room && S.room.playback;
          const q = S.room && S.room.queue[0];
          if (inJam() && !S.remote && r && r.item && r.item.id === itemId && q && currentUri() === r.item.uri) {
            S.preloaded = q.uri;
            localLoad(q.uri);
          }
        }, Math.max(0, left - 300));
      }
    } else if (p.playing && !nextQ && !letAutoplay() && P.isPlaying() && ldur > 0 && S.preloadFor !== p.item.id) {
      // Fila vazia: pausa um instante antes do fim, senão o Spotify emenda uma recomendação.
      const left = ldur - progress();
      if (left < 1500) {
        S.preloadFor = p.item.id;
        const itemId = p.item.id;
        BgTimer.timeout(() => {
          const r = S.room && S.room.playback;
          if (inJam() && !S.remote && r && r.item && r.item.id === itemId && !S.room.queue.length && !letAutoplay() && currentUri() === r.item.uri && P.isPlaying()) localPause();
        }, Math.max(0, left - 200));
      }
    }

    // Fim da faixa: o Spotify pode parar ou voltar ao 0:00 sozinho. Não corrige (corrigir = pular para o
    // fim de novo, em loop). A troca vem do servidor, e a próxima já é carregada por scheduleLocalEnd.
    if (nearRoomEnd(1500)) {
      S.drift = null;
      setRate(1);
      return;
    }

    // Sem buffer (internet lenta): não adianta corrigir nem confundir com um pulo da pessoa.
    if (stalled()) {
      S.drift = null;
      return;
    }

    if (!P.isPlaying()) {
      // Parou sem a Jam mandar (e não é o fim da faixa): foi a pessoa. Pausa para todos.
      const nearEnd = dur && expected >= dur - 2000;
      if (S.wasPlaying && !ourIntent(false, 4000) && !nearEnd && !quietSync() && Date.now() - S.loadingSince > 4000) {
        S.wasPlaying = false;
        send({ t: 'cmd', op: 'pause', pos: Math.round(progress()), at: Math.round(serverNow()) });
        return;
      }
      if (ourIntent(true, 1500)) return; // acabou de mandar tocar: dá tempo do player reagir
      startFromPause(expected);
      return;
    }
    S.wasPlaying = true;

    const drift = progress() - expected;
    S.drift = drift;

    // Posição bem longe da sala sem a Jam ter mexido: a pessoa pulou/voltou a música (no PC ou no
    // celular). Vira um seek da sala, em vez de a Jam puxar de volta. Pelo relógio da sala, não pelo
    // tick anterior: no celular o player às vezes some por um instante e o pulo se perderia.
    if (
      !HOST.takeUserSeek && // lá o pulo vem do evento do próprio player (detectUserSeek)
      Math.abs(drift) > 2500 &&
      !quietSync() &&
      Date.now() >= S.guardUntil &&
      Date.now() - S.lastSeekAt > 3000 &&
      Date.now() - S.loadingSince > 4000 &&
      Date.now() - (S.deviceAt || 0) > 5000 &&
      Date.now() - (S.playbackAt || 0) > 3000 && // foi a sala que mudou: ainda estamos indo para lá
      !nearRoomEnd(3000) &&
      canControl()
    ) {
      const ms = Math.round(progress());
      S.lastSeekAt = Date.now(); // não repete enquanto o servidor responde
      S.awaitSeekUntil = Date.now() + 2000;
      S.resumeCheck = null;
      send({ t: 'cmd', op: 'seek', ms });
      return;
    }

    // Mede o resultado do último começo a partir do pause (startFromPause).
    if (S.pendingStartCheck && Date.now() - S.pendingStartCheck.at > 1200) {
      if (!S.device) {
        S.startLatency = Math.max(0, Math.min(400, S.startLatency - drift * 0.5));
        LS.set(KEY('startLatency'), String(Math.round(S.startLatency)));
      }
      S.pendingStartCheck = null;
    }

    // Mede o resultado do último seek para aprender a latência do seek deste PC.
    if (S.pendingSeekCheck && Date.now() - S.pendingSeekCheck.at > (S.device ? 1700 : 1200)) {
      const err = -drift; // positivo = ficamos atrás
      if (S.device) S.remoteLatency = Math.max(0, Math.min(1500, S.remoteLatency + err * 0.5));
      else {
        // Com correção por velocidade basta chegar perto: a demora do carregamento varia muito de um pulo para
        // outro e, aprendida inteira, fazia o próximo entrar adiantado.
        const e2 = HOST.setRate ? Math.max(-100, Math.min(100, err)) : err;
        S.seekLatency = Math.max(0, Math.min(HOST.setRate ? 200 : 600, S.seekLatency + e2 * 0.5));
        LS.set(KEY('seekLatency'), String(Math.round(S.seekLatency)));
      }
      S.pendingSeekCheck = null;
    }

    // Outro aparelho logo depois do play: o celular começa alguns instantes depois do comando.
    // Confere quando a posição dele já chegou e acerta até 2 vezes, sem esperar o intervalo normal.
    if (S.device && S.resumeCheck) {
      const rc = S.resumeCheck;
      if (Date.now() - rc.at < 1800) return;
      if (Math.abs(drift) > 120 && rc.left > 0) {
        localSeek(expected + lat());
        rc.left--;
        rc.at = Date.now();
        return;
      }
      S.resumeCheck = null;
    }

    if (HOST.setRate) {
      if (S.calib && Date.now() > S.calib.until) S.calib = null;
      if (nudge(drift)) return;
      S.calib = null; // erro grande: o seek abaixo resolve
    }

    // Logo depois do ajuste manual: corrige até erros pequenos (±15 ms), até 3 vezes em ~9 s, para o
    // pulo cair onde a pessoa pediu.
    if (S.calib) {
      if (S.device || Date.now() > S.calib.until || S.calib.left <= 0 || Math.abs(drift) <= CALIB_TOLERANCE) {
        if (S.calib.left < 3) jlog('ajuste manual acertado', { drift: Math.round(drift), tentativas: 3 - S.calib.left });
        S.calib = null;
      } else if (Date.now() - S.lastSeekAt > 1500) {
        S.calib.left--;
        S.smallDriftTicks = 0;
        localSeek(expected + lat());
        return;
      } else return;
    }

    // Em outro aparelho o comando vai pela internet e a posição chega com atraso: tolera mais.
    const tol = S.device ? 200 : DRIFT_TOLERANCE;
    const cool = S.device ? 4000 : SEEK_COOLDOWN;
    if (Math.abs(drift) > tol && Date.now() - S.lastSeekAt > cool) {
      localSeek(expected + lat());
      S.smallDriftTicks = 0;
    } else if (!S.device && Math.abs(drift) > FINE_TOLERANCE) {
      // Erro pequeno mas constante: corrige uma vez, com calma, já usando a latência aprendida.
      S.smallDriftTicks = (S.smallDriftTicks || 0) + 1;
      const audible = Math.abs(drift) > AUDIBLE_DRIFT;
      if (S.smallDriftTicks >= (audible ? 6 : 8) && Date.now() - S.lastSeekAt > (audible ? 5000 : 15000)) {
        localSeek(expected + lat());
        S.smallDriftTicks = 0;
      }
    } else S.smallDriftTicks = 0;
  }

  // O Spotify começa a tocar a música assim que ela carrega. Se a sala marcou o início para daqui a pouco,
  // pausa logo que ela começar (confere a cada 40 ms), senão a pessoa ouve ~1 s e a música recomeça.
  function holdUntilStart(p) {
    const id = p.item.id;
    const startAt = p.at;
    const until = Date.now() + 4000;
    BgTimer.clear(S.holdTimer);
    S.holdTimer = BgTimer.interval(() => {
      const r = S.room && S.room.playback;
      if (!inJam() || S.remote || !r || !r.item || r.item.id !== id || r.at !== startAt || !r.playing || Date.now() > until || serverNow() > startAt - 120) {
        BgTimer.clear(S.holdTimer);
        return;
      }
      if (currentUri() === r.item.uri && P.isPlaying()) {
        BgTimer.clear(S.holdTimer);
        jlog('segura o início', { faltamMs: Math.round(startAt - serverNow()), pos: Math.round(progress()) });
        localPause();
      }
    }, 40);
  }

  // Loop de correção (no relógio do worker: não dorme com o Spotify em segundo plano).
  BgTimer.interval(() => {
    const now = Date.now();
    const gap = now - (S.lastLoopAt || now);
    S.lastLoopAt = now;
    if (gap > 1500) {
      // Timers freados mesmo assim: a comparação com o ciclo anterior não vale e nada vai para a sala.
      S.quietUntil = now + 3000;
      S.lastTick = {};
      jlog('ciclo atrasado', { intervaloMs: gap, oculta: document.hidden, worker: BgTimer.worker() });
    }
    if (!inJam()) setRate(1);
    else if (HOST.busy) {
      // Conta para a sala que está num anúncio: quem escolhe a próxima recomendação passa a ser outra pessoa.
      const me = (S.room.members || []).find((m) => m.uid === cfg.uid);
      if (me && !!me.ad !== busy() && now - (S.adSentAt || 0) > 1000) {
        S.adSentAt = now;
        send({ t: 'ad', on: busy() });
      }
    }
    if (busy() !== !!S.wasBusy) {
      S.wasBusy = !S.wasBusy;
      jlog('anúncio', { tocando: S.wasBusy });
      S.lastTick = {};
      if (!S.wasBusy) S.quietUntil = now + 3000; // acabou: só volta para o ponto da sala, sem mandar nada
      render();
    }
    checkDevice();
    watchTimestamps();
    // A cada 4 ciclos (2 s) vão também as métricas do Jam Sync Lab, mesmo pausado ou em outro aparelho.
    S.reportTick = ((S.reportTick || 0) + 1) % 4;
    const labDue = S.reportTick === 0;
    if (!syncTick(labDue) && labDue && inJam()) send({ t: 'report', drift: S.remote ? null : S.drift, lab: labMetrics() });
  }, 500);
  // Um ciclo de correção. Devolve true se mandou o report (com as métricas do Lab, se labDue).
  function syncTick(labDue) {
    if (!inJam() || S.remote) return false;
    if (detectUserSeek()) return false;
    if (Date.now() < (S.awaitSeekUntil || 0)) return false; // pulo da pessoa enviado: espera a sala responder
    applySync(false);
    (S.driftLog = S.driftLog || []).push([Date.now(), S.drift == null ? null : Math.round(S.drift)]);
    if (S.driftLog.length > 1200) S.driftLog.shift();
    let sent = false;
    if (S.drift != null) {
      send(labDue ? { t: 'report', drift: S.drift, lab: labMetrics() } : { t: 'report', drift: S.drift });
      sent = true;
    }
    renderSyncBadge();
    return sent;
  }

  // Métricas para o Jam Sync Lab: RTT, jitter (desvio padrão do RTT), precisão do relógio etc.
  // Demora da saída de som (experimento, só medição): o Chromium do Spotify estima quanto o som leva do
  // player até a caixa/fone (buffer do Windows, placa, Bluetooth). Ainda não entra na sincronia: vai para o
  // Lab e o log, para comparar com o ajuste manual que tirou o eco. Mede ao abrir, quando muda o aparelho
  // de som e a cada 60 s; abre um AudioContext mudo, lê e fecha.
  async function measureOutputLatency() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || S.outLatBusy) return;
    S.outLatBusy = true;
    let ctx = null;
    try {
      ctx = new AC({ latencyHint: 'playback' });
      if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 500))]);
      await new Promise((r) => setTimeout(r, 300)); // o outputLatency só se firma com o contexto rodando
      const out = Number.isFinite(ctx.outputLatency) ? Math.round(ctx.outputLatency * 1000) : null;
      const base = Number.isFinite(ctx.baseLatency) ? Math.round(ctx.baseLatency * 1000) : null;
      const prev = S.outLat;
      S.outLat = { out, base, rate: ctx.sampleRate, state: ctx.state, at: Date.now() };
      if (!prev || prev.out !== out || prev.base !== base) jlog('saída de som', { saidaMs: out, baseMs: base, taxa: ctx.sampleRate, estado: ctx.state });
    } catch (e) {
      if (!S.outLat) jlog('saída de som', { erro: String((e && e.message) || e) });
    } finally {
      S.outLatBusy = false;
      if (ctx) ctx.close().catch(() => {});
    }
  }
  setTimeout(measureOutputLatency, 3000);
  setInterval(measureOutputLatency, 60000);
  try {
    navigator.mediaDevices.addEventListener('devicechange', () => setTimeout(measureOutputLatency, 1000));
  } catch {}

  // ---------------- teste de eco com bipes ----------------
  // Cada PC toca um bipe curto no começo de cada segundo do relógio do servidor, adiantado pelo ajuste manual,
  // como a música. O bipe sai pelo mesmo fone/caixa que o Spotify, então tem a mesma demora: quando os bipes
  // dos PCs viram um só, o ajuste também tira o eco da música. Cada PC tem um som, para saber quem está na frente.
  const BEEP_VOICES = [
    { name: 'agudo', hz: 1760 },
    { name: 'grave', hz: 660 },
    { name: 'médio', hz: 1100 },
    { name: 'bem grave', hz: 440 },
  ];
  function beepVoice() {
    const ms = ((S.room && S.room.members) || []).filter((m) => m.online !== false);
    const i = Math.max(0, ms.findIndex((m) => m.uid === cfg.uid));
    return BEEP_VOICES[i % BEEP_VOICES.length];
  }
  function startBeeps(by) {
    stopBeeps(true);
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC({ latencyHint: 'interactive' });
    ctx.resume().catch(() => {});
    let last = Math.floor(serverNow() / 1000) * 1000;
    const tick = () => {
      if (ctx.state !== 'running') return ctx.resume().catch(() => {});
      const voice = beepVoice();
      const now = serverNow();
      // agenda os bipes dos próximos 400 ms (recalcula a cada 100 ms: o ajuste vale na hora)
      for (let s = last + 1000; s <= now + 400 + cfg.offset; s += 1000) {
        const when = ctx.currentTime + (s - cfg.offset - now) / 1000;
        last = s;
        if (when < ctx.currentTime + 0.005) continue;
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.frequency.value = voice.hz;
        g.gain.setValueAtTime(0, when);
        g.gain.linearRampToValueAtTime(0.35, when + 0.003);
        g.gain.exponentialRampToValueAtTime(0.001, when + 0.06);
        o.connect(g).connect(ctx.destination);
        o.start(when);
        o.stop(when + 0.07);
      }
    };
    S.beeps = { ctx, timer: setInterval(tick, 100), stopAt: setTimeout(() => stopBeeps(), 60000) };
    tick();
    jlog('bipes de teste', { ligado: true, por: by || null, som: beepVoice().name, ajusteManualMs: cfg.offset });
    notify(`Jam: bipes de teste ligados${by ? ' por ' + by : ''} (o seu é o ${beepVoice().name})`);
    render();
  }
  function stopBeeps(quiet) {
    if (!S.beeps) return;
    clearInterval(S.beeps.timer);
    clearTimeout(S.beeps.stopAt);
    S.beeps.ctx.close().catch(() => {});
    S.beeps = null;
    if (!quiet) {
      jlog('bipes de teste', { ligado: false, ajusteManualMs: cfg.offset });
      render();
    }
  }

  function labMetrics() {
    const rtts = S.clockSamples.map((x) => x.rtt);
    const avg = rtts.length ? rtts.reduce((a, b) => a + b, 0) / rtts.length : 0;
    const jitter = rtts.length > 1 ? Math.sqrt(rtts.reduce((a, b) => a + (b - avg) * (b - avg), 0) / rtts.length) : 0;
    return { rtt: S.rtt, jitter, offset: S.clockOffset, precision: S.rtt / 2, seekLat: lat(), seeks: S.seekCount, remote: !!S.device, manual: cfg.offset, outLat: S.outLat ? S.outLat.out : null, baseLat: S.outLat ? S.outLat.base : null };
  }

  // ---------------- Jam Match ----------------
  // O gosto vem da biblioteca do próprio Spotify (músicas curtidas e artistas seguidos). A Web API de
  // "Top" responde 429 no app desktop, então não dá para depender dela.
  async function buildMatchProfile() {
    const L = Spicetify.Platform && Spicetify.Platform.LibraryAPI;
    if (!L) return null;
    const id = (u) => String(u || '').split(':')[2] || '';
    const img = (t) => {
      const u = (t.album && t.album.images && t.album.images[0] && t.album.images[0].url) || '';
      const m = u.match(/(?:image:|\/image\/)([a-f0-9]{40})/);
      return m ? m[1] : '';
    };
    const tr = await L.getTracks({ limit: 400, offset: 0 }).catch(() => ({ items: [] }));
    const ar = await L.getContents({ filters: ['1'], limit: 300, offset: 0 }).catch(() => ({ items: [] }));
    const tracks = (tr.items || [])
      .filter((t) => /^spotify:track:/.test(t.uri))
      .map((t) => {
        const a = (t.artists && t.artists[0]) || {};
        return [id(t.uri), t.name || '', id(a.uri), a.name || '', img(t), (t.duration && t.duration.milliseconds) || 0];
      });
    const artists = (ar.items || []).filter((a) => a.type === 'artist').map((a) => [id(a.uri), a.name || '']);
    return tracks.length || artists.length ? { tracks, artists } : null;
  }
  // onlyIfChanged: conferência de 30 s; só manda se a biblioteca mudou (curtiu/descurtiu, seguiu artista).
  async function sendMatchProfile(onlyIfChanged) {
    if (!inJam() || !HAS_MATCH) return;
    if (!cfg.matchOn) return onlyIfChanged === true ? undefined : send({ t: 'match:profile', off: true });
    try {
      S.matchProfile = await buildMatchProfile();
      S.matchProfileAt = Date.now();
      if (!S.matchProfile || !inJam()) return;
      const key = JSON.stringify(S.matchProfile);
      if (onlyIfChanged === true && key === S.matchSentKey && S.matchSentRoom === S.room.code) return;
      S.matchSentKey = key;
      S.matchSentRoom = S.room.code;
      send({ t: 'match:profile', ...S.matchProfile });
    } catch {}
  }
  setInterval(() => sendMatchProfile(true), 30000); // Jam Match: confere a biblioteca a cada 30 s

  function matchHtml() {
    const r = S.room;
    const me = cfg.uid;
    const memb = (uid) => (r.members || []).find((m) => m.uid === uid) || { uid, name: 'Alguém' };
    if (!cfg.matchOn) {
      return `<h3>Jam Match</h3><p class="muted">Você desligou o Jam Match. Ligue de novo para ver com quem da Jam seu gosto combina e as músicas que vocês curtem em comum.</p>
        <button class="b s" data-a="matchon" style="margin-top:8px">Ligar o Jam Match</button>`;
    }
    const M = S.match;
    if (!M || (M.participants || []).length < 2) {
      return `<h3>Jam Match</h3><p class="muted">Compara as músicas curtidas, os artistas que cada pessoa segue no Spotify, os gêneros e os artistas parecidos, e mostra a compatibilidade e as músicas em comum. Aparece quando houver pelo menos duas pessoas na Jam com o Match ligado.</p>`;
    }
    const bar = (pct) =>
      `<div class="mbar"><span style="width:${Math.max(2, pct)}%;background:${pct >= 60 ? 'var(--jam-green)' : pct >= 30 ? '#f5c518' : '#777'}"></span></div>`;
    const mine = M.pairs.filter((p) => p.a === me || p.b === me).sort((x, y) => y.pct - x.pct);
    const others = M.pairs.filter((p) => p.a !== me && p.b !== me).sort((x, y) => y.pct - x.pct);
    const pairRow = (p, solo) => {
      const ua = memb(p.a);
      const ub = memb(p.b);
      const other = p.a === me ? ub : ua;
      const who = solo ? `${avatar(other.name, other.uid, other.av)}<div class="t"><div class="n">${esc(other.name)}</div>` : `${avatar(ua.name, ua.uid, ua.av)}<div class="t"><div class="n">${esc(ua.name)} e ${esc(ub.name)}</div>`;
      const what = [
        p.artists.length ? `Curtem ${esc(p.artists.join(', '))}` : '',
        p.tracks ? `${p.tracks} música(s) curtida(s) em comum` : '',
        (p.genres || []).length ? `Gostam de ${esc(p.genres.join(', '))}` : '',
        (p.near || []).length ? `Artistas parecidos: ${esc(p.near.join(', '))}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      return `<div class="row match">${who}${bar(p.pct)}<div class="muted small">${what || 'Ainda nada em comum'}</div></div><b class="mpct">${p.pct}%</b></div>`;
    };
    const sug = (M.suggestions || []).filter((x) => !r.queue.some((q) => q.uri === x.uri) && !(r.playback.item && r.playback.item.uri === x.uri));
    return `<div class="mhead"><div><h3 style="margin:0">Jam Match</h3><div class="muted small">${M.participants.length} pessoas comparadas</div></div>${
      M.roomPct != null ? `<div class="mroom"><b>${M.roomPct}%</b><span class="muted small">a Jam combina</span></div>` : ''
    }</div>
      ${(M.roomGenres || []).length ? `<div class="mgen">${M.roomGenres.map((g) => `<span>${esc(g)}</span>`).join('')}</div>` : ''}
      ${mine.length ? `<h3>Você e…</h3>${mine.map((p) => pairRow(p, true)).join('')}` : ''}
      ${others.length ? `<h3>${mine.length ? 'Os outros' : 'Quem combina'}</h3>${others.slice(0, 10).map((p) => pairRow(p, false)).join('')}` : ''}
      <h3>Músicas em comum</h3>${
        sug.length
          ? sug
              .map(
                (x, i) => `<div class="row" data-mi="${i}"><img src="${esc(x.image)}"><div class="t"><div class="n">${esc(x.name)}</div><div class="muted">${esc(x.artists)} · ${
                  x.reason === 'curtida por' ? `curtida por ${esc(x.likedBy.join(', '))}` : 'de um artista que vocês curtem'
                }</div></div>${can('add') ? `<div class="acts">${ib('matchadd', IC.plus, 'Adicionar à fila da Jam')}</div>` : ''}</div>`
              )
              .join('')
          : '<p class="muted">Nada em comum ainda. Curtam mais músicas no Spotify!</p>'
      }`;
  }

  // ---------------- Jam Sync Lab (contas de desenvolvimento) ----------------
  function spark(vals, color, opts = {}) {
    const w = 280;
    const h = 56;
    const v = vals.map((x) => (x == null ? null : +x));
    const nums = v.filter((x) => x != null);
    if (nums.length < 2) return `<div class="muted small" style="height:${h}px;display:flex;align-items:center">Coletando…</div>`;
    let lo = Math.min(...nums, opts.zero ? 0 : Infinity);
    let hi = Math.max(...nums, opts.zero ? 0 : -Infinity);
    if (hi - lo < 1) hi = lo + 1;
    const X = (i) => (i / (v.length - 1)) * w;
    const Y = (x) => h - 4 - ((x - lo) / (hi - lo)) * (h - 8);
    let d = '';
    v.forEach((x, i) => {
      if (x == null) return;
      d += `${d && v[i - 1] != null ? 'L' : 'M'}${X(i).toFixed(1)},${Y(x).toFixed(1)}`;
    });
    const band = opts.band ? `<rect x="0" y="${Y(Math.min(hi, opts.band)).toFixed(1)}" width="${w}" height="${Math.max(0, Y(Math.max(lo, -opts.band)) - Y(Math.min(hi, opts.band))).toFixed(1)}" fill="#1db95422"/>` : '';
    const zero = opts.zero && lo < 0 && hi > 0 ? `<line x1="0" x2="${w}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}" stroke="#555" stroke-dasharray="3 3"/>` : '';
    return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${band}${zero}<path d="${d}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>
      <div class="sax muted small"><span>${Math.round(lo)}${opts.unit || ' ms'}</span><span>${Math.round(hi)}${opts.unit || ' ms'}</span></div>`;
  }
  // Várias pessoas no mesmo gráfico: escala comum e o ponto mais recente de todas alinhado à direita.
  function multiSpark(series, opts = {}) {
    const w = 280;
    const h = 56;
    const all = series.map((x) => x.vals.map((y) => (y == null ? null : +y)));
    const len = Math.max(0, ...all.map((v) => v.length));
    const nums = all.flat().filter((x) => x != null);
    if (len < 2 || nums.length < 2) return `<div class="muted small" style="height:${h}px;display:flex;align-items:center">Coletando…</div>`;
    let lo = Math.min(...nums, opts.zero ? 0 : Infinity);
    let hi = Math.max(...nums, opts.zero ? 0 : -Infinity);
    if (hi - lo < 1) hi = lo + 1;
    const X = (i) => (i / (len - 1)) * w;
    const Y = (x) => h - 4 - ((x - lo) / (hi - lo)) * (h - 8);
    const paths = all
      .map((v, k) => {
        const off = len - v.length;
        let d = '';
        v.forEach((x, i) => {
          if (x == null) return;
          d += `${d && v[i - 1] != null ? 'L' : 'M'}${X(i + off).toFixed(1)},${Y(x).toFixed(1)}`;
        });
        return d ? `<path d="${d}" fill="none" stroke="${series[k].color}" stroke-width="1.8" stroke-opacity=".95" vector-effect="non-scaling-stroke"/>` : '';
      })
      .join('');
    const band = opts.band ? `<rect x="0" y="${Y(Math.min(hi, opts.band)).toFixed(1)}" width="${w}" height="${Math.max(0, Y(Math.max(lo, -opts.band)) - Y(Math.min(hi, opts.band))).toFixed(1)}" fill="#1db95418"/>` : '';
    const zero = opts.zero && lo < 0 && hi > 0 ? `<line x1="0" x2="${w}" y1="${Y(0).toFixed(1)}" y2="${Y(0).toFixed(1)}" stroke="#555" stroke-dasharray="3 3"/>` : '';
    return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${band}${zero}${paths}</svg>
      <div class="sax muted small"><span>${Math.round(lo)}${opts.unit || ' ms'}</span><span>${Math.round(hi)}${opts.unit || ' ms'}</span></div>`;
  }
  // Uma cor fixa por pessoa (pela ordem na Jam) na visão "Juntos".
  const LAB_COLORS = ['#1ed760', '#509bf5', '#f573a0', '#ffa42b', '#b49bc8', '#4dd0e1', '#ffd54f', '#ff6e6e'];

  function labHtml() {
    const L = S.lab;
    if (!L) return `<h3>Jam Sync Lab</h3><p class="muted">Esperando as primeiras métricas do servidor (chegam a cada 2 s)…</p>`;
    const f = (x, u = ' ms') => (x == null ? '—' : `${Math.round(x)}${u}`);
    const sv = L.server || {};
    const cards = L.members
      .map((m) => {
        const c = m.cur || {};
        const hist = m.hist || [];
        const drifts = hist.map((x) => x.drift).filter((x) => x != null);
        const inTol = drifts.length ? Math.round((100 * drifts.filter((x) => Math.abs(x) <= 80).length) / drifts.length) : null;
        const absAvg = drifts.length ? drifts.reduce((a, b) => a + Math.abs(b), 0) / drifts.length : null;
        const q = inTol == null ? '—' : inTol >= 90 ? 'Ótima' : inTol >= 70 ? 'Boa' : inTol >= 40 ? 'Instável' : 'Ruim';
        return `<div class="card lab">
          <div class="lt"><b>${esc(m.name)}</b><span class="muted small">${esc(m.device ? 'tocando em ' + m.device : 'neste PC')} · v${esc(m.ver || '?')}</span></div>
          <div class="kpis">
            <div><span class="muted small">RTT</span><b>${f(c.rtt)}</b></div>
            <div><span class="muted small">Jitter</span><b>${f(c.jitter)}</b></div>
            <div><span class="muted small">Precisão do relógio</span><b>±${f(c.precision)}</b></div>
            <div><span class="muted small">Relógio vs servidor</span><b>${c.offset == null ? '—' : (c.offset > 0 ? '+' : '') + Math.round(c.offset) + ' ms'}</b></div>
            <div><span class="muted small">Atraso do seek</span><b>${f(c.seekLat)}</b></div>
            <div><span class="muted small">Seeks de correção</span><b>${c.seeks == null ? '—' : c.seeks}</b></div>
            <div><span class="muted small">Erro médio</span><b>${f(absAvg)}</b></div>
            <div><span class="muted small">Sincronia (≤80 ms)</span><b>${inTol == null ? '—' : inTol + '% · ' + q}</b></div>
          </div>
          <div class="lg"><span class="muted small">Erro de sincronia (faixa verde = ±80 ms)</span>${spark(hist.map((x) => x.drift), '#1ed760', { zero: true, band: 80 })}</div>
          <div class="lg"><span class="muted small">Latência (RTT)</span>${spark(hist.map((x) => x.rtt), '#509bf5', { zero: true })}</div>
          <div class="lg"><span class="muted small">Jitter</span>${spark(hist.map((x) => x.jitter), '#f573a0', { zero: true })}</div>
        </div>`;
      })
      .join('');
    return `<h3>Jam Sync Lab <span class="tag">dev</span></h3>
      <p class="muted small">Últimos 3 minutos, um ponto a cada 2 s. Só contas de desenvolvimento veem esta aba.</p>
      <div class="card lab"><div class="kpis">
        <div><span class="muted small">Atraso do loop do servidor</span><b>${f(sv.loopLag)}</b></div>
        <div><span class="muted small">Conexões</span><b>${sv.conns ?? '—'}</b></div>
        <div><span class="muted small">Salas</span><b>${sv.rooms ?? '—'}</b></div>
        <div><span class="muted small">Memória</span><b>${sv.mem ?? '—'} MB</b></div>
        <div><span class="muted small">No ar há</span><b>${sv.uptime != null ? Math.floor(sv.uptime / 3600) + ' h ' + Math.floor((sv.uptime % 3600) / 60) + ' min' : '—'}</b></div>
      </div></div>
      ${cards}`;
  }

  // ---------------- Página do Jam Sync Lab (/jam-pc em modo Lab, largura total) ----------------
  const labEl = document.createElement('div');
  labEl.id = 'jam-lab';
  let pageHost = null; // elemento da página /jam-pc, quando ela está aberta
  let labView = false; // a página mostra o Lab no lugar do painel da Jam
  let labHelp = false; // "O que significa cada métrica" aberto
  let labMerged = localStorage.getItem('jam-pc:labMerged') === '1'; // "Por pessoa": Separado ou Juntos
  const isDev = () => !!(S.account && S.account.dev);

  function showPageView() {
    if (!pageHost) return;
    if (labView && isDev()) {
      if (panel.parentElement === pageHost) {
        document.body.appendChild(panel);
        panel.classList.remove('page', 'open');
      }
      if (labEl.parentElement !== pageHost) pageHost.appendChild(labEl);
      renderLab();
    } else {
      labView = false;
      labEl.remove();
      if (sideActive) showSide(false);
      pageHost.appendChild(panel);
      panel.classList.add('page', 'open');
      render();
    }
  }
  function openLab() {
    labView = true;
    if (pageHost) return showPageView();
    if (openPage()) return; // a página monta já no modo Lab
    labView = false; // sem o custom app: o Lab fica numa aba do painel
    tab = 'lab';
    render();
  }

  function renderLab() {
    if (labEl.isConnected) labEl.innerHTML = html(labPageHtml());
  }
  // Sem mensagem nova por mais de 3 s: atualiza o "sem dados há X s".
  setInterval(() => {
    if (labEl.isConnected && Date.now() - (S.labAt || 0) > 3000) renderLab();
  }, 2000);
  labEl.addEventListener('click', (e) => {
    const b = e.target.closest('[data-lab]');
    if (!b) return;
    if (b.dataset.lab === 'back') {
      labView = false;
      showPageView();
    } else if (b.dataset.lab === 'download') {
      downloadLog();
    } else if (b.dataset.lab === 'help') {
      labHelp = !labHelp;
      renderLab();
    } else if (b.dataset.lab === 'split' || b.dataset.lab === 'merge') {
      labMerged = b.dataset.lab === 'merge';
      localStorage.setItem('jam-pc:labMerged', labMerged ? '1' : '0');
      renderLab();
    }
  });

  // Arquivo para análise: métricas do Lab (todas as pessoas, vindas do servidor) + o que este PC registrou.
  function buildLog() {
    const r = S.room || {};
    const iso = (t) => new Date(t).toISOString();
    let spotify = null;
    try {
      spotify = Spicetify.Platform.version || null;
    } catch {}
    return {
      formato: 'jam-sync-lab-log/1',
      geradoEm: iso(Date.now()),
      fusoHorario: Intl.DateTimeFormat().resolvedOptions().timeZone,
      app: { extensao: JAM_VERSION, spotify, navegador: navigator.userAgent, servidor: cfg.server, relogioWorker: BgTimer.worker() },
      eu: { uid: cfg.uid, conta: S.account ? S.account.username : null, nome: myName(), aparelho: S.device || null, remoto: !!S.remote },
      sala: {
        codigo: r.code || null,
        nome: r.saved ? r.saved.name : null,
        playback: pbInfo(r.playback),
        fila: (r.queue || []).length,
        membros: (r.members || []).map((m) => ({ uid: m.uid, nome: m.name, online: m.online, aparelho: m.device, versao: m.ver, drift: m.drift })),
      },
      sincronia: {
        driftAtual: S.drift,
        relogioOffsetMs: S.clockOffset,
        rttMs: S.rtt,
        atrasoDoSeekMs: Math.round(lat()),
        atrasoDoComecoMs: Math.round(startLat()),
        ajusteManualMs: cfg.offset,
        saidaDeSom: S.outLat ? { estimadaMs: S.outLat.out, baseMs: S.outLat.base, taxa: S.outLat.rate, estado: S.outLat.state, medidaEm: new Date(S.outLat.at).toISOString() } : null,
        seeksDeCorrecao: S.seekCount,
        metricasAtuais: labMetrics(),
      },
      colunas: { drift: ['quando', 'driftMs'], relogio: ['quando', 'rttMs', 'offsetMs'], eventos: ['quando', 'tipo', 'dados'] },
      drift: (S.driftLog || []).map(([t, d]) => [iso(t), d]),
      relogio: (S.clockLog || []).map(([t, a, b]) => [iso(t), a, b]),
      eventos: evLog.map(([t, type, d]) => [iso(t), type, d]),
      lab: S.lab ? { recebidoEm: iso(S.labAt), servidor: S.lab.server, historicoServidor: S.labSrv || [], membros: S.lab.members } : null,
    };
  }
  function downloadLog() {
    const r = S.room || {};
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const name = `jam-log-${r.code || 'sem-sala'}-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.json`;
    const blob = new Blob([JSON.stringify(buildLog(), null, 1)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    jlog('log baixado', { arquivo: name });
    notify(`Jam: log salvo (${name})`);
  }

  function labPageHtml() {
    const head = (sub) => `<header class="lab-head">
        <div><div class="lab-eyebrow">Jam Sync Lab <span class="tag">dev</span></div><h1>Diagnóstico da sincronia</h1><div class="muted">${sub}</div></div>
        <div class="lab-acts">${inJam() ? '<button class="lab-dl" data-lab="download">Baixar log</button>' : ''}<button class="lab-back" data-lab="back">← Voltar para a Jam</button></div>
      </header>`;
    if (!isDev()) return head('Só contas de desenvolvimento veem o Lab.');
    if (!inJam()) return head('Entre numa Jam para ver as métricas.');
    const r = S.room;
    const roomName = r.saved ? r.saved.name : 'Jam';
    const L = S.lab;
    if (!L) return head(`${esc(roomName)} · <b>${esc(r.code)}</b>`) + `<div class="lab-empty">Esperando as primeiras métricas do servidor (chegam a cada 2 s)…</div>`;

    const age = Math.max(0, Math.round((Date.now() - (S.labAt || 0)) / 1000));
    const live = age <= 6;
    const sub = `${esc(roomName)} · <b>${esc(r.code)}</b> · <span class="lab-live${live ? ' on' : ''}"></span>${live ? 'ao vivo' : `sem dados há ${age} s`} · últimos 3 minutos, um ponto a cada 2 s`;
    const f = (x, u = ' ms') => (x == null ? '—' : `${Math.round(x)}${u}`);
    const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
    const quality = (p) => (p == null ? ['Sem dados', 'none'] : p >= 90 ? ['Ótima', 'good'] : p >= 70 ? ['Boa', 'ok'] : p >= 40 ? ['Instável', 'warn'] : ['Ruim', 'bad']);
    const ms = (L.members || []).map((m) => {
      const hist = m.hist || [];
      const drifts = hist.map((x) => x.drift).filter((x) => x != null);
      const inTol = drifts.length ? Math.round((100 * drifts.filter((x) => Math.abs(x) <= 80).length) / drifts.length) : null;
      const mem = (r.members || []).find((x) => x.uid === m.uid) || {};
      return { m, c: m.cur || {}, hist, drifts, inTol, absAvg: avg(drifts.map(Math.abs)), q: quality(inTol), av: mem.av, me: m.uid === cfg.uid };
    });
    const where = (x) => (x.m.device ? `ouvindo em ${esc(x.m.device)}` : 'neste PC');

    // Resumo da sala
    const withTol = ms.filter((x) => x.inTol != null);
    const roomTol = withTol.length ? Math.round(avg(withTol.map((x) => x.inTol))) : null;
    const worst = ms.filter((x) => x.m.drift != null).sort((a, b) => Math.abs(b.m.drift) - Math.abs(a.m.drift))[0];
    const rtts = ms.map((x) => x.c.rtt).filter((x) => x != null);
    const seeks = ms.map((x) => x.c.seeks).filter((x) => x != null);
    const tile = (label, value, note = '') => `<div class="lab-tile"><span class="muted small">${label}</span><b>${value}</b>${note ? `<span class="muted small">${note}</span>` : ''}</div>`;
    const summary = `<div class="lab-tiles">
        ${tile('Pessoas online', ms.length)}
        ${tile('Sincronia da sala', roomTol == null ? '—' : roomTol + '%', roomTol == null ? 'só com música tocando' : quality(roomTol)[0] + ' · tempo dentro de ±80 ms')}
        ${tile('Maior erro agora', worst ? `<span style="color:${syncText(worst.m.drift).color}">${syncText(worst.m.drift).txt}</span>` : '—', worst ? esc(worst.m.name) : '')}
        ${tile('RTT médio', f(avg(rtts)), rtts.length ? `mín ${f(Math.min(...rtts))} · máx ${f(Math.max(...rtts))}` : '')}
        ${tile('Seeks de correção', seeks.length ? seeks.reduce((a, b) => a + b, 0) : '—', 'soma desde que cada extensão abriu')}
      </div>`;

    // Comparativo
    const table = `<div class="lab-table"><table>
        <thead><tr><th>Pessoa</th><th>Onde</th><th class="num">Erro agora</th><th class="num">Erro médio</th><th class="num">Sincronia</th><th class="num">RTT</th><th class="num">Jitter</th><th class="num">Precisão</th><th class="num">Relógio</th><th class="num">Atraso do seek</th><th class="num">Ajuste manual</th><th class="num">Saída de som</th><th class="num">Seeks</th></tr></thead>
        <tbody>${ms
          .map(
            (x) => `<tr>
          <td><div class="who">${avatar(x.m.name, x.m.uid, x.av)}<span>${esc(x.m.name)}${x.me ? ' <span class="muted small">(você)</span>' : ''}</span></div></td>
          <td class="muted">${where(x)} · v${esc(x.m.ver || '?')}</td>
          <td class="num" style="color:${syncText(x.m.drift).color}">${syncText(x.m.drift).txt}</td>
          <td class="num">${f(x.absAvg)}</td>
          <td class="num"><span class="lab-q q-${x.q[1]}">${x.inTol == null ? '—' : x.inTol + '%'}</span></td>
          <td class="num">${f(x.c.rtt)}</td>
          <td class="num">${f(x.c.jitter)}</td>
          <td class="num">${x.c.precision == null ? '—' : '±' + f(x.c.precision)}</td>
          <td class="num">${x.c.offset == null ? '—' : (x.c.offset > 0 ? '+' : '') + Math.round(x.c.offset) + ' ms'}</td>
          <td class="num">${f(x.c.seekLat)}</td>
          <td class="num">${x.c.manual == null ? '—' : (x.c.manual > 0 ? '+' : '') + x.c.manual + ' ms'}</td>
          <td class="num" title="${x.c.baseLat == null ? '' : 'base ' + x.c.baseLat + ' ms'}">${f(x.c.outLat)}</td>
          <td class="num">${x.c.seeks == null ? '—' : x.c.seeks}</td>
        </tr>`
          )
          .join('')}</tbody></table></div>`;

    // Por pessoa
    const chart = (title, vals, color, opts) => `<div class="lab-chart"><span class="muted small">${title}</span>${spark(vals, color, opts)}</div>`;
    const cards = ms
      .map(
        (x) => `<div class="lab-card">
        <div class="lab-ch">${avatar(x.m.name, x.m.uid, x.av)}
          <div class="grow"><b>${esc(x.m.name)}</b>${x.me ? ' <span class="muted small">(você)</span>' : ''}<div class="muted small">${where(x)} · v${esc(x.m.ver || '?')}</div></div>
          <span class="lab-q q-${x.q[1]}">${x.q[0]}${x.inTol != null ? ' · ' + x.inTol + '%' : ''}</span>
        </div>
        <div class="lab-charts">
          ${chart('Erro de sincronia (faixa verde = ±80 ms)', x.hist.map((h) => h.drift), '#1ed760', { zero: true, band: 80 })}
          ${chart('Latência até o servidor (RTT)', x.hist.map((h) => h.rtt), '#509bf5', { zero: true })}
          ${chart('Jitter (variação do RTT)', x.hist.map((h) => h.jitter), '#f573a0', { zero: true })}
        </div>
        ${x.drifts.length ? '' : `<p class="muted small" style="margin:10px 0 0">Sem erro de sincronia para medir: ${x.m.device ? 'a pessoa está ouvindo em outro aparelho' : 'a música está pausada ou ainda não começou'}.</p>`}
      </div>`
      )
      .join('');

    // Por pessoa, juntos: um gráfico por métrica com uma linha (e uma cor) por pessoa.
    const col = (i) => LAB_COLORS[i % LAB_COLORS.length];
    const legend = `<div class="lab-legend">${ms
      .map((x, i) => `<span class="lab-key"><i style="background:${col(i)}"></i>${esc(x.m.name)}${x.me ? ' <span class="muted">(você)</span>' : ''}<span class="lab-q q-${x.q[1]}">${x.inTol == null ? '—' : x.inTol + '%'}</span></span>`)
      .join('')}</div>`;
    const mchart = (title, key, opts) => `<div class="lab-chart"><span class="muted small">${title}</span>${multiSpark(ms.map((x, i) => ({ vals: x.hist.map((h) => h[key]), color: col(i) })), opts)}</div>`;
    const merged = `<div class="lab-card">${legend}
        <div class="lab-charts">
          ${mchart('Erro de sincronia (faixa verde = ±80 ms)', 'drift', { zero: true, band: 80 })}
          ${mchart('Latência até o servidor (RTT)', 'rtt', { zero: true })}
          ${mchart('Jitter (variação do RTT)', 'jitter', { zero: true })}
        </div>
      </div>`;
    const viewBtns = `<div class="lab-seg"><button data-lab="split" class="${labMerged ? '' : 'on'}">Separado</button><button data-lab="merge" class="${labMerged ? 'on' : ''}">Juntos</button></div>`;

    // Servidor
    const sv = L.server || {};
    const srv = S.labSrv || [];
    const server = `<div class="lab-tiles">
        ${tile('Atraso do loop', f(sv.loopLag), 'quanto um timer de 1 s atrasa')}
        ${tile('Conexões', sv.conns ?? '—')}
        ${tile('Salas', sv.rooms ?? '—')}
        ${tile('Memória', sv.mem != null ? sv.mem + ' MB' : '—')}
        ${tile('No ar há', sv.uptime != null ? Math.floor(sv.uptime / 3600) + ' h ' + Math.floor((sv.uptime % 3600) / 60) + ' min' : '—')}
      </div>
      <div class="lab-charts" style="margin-top:12px">
        ${chart('Atraso do loop do servidor', srv.map((x) => x.loopLag), '#ffa42b', { zero: true })}
        ${chart('Memória do servidor', srv.map((x) => x.mem), '#b49bc8', { unit: ' MB' })}
      </div>
      <p class="muted small" style="margin-top:6px">Histórico do servidor desde que você abriu o ${APP} (até 3 minutos).</p>`;

    const help = labHelp
      ? `<div class="lab-card lab-help"><dl>
          <dt>Erro de sincronia</dt><dd>Quanto a música neste PC está adiantada (+) ou atrasada (−) em relação à sala. Até ±80 ms ninguém percebe.</dd>
          <dt>Sincronia (%)</dt><dd>Parte dos últimos 3 minutos em que o erro ficou dentro de ±80 ms. Ótima ≥ 90%, Boa ≥ 70%, Instável ≥ 40%.</dd>
          <dt>RTT</dt><dd>Tempo de ida e volta de uma mensagem até o servidor.</dd>
          <dt>Jitter</dt><dd>O quanto o RTT varia (desvio padrão). Jitter alto deixa o relógio menos preciso.</dd>
          <dt>Precisão do relógio</dt><dd>Incerteza do relógio sincronizado com o servidor (metade do RTT).</dd>
          <dt>Relógio vs servidor</dt><dd>Diferença entre o relógio do PC e o do servidor. Pode ser grande; o que importa é ser estável.</dd>
          <dt>Atraso do seek</dt><dd>Quanto o ${APP} demora para pular de posição, aprendido pela extensão e descontado nas correções.</dd>
          <dt>Ajuste manual</dt><dd>O que a pessoa pôs em Ajustes → "Ouvindo eco com outro PC?". Compensa a demora do som até a caixa/fone, que a Jam não mede. Os erros de sincronia já contam com ele.</dd>
          <dt>Saída de som</dt><dd>Experimento: quanto o Chromium do Spotify estima que o som demora até a saída. Nos testes deu ~50 ms em qualquer saída, até no fone Bluetooth (que atrasa 150–250 ms): <b>não</b> enxerga a demora do fone, por isso não entra na sincronia. O eco se resolve no "Ajuste manual".</dd>
          <dt>Seeks de correção</dt><dd>Quantas vezes a extensão pulou a música para acertar a sincronia desde que abriu.</dd>
          <dt>Atraso do loop</dt><dd>Se o servidor está sobrecarregado: acima de ~50 ms começa a atrapalhar.</dd>
        </dl></div>`
      : '';

    return `${head(sub)}
      <h2>Resumo da sala</h2>${summary}
      <h2>Comparativo</h2>${table}
      <div class="lab-h2row"><h2>Por pessoa</h2>${ms.length > 1 ? viewBtns : ''}</div>${labMerged && ms.length > 1 ? merged : cards}
      <h2>Servidor</h2>${server}
      <button class="lab-help-btn" data-lab="help">${labHelp ? '▾' : '▸'} O que significa cada métrica</button>${help}`;
  }

  // ---------------- ações locais viram comandos da sala ----------------
  function detectUserSeek() {
    if (HOST.takeUserSeek) {
      if (!HOST.takeUserSeek() || busy() || quietSync() || !canControl() || nearRoomEnd(3000)) return;
      const pb = S.room.playback;
      if (!pb.playing || !pb.item || currentUri() !== pb.item.uri) return;
      send({ t: 'cmd', op: 'seek', ms: Math.round(progress()) });
      S.awaitSeekUntil = Date.now() + 2000;
      return true;
    }
    const t = Date.now();
    const p = progress();
    const uri = currentUri();
    const last = S.lastTick;
    S.lastTick = { t, p, uri };
    // Só compara com o ciclo anterior se ele foi há pouco e na mesma música (antes, depois de um ciclo
    // atrasado com troca de faixa no meio, o "pulo" de minutos virava um seek para a sala inteira).
    if (!last.t || last.uri !== uri || t - last.t > 1500 || quietSync()) return;
    if (t < S.guardUntil || !S.room.playback.playing || !P.isPlaying() || nearRoomEnd(3000)) return;
    if (currentUri() !== (S.room.playback.item && S.room.playback.item.uri)) return;
    const jump = p - last.p - (t - last.t);
    if (Math.abs(jump) > 2000) {
      if (canControl()) {
        send({ t: 'cmd', op: 'seek', ms: p });
        S.awaitSeekUntil = Date.now() + 2000;
        return true;
      }
    }
  }

  P.addEventListener('onplaypause', () => {
    if (!inJam() || S.remote || busy()) return;
    const roomPlaying = S.room.playback.playing;
    const localPlaying = P.isPlaying();
    if (!localPlaying) S.wasPlaying = false;
    if (localPlaying) markResume(); // play apertado no próprio celular: confere logo depois
    if (localPlaying === roomPlaying) return;
    // Recomendação do Spotify começando no fim da fila: quem decide é o sendAutoplay.
    if (localPlaying && letAutoplay() && roomEnded() && currentUri() !== (S.room.playback.item || {}).uri) return;
    if (ourIntent(localPlaying)) return; // fomos nós (sincronia), não a pessoa
    if (!localPlaying && nearRoomEnd(2500)) return; // a música acabou, ninguém pausou
    // Pausar sempre vale para todos; voltar a tocar depende da permissão.
    // Manda a posição e o instante exatos: o PC de quem apertou já está certo e não leva correção.
    if (!localPlaying || canControl())
      send({ t: 'cmd', op: localPlaying ? 'play' : 'pause', pos: Math.round(progress()), at: Math.round(serverNow()) });
    else {
      notify('Jam: só o anfitrião controla a reprodução');
      applySync(true);
    }
  });

  P.addEventListener('songchange', () => {
    if (!inJam() || S.remote) return;
    const uri = currentUri();
    const p = S.room.playback;
    const roomUri = p.item && p.item.uri;
    if (uri && uri === roomUri) {
      // Faixa da sala carregou: completa metadados/duração para todo mundo.
      const it = itemFromPlayer();
      if (it && !p.item.durationMs && it.durationMs) send({ t: 'duration', uri, ms: it.durationMs });
      if (it && (!p.item.image || p.item.name === uri)) send({ t: 'meta', uri, meta: it });
      setTimeout(() => applySync(true), 50);
      return;
    }
    // Fila acabou e o Spotify emendou uma recomendação: neste PC (o "líder") ela vira a música da Jam.
    if (letAutoplay() && roomEnded() && !S.loadingUri && !quietSync() && sendAutoplay()) return;
    if (Date.now() < S.guardUntil) return;
    // Ciclo atrasado (Spotify em segundo plano com timers freados): a troca pode ser o Spotify emendando
    // outra música sozinho. Não vira escolha para a sala; o laço puxa de volta para a música da Jam.
    if (quietSync()) {
      jlog('troca de música ignorada', { uri, motivo: 'ciclo atrasado' });
      return applySync(true);
    }
    // A fila acabou há pouco e o Spotify tocou uma recomendação sozinho: não é escolha de ninguém.
    if (!p.playing && p.item && p.item.durationMs && p.positionMs >= p.item.durationMs - 1500 && serverNow() - p.at < 8000) return;
    // Troca automática no fim da faixa: deixa o servidor decidir a próxima.
    const dur = (p.item && p.item.durationMs) || 0;
    if (p.playing && dur && expectedPosition() >= dur - 3000) return;
    // Usuário escolheu outra música: vira "tocar agora" na Jam.
    if (canControl() && uri && ITEM_RE.test(uri)) {
      const it = itemFromPlayer();
      // Uma troca só, começando onde este PC já está tocando: o som daqui não corta.
      S.localPick = { uri, until: Date.now() + 4000 };
      const at = P.isPlaying() ? { pos: Math.round(progress()), at: Math.round(serverNow()) } : {};
      send({ t: 'cmd', op: 'pick', item: it, ...at });
    } else {
      notify('Jam: só o anfitrião troca a música');
      applySync(true);
    }
  });

  // ---------------- metadados ----------------
  function idFromUri(uri) {
    return uri.split(':').pop();
  }

  // A API web (api.spotify.com) pelo cliente passou a responder 429; a GraphQL interna do app funciona.
  const gql = (def, vars) => Spicetify.GraphQL.Request(Spicetify.GraphQL.Definitions[def], vars);
  const pickCover = (sources) => {
    const list = sources || [];
    const s = list.find((x) => x.width === 300) || list[0];
    return spotifyImage(s && s.url);
  };
  const gqlArtists = (a) => ((a && a.items) || []).map((x) => x.profile && x.profile.name).filter(Boolean);

  async function fetchTrackMeta(uri) {
    if (uri.startsWith('spotify:track:')) {
      try {
        const r = await gql('getTrack', { uri });
        const u = r && r.data && r.data.trackUnion;
        if (u && u.name) {
          return {
            uri,
            name: u.name,
            artists: [...gqlArtists(u.firstArtist), ...gqlArtists(u.otherArtists)].join(', '),
            image: pickCover(u.albumOfTrack && u.albumOfTrack.coverArt && u.albumOfTrack.coverArt.sources),
            durationMs: (u.duration && u.duration.totalMilliseconds) || 0,
          };
        }
      } catch (e) {
        console.warn('[Jam] GraphQL getTrack falhou', uri, e);
      }
    }
    // Plano B (episódios ou se a GraphQL mudar): API web com o token do cliente.
    try {
      const type = uri.split(':')[1];
      const res = await Spicetify.CosmosAsync.get(`https://api.spotify.com/v1/${type}s/${idFromUri(uri)}`);
      if (res && res.uri) {
        const images = (res.album && res.album.images) || res.images || [];
        return {
          uri: res.uri,
          name: res.name,
          artists: (res.artists || []).map((a) => a.name).join(', ') || (res.show && res.show.name) || '',
          image: (images[images.length > 1 ? 1 : 0] || {}).url || '',
          durationMs: res.duration_ms || 0,
        };
      }
    } catch (e) {
      console.warn('[Jam] metadados indisponíveis para', uri, e);
    }
    return { uri, name: '', artists: '', image: '', durationMs: 0 };
  }

  async function urisToItems(uris) {
    if (HOST.urisToItems) return HOST.urisToItems(uris);
    const out = [];
    const singles = uris.filter((u) => ITEM_RE.test(u));
    if (singles.length) out.push(...(await Promise.all(singles.slice(0, 100).map(fetchTrackMeta))));
    for (const uri of uris) {
      const type = Spicetify.URI.fromString(uri).type;
      if (type === Spicetify.URI.Type.TRACK || type === Spicetify.URI.Type.EPISODE) {
        continue; // já buscadas acima, em paralelo
      } else if (type === Spicetify.URI.Type.PLAYLIST || type === Spicetify.URI.Type.PLAYLIST_V2) {
        try {
          const res = await Spicetify.Platform.PlaylistAPI.getContents(uri, { limit: 100 });
          for (const it of res.items || []) {
            if (!it.uri || !ITEM_RE.test(it.uri)) continue;
            const imgs = (it.album && it.album.images) || [];
            out.push({
              uri: it.uri,
              name: it.name,
              artists: (it.artists || []).map((a) => a.name).join(', '),
              image: spotifyImage((imgs[0] || {}).url),
              durationMs: (it.duration && it.duration.milliseconds) || 0,
            });
          }
        } catch (e) {
          notify('Jam: não consegui ler essa playlist', true);
        }
      } else if (type === Spicetify.URI.Type.ALBUM) {
        try {
          const r = await gql('getAlbum', { uri, locale: '', offset: 0, limit: 100 });
          const a = r && r.data && r.data.albumUnion;
          if (!a) throw new Error('álbum vazio');
          const img = pickCover(a.coverArt && a.coverArt.sources);
          for (const row of (a.tracksV2 && a.tracksV2.items) || []) {
            const tr = row.track;
            if (!tr || !tr.uri) continue;
            out.push({
              uri: tr.uri,
              name: tr.name,
              artists: gqlArtists(tr.artists).join(', '),
              image: img,
              durationMs: (tr.duration && tr.duration.totalMilliseconds) || 0,
            });
          }
        } catch (e) {
          console.warn('[Jam] álbum', uri, e);
          notify('Jam: não consegui ler esse álbum', true);
        }
      }
    }
    return out;
  }

  // Músicas vão para a Jam na ordem em que a pessoa adicionou: os dados de cada uma são buscados em
  // paralelo, mas o envio espera o das anteriores (antes, a que carregava primeiro entrava primeiro).
  let addChain = Promise.resolve();
  function inOrder(fn) {
    addChain = addChain.then(fn).catch((e) => console.warn('[jam] adicionar à fila', e));
    return addChain;
  }
  function addUris(uris, playNext) {
    if (!inJam()) return notify('Jam: entre ou crie uma Jam primeiro', true);
    const loading = urisToItems(uris).catch(() => []);
    return inOrder(async () => {
      const items = await loading;
      if (!items.length) return notify('Jam: nada para adicionar', true);
      send({ t: 'queue:add', items, playNext: !!playNext });
    });
  }

  // ---------------- menu de contexto ----------------
  const addable = (uris) =>
    inJam() &&
    uris.every((u) => {
      const t = Spicetify.URI.fromString(u).type;
      const T = Spicetify.URI.Type;
      return [T.TRACK, T.EPISODE, T.PLAYLIST, T.PLAYLIST_V2, T.ALBUM].includes(t);
    });
  new Spicetify.ContextMenu.Item('Adicionar à Jam', (uris) => addUris(uris, false), addable, 'plus2px').register();
  new Spicetify.ContextMenu.Item('Tocar a seguir na Jam', (uris) => addUris(uris, true), addable, 'queue').register();

  // "Adicionar à fila" / "Tocar a seguir" do próprio Spotify: dentro da Jam vai para a fila da Jam.
  // A fila local tem que ficar vazia, senão o Spotify toca ela por conta própria e briga com a sincronia.
  function hookSpotifyQueue() {
    const pa = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
    const q = pa && pa._queue;
    if (!pa || !q || pa.__jamHook) return !!(pa && pa.__jamHook);
    pa.__jamHook = true;
    const uriOf = (x) => (typeof x === 'string' ? x : x && (x.uri || (x.contextTrack && x.contextTrack.uri)));
    const take = (items, playNext) => {
      if (!inJam() || S.remote) return false;
      const uris = (Array.isArray(items) ? items : [items]).map(uriOf).filter(Boolean);
      if (!uris.length) return false;
      addUris(uris, playNext);
      return true;
    };
    const wrap = (obj, name, playNext) => {
      const orig = obj[name];
      if (typeof orig !== 'function') return;
      obj[name] = function (items, ...rest) {
        if (take(items, playNext)) return Promise.resolve();
        return orig.call(this, items, ...rest);
      };
    };
    wrap(q, 'addToQueue', false); // menu "Adicionar à fila" e Spicetify.addToQueue
    wrap(q, 'insertIntoQueue', false); // arrastar para a fila
    wrap(pa, 'playAsNextInQueue', true); // "Tocar a seguir"
    return true;
  }
  // Músicas que entram na fila do Spotify por fora (celular via Connect, outro PC, atalhos que não
  // passam pelo menu): a cada segundo, o que estiver na fila local vai para a Jam e sai da fila local.
  const takenQueue = new Set();
  function spotifyNextTracks() {
    const pa = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
    const q = pa && pa._queue && pa._queue._queue;
    return ((q && q.nextTracks) || []).filter((t) => t && t.contextTrack && ITEM_RE.test(t.contextTrack.uri || ''));
  }
  function itemFromNext(t) {
    const md = t.contextTrack.metadata || {};
    const artists = Object.keys(md).filter((k) => /^artist_name(:\d+)?$/.test(k)).sort().map((k) => md[k]).join(', ');
    return { uri: t.contextTrack.uri, name: md.title || '', artists, image: spotifyImage(md.image_url || md.image_large_url), durationMs: Number(md.duration) || 0 };
  }
  async function drainSpotifyQueue() {
    if (!inJam() || S.remote) return;
    const pa = Spicetify.Platform && Spicetify.Platform.PlayerAPI;
    const queued = spotifyNextTracks().filter((t) => t.provider === 'queue');
    const fresh = queued.filter((t) => !takenQueue.has(t.contextTrack.uid));
    if (!fresh.length) return;
    const items = fresh.map(itemFromNext);
    for (const t of fresh) takenQueue.add(t.contextTrack.uid);
    inOrder(() => send({ t: 'queue:add', items }));
    try {
      await pa.removeFromQueue(fresh.map((t) => ({ uri: t.contextTrack.uri, uid: t.contextTrack.uid })));
    } catch (e) {
      console.warn('[jam] não consegui limpar a fila do Spotify', e);
    }
  }
  setInterval(() => drainSpotifyQueue().catch(() => {}), 1000);

  // Fila da Jam vazia com recomendações ligadas: o PC que escolhe a recomendação (o mesmo de
  // autoplayLeader) mostra para a sala as próximas que o Spotify dele já separou. Só manda quando muda.
  function shareUpNext() {
    if (!inJam() || S.remote || !letAutoplay()) return;
    const p = S.room.playback || {};
    const cur = p.item && p.item.uri;
    if (!cur || currentUri() !== cur) return;
    const items = spotifyNextTracks()
      .filter((t) => t.provider !== 'queue' && t.contextTrack.uri !== cur)
      .slice(0, 5)
      .map(itemFromNext);
    const sig = cur + '|' + items.map((i) => i.uri).join(',');
    if (sig === S.upNextSig) return;
    const was = S.upNextSig;
    S.upNextSig = sig;
    if (!items.length && (!was || !was.startsWith(cur + '|'))) return; // nada novo para limpar
    jlog('a seguir do ' + APP, { n: items.length, providers: [...new Set(spotifyNextTracks().map((t) => t.provider))] });
    send({ t: 'upnext', forUri: cur, items });
  }
  setInterval(() => {
    try {
      shareUpNext();
    } catch (e) {}
  }, 3000);

  if (!hookSpotifyQueue()) {
    const t = setInterval(() => hookSpotifyQueue() && clearInterval(t), 1000);
  }

  // Botões Próxima/Anterior do YouTube Music (e teclas de mídia): dentro da Jam valem para a sala.
  if (HOST.onSkip) {
    HOST.onSkip((op) => {
      if (!inJam() || S.remote) return false;
      if (canControl()) send({ t: 'cmd', op });
      else notify('Jam: só o anfitrião troca a música');
      return true;
    });
  }
  HOST.inJam = inJam;

  // ---------------- interface ----------------
  const ICON =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm8 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM2 19c0-3.3 2.7-6 6-6s6 2.7 6 6v1H2v-1zm13.5 1v-1c0-1.7-.6-3.3-1.6-4.6A6 6 0 0 1 22 19v1h-6.5z"/></svg>';

  const style = document.createElement('style');
  style.textContent = `
  /* Visual no padrão da coluna "Fila" do Spotify: títulos brancos, cards cinza, linhas de 48px. */
  #jam-panel{--jam-green:#1ed760;--jam-muted:#b3b3b3;--jam-card:rgba(255,255,255,.07);--jam-hover:rgba(255,255,255,.1);
    position:fixed;left:50%;transform:translateX(-50%);top:72px;width:380px;max-height:calc(100vh - 170px);display:none;flex-direction:column;
    background:#121212;color:#fff;border-radius:8px;box-shadow:0 16px 48px rgba(0,0,0,.6);z-index:9999;font-size:14px;line-height:1.4;overflow:hidden}
  #jam-panel.open{display:flex}
  /* Aba na coluna da Fila */
  #jam-panel.side{position:absolute;left:0;right:0;bottom:0;width:auto;max-height:none;transform:none;border-radius:0;box-shadow:none;z-index:5;background:#121212}
  /* Página /jam-pc */
  .jam-page-host{padding:32px 32px 48px}
  #jam-panel.page{position:static;transform:none;width:100%;max-width:640px;margin:0 auto;max-height:none;box-shadow:none;z-index:auto;background:transparent}
  #jam-panel.side [data-a="close"],#jam-panel.page [data-a="close"]{display:none}
  #jam-panel .body{padding:8px 16px 24px;overflow:auto;flex:1}
  #jam-panel.page .body{padding:0;overflow-x:hidden}
  #jam-panel h3{font-size:16px;font-weight:700;margin:24px 0 8px}
  #jam-panel p{margin:0}
  #jam-panel .muted{color:var(--jam-muted);font-size:13px}
  #jam-panel .small{font-size:12px}
  #jam-panel .card{background:var(--jam-card);border-radius:8px;padding:16px;position:relative}
  #jam-panel .card + .card{margin-top:12px}
  #jam-panel .card .top{display:flex;align-items:center;justify-content:space-between;gap:8px}
  #jam-panel .code{font-size:28px;font-weight:800;letter-spacing:3px;cursor:pointer;margin:4px 0 12px;display:inline-block}
  #jam-panel .code:hover{color:var(--jam-green)}
  #jam-panel .actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
  #jam-panel input{width:100%;box-sizing:border-box;background:#2a2a2a;border:1px solid transparent;color:#fff;border-radius:4px;padding:10px 12px;font:inherit;outline:none}
  #jam-panel input:focus{border-color:#fff}
  #jam-panel input::placeholder{color:#757575}
  #jam-panel input[type=range]{padding:0;accent-color:var(--jam-green);background:none}
  #jam-panel label.lbl{display:block;font-size:13px;font-weight:700;margin:12px 0 6px}
  #jam-panel .field{display:flex;gap:8px;align-items:center}
  #jam-panel button{font:inherit;cursor:pointer}
  #jam-panel button.b{display:inline-flex;align-items:center;justify-content:center;gap:6px;background:var(--jam-green);color:#000;border:0;border-radius:999px;padding:8px 16px;font-weight:700;font-size:14px;white-space:nowrap}
  #jam-panel button.b:hover{transform:scale(1.04);background:var(--jam-green-hover,#3be477)}
  #jam-panel button.g{background:transparent;color:#fff;box-shadow:inset 0 0 0 1px #7c7c7c}
  #jam-panel button.g:hover{background:transparent;box-shadow:inset 0 0 0 1px #fff}
  #jam-panel button.s{padding:6px 12px;font-size:13px}
  #jam-panel button.w{width:100%}
  #jam-panel .icon-btn{background:none;border:0;color:var(--jam-muted);width:32px;height:32px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;padding:0}
  #jam-panel .icon-btn:hover{color:#fff;background:var(--jam-hover)}
  #jam-panel .icon-btn svg.ic{width:16px;height:16px}
  #jam-panel .play-btn{background:#fff;color:#000;border:0;width:36px;height:36px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;padding:0}
  #jam-panel .play-btn:hover{transform:scale(1.06)}
  #jam-panel .play-btn svg.ic{width:16px;height:16px}
  #jam-panel .or{display:flex;align-items:center;gap:10px;color:var(--jam-muted);font-size:12px;margin:16px 0 8px}
  #jam-panel .or:before,#jam-panel .or:after{content:"";flex:1;height:1px;background:#2f2f2f}
  #jam-panel .chips{display:flex;flex-wrap:wrap;gap:6px;margin:16px 0 4px;max-width:100%}
  #jam-panel .chips button{background:var(--jam-card);color:#fff;border:0;border-radius:999px;padding:6px 12px;font-size:14px;white-space:nowrap;flex:0 0 auto}
  #jam-panel .chips button:hover{background:#2a2a2a}
  #jam-panel .chips button.on{background:#fff;color:#000}
  #jam-panel .now{display:flex;gap:12px;align-items:center;padding:8px;margin:0 -8px;border-radius:6px}
  #jam-panel .now img{width:48px;height:48px;border-radius:4px;object-fit:cover;background:#282828;flex:none}
  #jam-panel .now .name{font-size:16px;font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #jam-panel .now .name.playing{color:var(--jam-green)}
  #jam-panel .ctrl{display:flex;align-items:center;justify-content:center;gap:16px;margin:8px 0 4px}
  #jam-panel .row{display:flex;align-items:center;gap:12px;padding:8px;margin:0 -8px;border-radius:6px}
  #jam-panel .row:hover{background:var(--jam-hover)}
  #jam-panel .row img{width:48px;height:48px;border-radius:4px;object-fit:cover;background:#282828;flex:none}
  #jam-panel .beepbox{display:flex;align-items:center;gap:10px;margin-top:10px;flex-wrap:wrap}
  #jam-panel .beepbox .muted{flex:1;min-width:180px}
  #jam-panel .offbtns{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
  #jam-panel .offbtns .b{min-width:52px}
  #jam-panel .row .cov{position:relative;flex:none;width:48px;height:48px}
  #jam-panel .row .hplay{position:absolute;left:50%;top:50%;width:32px;height:32px;margin:-16px 0 0 -16px;border:0;border-radius:50%;background:var(--jam-green);color:#000;
    display:flex;align-items:center;justify-content:center;opacity:0;transform:translateY(4px);transition:opacity .15s,transform .15s;box-shadow:0 4px 12px rgba(0,0,0,.5);cursor:pointer}
  #jam-panel .row:hover .hplay{opacity:1;transform:none}
  #jam-panel .row .hplay:hover{transform:scale(1.08);background:var(--jam-green-hover,#3be477)}
  #jam-panel .row .hplay svg.ic{width:14px;height:14px;margin-left:2px}
  #jam-panel .row .t{flex:1;min-width:0}
  #jam-panel .row .t div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #jam-panel .row .t .n{font-size:16px}
  #jam-panel .row .dur{color:var(--jam-muted);font-size:13px}
  #jam-panel .row .acts{display:none;gap:0}
  #jam-panel .row:hover .acts{display:flex}
  #jam-panel .row:hover .dur{display:none}
  #jam-panel .avatar{width:40px;height:40px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;color:#000;flex:none}
  #jam-panel .dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;vertical-align:1px}
  #jam-badge{font-size:12px;color:var(--jam-muted);white-space:nowrap}
  #jam-panel svg.ic{width:14px;height:14px;fill:currentColor;flex:none;pointer-events:none}
  #jam-panel img.avatar,#jam-panel .row img.avatar{width:40px;height:40px;border-radius:50%;object-fit:cover;background:#333}
  #jam-panel .msg .mh img.avatar{width:24px;height:24px}
  #jam-panel .acct img.avatar{width:48px;height:48px}
  #jam-panel .vf{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:50%;background:var(--jam-green);color:#000;font-size:10px;font-weight:900;margin-left:5px;vertical-align:1px}
  #jam-panel .acct{display:flex;align-items:center;gap:12px}
  #jam-panel .acct .avatar{width:48px;height:48px;font-size:20px}
  #jam-panel .mhead{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:4px 0 4px}
  #jam-panel .mroom{display:flex;flex-direction:column;align-items:flex-end}
  #jam-panel .mroom b{font-size:28px;line-height:1;color:var(--jam-green)}
  #jam-panel .row.match .t{flex:1;min-width:0}
  #jam-panel .mbar{height:6px;border-radius:3px;background:#3a3a3a;margin:6px 0 4px;overflow:hidden}
  #jam-panel .mbar span{display:block;height:100%;border-radius:3px}
  #jam-panel .mpct{font-size:18px;min-width:52px;text-align:right}
  #jam-panel .card.lab{margin-top:12px}
  #jam-panel .lab .lt{display:flex;flex-direction:column;margin-bottom:8px}
  #jam-panel .kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:10px}
  #jam-panel .kpis div{display:flex;flex-direction:column;gap:2px}
  #jam-panel .kpis b{font-size:15px}
  #jam-panel .lg{margin-top:12px}
  /* Página do Jam Sync Lab */
  #jam-lab{color:#fff;max-width:1180px;margin:0 auto;font-size:14px;line-height:1.4}
  #jam-lab .muted{color:#b3b3b3}
  #jam-lab .small{font-size:12px}
  #jam-lab .tag{background:#1ed760;color:#000;border-radius:4px;font-size:11px;font-weight:700;padding:1px 6px;margin-left:6px;vertical-align:middle;text-transform:none;letter-spacing:0}
  #jam-lab .lab-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:8px}
  #jam-lab .lab-eyebrow{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:#b3b3b3}
  #jam-lab h1{font-size:32px;font-weight:800;margin:4px 0 6px;letter-spacing:-.01em}
  #jam-lab h2{font-size:18px;font-weight:700;margin:28px 0 12px}
  #jam-lab .lab-back{background:transparent;color:#fff;border:1px solid #727272;border-radius:999px;padding:8px 16px;font-weight:700;font-size:14px;cursor:pointer}
  #jam-lab .lab-acts{display:flex;gap:8px;flex-wrap:wrap}
  #jam-lab .lab-dl{background:#1ed760;color:#000;border:0;border-radius:999px;padding:9px 18px;font-weight:700;font-size:14px;cursor:pointer}
  #jam-lab .lab-dl:hover{background:var(--jam-green-hover,#3be477);transform:scale(1.03)}
  #jam-lab .lab-back:hover{border-color:#fff;transform:scale(1.03)}
  #jam-lab .lab-live{display:inline-block;width:8px;height:8px;border-radius:50%;background:#777;margin-right:6px;vertical-align:middle}
  #jam-lab .lab-live.on{background:#1ed760;box-shadow:0 0 0 3px #1ed76033}
  #jam-lab .lab-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
  #jam-lab .lab-tile{background:#1f1f1f;border-radius:8px;padding:14px 16px;display:flex;flex-direction:column;gap:2px}
  #jam-lab .lab-tile b{font-size:24px;font-weight:800;font-variant-numeric:tabular-nums}
  #jam-lab .lab-table{overflow-x:auto;background:#1f1f1f;border-radius:8px}
  #jam-lab table{width:100%;border-collapse:collapse;font-size:13px}
  #jam-lab th{text-align:left;color:#b3b3b3;font-weight:600;padding:10px 12px;border-bottom:1px solid #333;white-space:nowrap}
  #jam-lab td{padding:8px 12px;border-bottom:1px solid #2a2a2a;white-space:nowrap}
  #jam-lab tbody tr:last-child td{border-bottom:0}
  #jam-lab tbody tr:hover td{background:#ffffff08}
  #jam-lab .num{text-align:right;font-variant-numeric:tabular-nums}
  #jam-lab .who{display:flex;align-items:center;gap:10px}
  #jam-lab .avatar{width:32px;height:32px;border-radius:50%;flex:0 0 auto;display:flex;align-items:center;justify-content:center;font-weight:700;color:#000;object-fit:cover}
  #jam-lab .lab-card{background:#1f1f1f;border-radius:8px;padding:16px;margin-bottom:12px}
  #jam-lab .lab-ch{display:flex;align-items:center;gap:12px;margin-bottom:14px}
  #jam-lab .lab-ch .avatar{width:40px;height:40px}
  #jam-lab .lab-ch .grow{flex:1;min-width:0}
  #jam-lab .lab-q{display:inline-block;border-radius:999px;padding:3px 10px;font-size:12px;font-weight:700;background:#333;color:#b3b3b3}
  #jam-lab .q-good{background:#1ed76026;color:#1ed760}
  #jam-lab .q-ok{background:#509bf526;color:#6aaeff}
  #jam-lab .q-warn{background:#f5c51826;color:#f5c518}
  #jam-lab .q-bad{background:#e2213426;color:#ff5a6a}
  #jam-lab .lab-h2row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:28px 0 12px}
  #jam-lab .lab-h2row h2{margin:0}
  #jam-lab .lab-seg{display:inline-flex;background:#2a2a2a;border-radius:999px;padding:3px}
  #jam-lab .lab-seg button{background:none;border:0;color:#b3b3b3;font-weight:700;font-size:13px;padding:6px 14px;border-radius:999px;cursor:pointer}
  #jam-lab .lab-seg button:hover{color:#fff}
  #jam-lab .lab-seg button.on{background:#fff;color:#000}
  #jam-lab .lab-legend{display:flex;flex-wrap:wrap;gap:8px 18px;margin-bottom:14px}
  #jam-lab .lab-key{display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:14px}
  #jam-lab .lab-key i{width:14px;height:4px;border-radius:2px;display:inline-block}
  #jam-lab .lab-key .lab-q{font-size:11px;padding:2px 8px}
  #jam-lab .lab-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
  #jam-lab .lab-chart{background:#181818;border-radius:6px;padding:10px 12px}
  #jam-lab svg.spark{display:block;width:100%;height:110px;margin-top:6px}
  #jam-lab .sax{display:flex;justify-content:space-between;margin-top:4px}
  #jam-lab .lab-empty{background:#1f1f1f;border-radius:8px;padding:32px;text-align:center;color:#b3b3b3;margin-top:20px}
  #jam-lab .lab-help-btn{background:none;border:0;color:#fff;font-size:16px;font-weight:700;padding:0;cursor:pointer;margin:28px 0 12px}
  #jam-lab .lab-help dl{display:grid;grid-template-columns:190px 1fr;gap:10px 16px;margin:0}
  #jam-lab .lab-help dt{font-weight:700}
  #jam-lab .lab-help dd{margin:0;color:#b3b3b3}
  #jam-panel svg.spark{display:block;width:100%;height:56px;background:#1a1a1a;border-radius:6px;margin-top:4px}
  #jam-panel .sax{display:flex;justify-content:space-between;margin-top:2px}
  #jam-panel .autherr{color:#f15e6c;font-size:13px;margin:8px 0 0}
  #jam-panel .tag{font-size:11px;font-weight:700;color:#000;background:var(--jam-green);border-radius:4px;padding:1px 6px;margin-left:6px;vertical-align:1px}
  #jam-panel details{margin-top:24px}
  #jam-panel summary{cursor:pointer;color:var(--jam-muted);font-size:13px}
  #jam-panel .warn{color:#f5c518;font-size:13px;margin:8px 0}
  #jam-panel .mgen{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0 2px}
  #jam-panel .mgen span{background:#1db95422;color:var(--jam-green);border-radius:999px;padding:3px 10px;font-size:12px;font-weight:600}
  #jam-panel .chips .badge{background:var(--jam-green);color:#000;border-radius:999px;font-size:11px;font-weight:700;padding:0 6px;margin-left:6px}
  #jam-panel .chips button.on .badge{background:#000;color:#fff}
  #jam-panel .jam-title{font-size:13px;font-weight:700;color:#fff;margin-top:6px}
  #jam-panel .chat{display:flex;flex-direction:column;gap:2px;margin:12px 0}
  /* Aba Chat: topo e campo fixos, só as mensagens rolam. */
  #jam-panel .body.chatmode{display:flex;flex-direction:column;overflow:hidden}
  #jam-panel .body.chatmode > *{flex:none}
  #jam-panel .body.chatmode > .chat-wrap{flex:1 1 auto;min-height:0;position:relative;display:flex;flex-direction:column;margin:12px -8px 0}
  #jam-panel .body.chatmode .chat{flex:1 1 auto;min-height:0;overflow-y:auto;margin:0;padding:0 8px 8px}
  #jam-panel.page .body.chatmode > .chat-wrap{flex:none}
  #jam-panel.page .body.chatmode .chat{max-height:60vh}
  /* Botão "ir para a última mensagem" */
  #jam-panel .jump{position:absolute;right:16px;bottom:12px;width:36px;height:36px;border-radius:50%;border:0;padding:0;background:#3e3e3e;color:#fff;
    box-shadow:0 4px 12px rgba(0,0,0,.5);display:none;align-items:center;justify-content:center;z-index:2}
  #jam-panel .jump:hover{background:#4d4d4d;transform:scale(1.06)}
  #jam-panel .jump.show{display:flex}
  #jam-panel .jump.new{background:var(--jam-green);color:#000}
  #jam-panel .jump svg.ic{width:16px;height:16px}
  #jam-panel .chat::-webkit-scrollbar{width:8px}
  #jam-panel .chat::-webkit-scrollbar-thumb{background:rgba(255,255,255,.25);border-radius:4px}
  /* Balões: dos outros à esquerda (com nome), os seus à direita em verde. */
  #jam-panel .msg{display:flex;flex-direction:column;align-items:flex-start;padding:1px 0}
  #jam-panel .msg .mh{display:flex;align-items:center;gap:8px;margin:10px 0 4px;font-size:13px}
  #jam-panel .msg .mh .avatar{width:24px;height:24px;font-size:12px}
  #jam-panel .msg .mt{background:#2a2a2a;border-radius:4px 14px 14px 14px;padding:6px 10px;margin-left:32px;max-width:78%;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}
  #jam-panel .msg.cont .mt{border-radius:14px}
  #jam-panel .msg.me{align-items:flex-end}
  #jam-panel .msg.me .mh{margin-right:2px}
  #jam-panel .msg.me .mt{background:var(--jam-green);color:#000;margin-left:0;border-radius:14px 4px 14px 14px}
  #jam-panel .msg.me.cont .mt{border-radius:14px}
  #jam-panel .chat-input{padding:12px 0 0;border-top:1px solid #2a2a2a}
  #jam-panel .row button:disabled{opacity:.4;cursor:default;transform:none}
  #jam-panel .perm{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid #222;cursor:pointer}
  #jam-panel .perm > span{display:flex;flex-direction:column;gap:2px;min-width:0}
  #jam-panel .perm b{font-weight:600}
  #jam-panel input.sw{appearance:none;-webkit-appearance:none;width:40px;height:22px;flex:none;border-radius:999px;background:#535353;position:relative;cursor:pointer;padding:0;border:0;transition:background .15s}
  #jam-panel input.sw:before{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s}
  #jam-panel input.sw:checked{background:var(--jam-green)}
  #jam-panel input.sw:checked:before{left:21px}
  #jam-panel .pacts{display:flex;gap:2px;flex:none}
  #jam-panel .pacts .on{color:#509bf5}
  #jam-panel .pacts .danger:hover{color:#f3727f}
  #jam-panel .pacts .confirm{background:#f3727f;color:#000}
  #jam-panel .pacts .confirm:not(.danger){background:var(--jam-green)}
  #jam-panel .pacts .confirm:hover{color:#000;filter:brightness(1.1)}
  #jam-panel .tag.co{background:#509bf5}
  #jam-panel .tag.old{background:#ffa42b}
  #jam-panel .update.away{background:rgba(245,197,24,.1);border-color:rgba(245,197,24,.4)}
  #jam-panel .update{display:flex;align-items:center;gap:10px;justify-content:space-between;background:rgba(30,215,96,.12);border:1px solid rgba(30,215,96,.35);border-radius:8px;padding:10px 12px;margin-bottom:12px;font-size:13px}
  `;
  if (HOST.css) style.textContent += HOST.css;
  document.head.appendChild(style);

  // Ícones (SVG simples, herdam a cor do texto).
  const svg = (d) => `<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
  const IC = {
    play: svg('M4 2.5v11l9.5-5.5z'),
    pause: svg('M3.5 2h3v12h-3zM9.5 2h3v12h-3z'),
    prev: svg('M2.5 2h2v12h-2zM13.5 2.5v11L5.5 8z'),
    next: svg('M11.5 2h2v12h-2zM2.5 2.5v11l8-5.5z'),
    up: svg('M8 3.5l5 6H3z'),
    down: svg('M8 12.5l-5-6h10z'),
    plus: svg('M7.25 1.5h1.5v5.75h5.75v1.5H8.75v5.75h-1.5V8.75H1.5v-1.5h5.75z'),
    close: svg('M3.5 2.1 8 6.6l4.5-4.5 1.4 1.4L9.4 8l4.5 4.5-1.4 1.4L8 9.4l-4.5 4.5-1.4-1.4L6.6 8 2.1 3.5z'),
    leave: svg('M2 2h7v2H4v8h5v2H2zM10.5 4.5 14 8l-3.5 3.5V9H6V7h4.5z'),
    shield: svg('M8 1 2.5 3.2v4.3c0 3.3 2.3 6.1 5.5 7.5 3.2-1.4 5.5-4.2 5.5-7.5V3.2zm0 1.6 4 1.6v3.3c0 2.5-1.6 4.7-4 5.9-2.4-1.2-4-3.4-4-5.9V4.2z'),
    crown: svg('M1.5 4.5 5 7.5 8 2.5l3 5 3.5-3-1.3 8.5H2.8zM3 14h10v1.5H3z'),
    kick: svg('M6 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM1 14c0-2.8 2.2-5 5-5s5 2.2 5 5v.5H1zM10.5 5.5h5V7h-5z'),
    link: svg('M6.5 9.5l3-3M5 7.5 3.5 9a2.5 2.5 0 0 0 3.5 3.5L8.5 11M11 8.5 12.5 7A2.5 2.5 0 0 0 9 3.5L7.5 5').replace('<path', '<path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"'),
  };
  // Link de convite: mesmo endereço do servidor, em https, na página /j/CODIGO.
  const httpBase = () => cfg.server.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '');
  const inviteUrl = (code) => httpBase() + '/j/' + code;
  // a > b em versões x.y.z
  function newerVersion(a, b) {
    const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    return false;
  }

  const panel = document.createElement('div');
  panel.id = 'jam-panel';
  document.body.appendChild(panel);
  // Capa que não carrega some (o YouTube Music bloqueia onerror escrito no HTML).
  panel.addEventListener('error', (e) => e.target.tagName === 'IMG' && !e.target.classList.contains('avatar') && (e.target.style.visibility = 'hidden'), true);
  // Atalhos do site (espaço, setas, letras) não disparam enquanto a pessoa digita no painel.
  if (HOST.isolateKeys) for (const ev of ['keydown', 'keyup', 'keypress']) panel.addEventListener(ev, (e) => e.stopPropagation());
  let tab = 'queue';

  // Com o custom app "jam-pc" instalado, a Jam tem página própria (/jam-pc; /jam é da Jam nativa do Spotify). Sem ele, cai no painel flutuante.
  const hasPage = () => {
    const apps = (Spicetify.Config && Spicetify.Config.custom_apps) || [];
    return Array.isArray(apps) && apps.includes('jam-pc');
  };
  // ---------------- aba "Jam" na coluna da Fila ----------------
  // Fica ao lado de "Fila" e "Tocado recentemente". Isso mexe no DOM do Spotify, então é tudo defensivo:
  // se a estrutura mudar numa atualização, a aba não aparece e o botão Jam abre a página /jam-pc.
  let sideActive = false;
  function sideParts() {
    const q = document.getElementById('queue-tab');
    const list = q && q.closest('[role="tablist"]');
    const header = q && q.closest('.main-nowPlayingView-headerContainer');
    const area = header && header.parentElement;
    return list && area ? { q, list, header, area } : null;
  }
  function showSide(on) {
    const parts = sideParts();
    sideActive = !!on && !!parts;
    const tabBtn = document.getElementById('jam-tab');
    if (tabBtn) tabBtn.setAttribute('aria-selected', String(sideActive));
    if (parts) parts.list.classList.toggle('jam-tab-on', sideActive);
    if (sideActive) {
      parts.list.querySelectorAll('[role="tab"]:not(#jam-tab)').forEach((b) => b.setAttribute('aria-selected', 'false'));
      parts.area.style.position = 'relative';
      panel.style.top = parts.header.offsetHeight + 'px';
      if (panel.parentElement !== parts.area) parts.area.appendChild(panel);
      panel.classList.remove('page');
      panel.classList.add('side', 'open');
      render();
    } else if (panel.classList.contains('side')) {
      panel.classList.remove('side', 'open');
      panel.style.top = '';
      document.body.appendChild(panel);
    }
  }
  function ensureSideTab() {
    const parts = sideParts();
    if (!parts) return;
    if (!document.getElementById('jam-tab')) {
      const b = parts.q.cloneNode(false); // mesmas classes visuais das abas do Spotify
      b.id = 'jam-tab';
      b.textContent = 'Jam';
      b.removeAttribute('aria-controls');
      b.removeAttribute('data-encore-tab-id');
      b.setAttribute('aria-selected', String(sideActive));
      b.tabIndex = -1;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showSide(true);
      });
      parts.list.appendChild(b);
    }
    if (!parts.list.dataset.jamHooked) {
      parts.list.dataset.jamHooked = '1';
      // Clicou em "Fila" ou "Tocado recentemente": esconde a Jam e devolve a seleção para a aba clicada.
      parts.list.addEventListener(
        'click',
        (e) => {
          const t = e.target.closest('[role="tab"]');
          if (t && t.id !== 'jam-tab' && sideActive) {
            showSide(false);
            t.setAttribute('aria-selected', 'true');
          }
        },
        true
      );
    }
    if (sideActive && panel.parentElement !== parts.area) showSide(true);
  }
  let sidePending = false;
  if (SERVICE === 'spotify') new MutationObserver(() => {
    if (sidePending) return;
    sidePending = true;
    requestAnimationFrame(() => {
      sidePending = false;
      ensureSideTab();
    });
  }).observe(document.body, { childList: true, subtree: true });

  function openPage() {
    if (!hasPage()) return false;
    try {
      if (Spicetify.Platform.History.location.pathname !== '/jam-pc') Spicetify.Platform.History.push('/jam-pc');
      return true;
    } catch {
      return false;
    }
  }
  function openJam() {
    // 1º: aba na coluna da Fila (abre a coluna se estiver fechada). 2º: página. 3º: painel flutuante.
    if (sideParts()) return showSide(true);
    const queueBtn = document.querySelector('[data-testid="control-button-queue"]');
    if (queueBtn) {
      queueBtn.click();
      setTimeout(() => {
        ensureSideTab();
        if (sideParts()) showSide(true);
        else if (!openPage()) {
          panel.classList.add('open');
          render();
        }
      }, 400);
      return;
    }
    if (openPage()) return;
    panel.classList.add('open');
    render();
  }
  window.JamUI = {
    mount(el) {
      pageHost = el;
      showPageView();
    },
    unmount(el) {
      if (panel.parentElement === el) document.body.appendChild(panel);
      panel.classList.remove('page', 'open');
      labEl.remove();
      if (pageHost === el) pageHost = null;
      labView = false;
    },
  };

  // Item "Jam" no menu da foto de perfil (o mesmo de "Experimental features"): abre a coluna da Fila já na aba Jam.
  (function addProfileMenuItem(tries = 0) {
    try {
      if (!Spicetify.Menu || !Spicetify.Menu.Item) throw new Error('sem Menu');
      new Spicetify.Menu.Item('Jam', false, (self) => {
        try {
          if (self && self.setState) self.setState(false); // não fica "marcado" no menu
        } catch {}
        openJam();
      }, ICON).register();
    } catch {
      if (tries < 40) setTimeout(() => addProfileMenuItem(tries + 1), 500);
    }
  })();

  // Com o custom app instalado, o próprio Spicetify já põe um botão "Jam" na barra de cima (abre /jam-pc).
  // O botão da extensão só aparece sem o custom app; senão ficavam dois botões iguais lado a lado.
  if (!hasPage()) {
    new Spicetify.Topbar.Button('Jam', ICON, () => {
      if (sideActive) return showSide(false);
      if (panel.classList.contains('open') && !panel.classList.contains('side')) return panel.classList.remove('open');
      openJam();
    });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  function fmt(ms) {
    ms = Math.max(0, ms | 0);
    const s = Math.floor(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }
  function syncText(d) {
    if (d == null) return { txt: '—', color: '#777' };
    const a = Math.abs(d);
    const color = a <= 80 ? '#1db954' : a <= 250 ? '#f5c518' : '#e22134';
    return { txt: `${d > 0 ? '+' : ''}${Math.round(d)} ms`, color };
  }
  // play: botão redondo verde em cima da capa (aparece ao passar o mouse), como no Spotify.
  // Abaixo da fila vazia: o que o Spotify do anfitrião vai emendar quando a música acabar.
  function upNextHtml(r) {
    const list = (r.upNext || []).filter((q) => q && q.uri);
    return `<h3>A seguir <span class="muted" style="font-weight:400">· recomendações do ${APP}</span></h3>${
      list.length
        ? list.map((q) => row({ ...q, addedBy: '' }, '')).join('')
        : '<p class="muted small">Quando a música acabar, a Jam segue com uma recomendação do ' + APP + ' do anfitrião. Elas aparecem aqui assim que o ' + APP + ' escolher.</p>'
    }`;
  }
  function row(item, acts, play) {
    const img = `<img src="${esc(item.image)}">`;
    return `<div class="row" data-id="${esc(item.id)}">
      ${play ? `<div class="cov">${img}${play}</div>` : img}
      <div class="t"><div class="n">${esc(item.name || item.uri)}</div><div class="muted">${esc(item.artists)}${
        item.addedBy ? ` · por ${esc(item.addedBy)}` : ''
      }</div></div>
      <span class="dur">${item.durationMs ? fmt(item.durationMs) : ''}</span>
      ${acts ? `<div class="acts">${acts}</div>` : ''}</div>`;
  }
  const AVATAR_COLORS = ['#1ed760', '#509bf5', '#f573a0', '#ffc864', '#b49bc8', '#4ccfc0', '#ff6437'];
  function avatar(name, uid, av) {
    if (uid && av) return `<img class="avatar" alt="" src="${esc(`${httpBase()}/avatar/${encodeURIComponent(uid)}?v=${encodeURIComponent(av)}`)}">`;
    let h = 0;
    for (const ch of String(name || '?')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return `<div class="avatar" style="background:${AVATAR_COLORS[h % AVATAR_COLORS.length]}">${esc(
      (String(name || '?').trim()[0] || '?').toUpperCase()
    )}</div>`;
  }
  const ib = (a, icon, title) => `<button class="icon-btn" data-a="${a}" title="${title}">${icon}</button>`;

  function renderSyncBadge() {
    const el = panel.querySelector('#jam-badge');
    if (!el) return;
    const st = syncText(S.drift);
    el.innerHTML = html(`<span class="dot" style="background:${st.color}"></span>${st.txt}`);
    const prog = panel.querySelector('#jam-prog');
    if (prog && S.room && S.room.playback.item) {
      const p = S.room.playback;
      const pos = Math.max(0, p.playing ? p.positionMs + (serverNow() - p.at) : p.positionMs);
      prog.textContent = `${fmt(pos)} / ${fmt(p.item.durationMs || P.getDuration())}`;
    }
  }

  function renderMembers() {
    if (tab === 'people' && panel.classList.contains('open')) render();
  }

  // Redesenha sem perder o que a pessoa está digitando nem a posição da rolagem.
  function render() {
    if (!panel.classList.contains('open')) return;
    const keep = {};
    panel.querySelectorAll('input[id]:not([type=range]):not([type=checkbox]):not([type=file])').forEach((i) => (keep[i.id] = i.value));
    const act = document.activeElement;
    const focusId = act && panel.contains(act) && act.id ? act.id : null;
    const sel = focusId && typeof act.selectionStart === 'number' ? [act.selectionStart, act.selectionEnd] : null;
    const scroller = () => panel.querySelector('.chat') || panel.querySelector('.body');
    const oldBody = scroller();
    const oldTop = oldBody ? oldBody.scrollTop : 0;
    const atBottom = !oldBody || oldBody.scrollHeight - oldBody.scrollTop - oldBody.clientHeight < 40;
    const wasTab = panel.dataset.jamView;

    renderInner();

    panel.dataset.jamView = inJam() ? tab : '';
    for (const id in keep) {
      const el = panel.querySelector('#' + id);
      if (el) el.value = keep[id];
    }
    if (focusId) {
      const el = panel.querySelector('#' + focusId);
      if (el) {
        el.focus();
        if (sel && el.setSelectionRange) el.setSelectionRange(sel[0], sel[1]);
      }
    }
    const body = scroller();
    if (body) {
      if (inJam() && tab === 'chat' && (atBottom || wasTab !== 'chat')) body.scrollTop = body.scrollHeight;
      else if (wasTab === panel.dataset.jamView) body.scrollTop = oldTop;
    }
    updateJump();
  }

  // Mostra o botão de descer quando a conversa não está no fim (verde se chegou mensagem nova).
  function updateJump() {
    const c = panel.querySelector('.chat');
    const b = panel.querySelector('.jump');
    if (!c || !b) return;
    const away = c.scrollHeight - c.scrollTop - c.clientHeight > 80;
    if (!away) S.chatNew = false;
    b.classList.toggle('show', away);
    b.classList.toggle('new', away && !!S.chatNew);
  }
  panel.addEventListener(
    'scroll',
    (e) => {
      if (e.target.classList && e.target.classList.contains('chat')) updateJump();
    },
    true
  );

  function lobbyHtml() {
    const list = S.lobby || [];
    if (!list.length) return '';
    return `<div class="card"><h3 style="margin:0 0 4px">Jams salvas</h3>${list
      .map((j) => {
        const st = j.active
          ? `<span class="dot" style="background:#1ed760"></span>Ligada · ${j.online} ${j.online === 1 ? 'pessoa' : 'pessoas'}`
          : 'Desligada';
        const btn = j.active
          ? `<button class="b s" data-a="enter">Entrar</button>`
          : j.mine
          ? `<button class="b s" data-a="enter" title="Liga a Jam e entra">Ligar</button>`
          : `<button class="b g s" disabled title="Só o dono liga">Desligada</button>`;
        return `<div class="row" data-code="${esc(j.code)}">${avatar(j.name)}<div class="t"><div class="n">${esc(j.name)}${
          j.mine ? '<span class="tag">Sua</span>' : ''
        }</div><div class="muted">${st} · ${esc(j.code)}</div></div>${btn}${j.mine ? '' : ib('forget', IC.close, 'Tirar da lista')}</div>`;
      })
      .join('')}</div>`;
  }

  function chatAvatar(m) {
    const who = ((S.room && S.room.members) || []).find((x) => x.uid === m.uid);
    return avatar(m.name, m.uid, who && who.av);
  }
  const VF = '<span class="vf" title="Tem conta: nome fixo e único">✓</span>';
  function chatHtml() {
    let last = null;
    const msgs = S.chat
      .map((m) => {
        const head = !last || last.uid !== m.uid || m.at - last.at > 5 * 60 * 1000;
        last = m;
        const time = new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        const me = m.uid === cfg.uid;
        const top = !head
          ? ''
          : me
          ? `<div class="mh"><span class="muted small">${time}</span></div>`
          : `<div class="mh">${chatAvatar(m)}<b>${esc(m.name || 'Alguém')}</b><span class="muted small">${time}</span></div>`;
        return `<div class="msg ${me ? 'me' : ''} ${head ? '' : 'cont'}" title="${esc(time)}">${top}<div class="mt">${esc(m.text)}</div></div>`;
      })
      .join('');
    return `<div class="chat-wrap"><div class="chat">${msgs || '<p class="muted" style="margin:16px 0">Nenhuma mensagem ainda. Diga oi para a galera!</p>'}</div>
      <button class="jump" data-a="jump" title="Ir para a última mensagem">${svg('M7 2h2v8.2l3.3-3.3 1.4 1.4L8 14 2.3 8.3l1.4-1.4L7 10.2z')}</button></div>
      ${
        can('chat')
          ? '<div class="field chat-input"><input id="jam-chat" placeholder="Mensagem para a Jam" maxlength="500" autocomplete="off"><button class="b s" data-a="chat">Enviar</button></div>'
          : '<p class="muted small chat-input">O anfitrião desligou o chat para convidados.</p>'
      }`;
  }

  const PERM_LIST = [
    ['control', 'Tocar e pular', 'Tocar, pular, voltar, arrastar a música e escolher o que toca'],
    ['add', 'Adicionar músicas', 'Colocar músicas, álbuns e playlists na fila'],
    ['reorder', 'Reordenar a fila', 'Subir e descer músicas na fila'],
    ['remove', 'Remover músicas dos outros', 'As próprias músicas cada um sempre pode tirar'],
    ['chat', 'Usar o chat', 'Mandar mensagens para a Jam'],
  ];
  function guestSummary() {
    const p = perms();
    const yes = PERM_LIST.filter(([k]) => p[k]).map(([, t]) => t.toLowerCase());
    return yes.length ? `Você pode: ${yes.join(', ')}.` : 'Você pode pausar e ouvir.';
  }

  // Conta: opcional. Sem conta, tudo funciona como antes (identidade pela chave do PC).
  function accountHtml() {
    const a = S.account;
    if (a) {
      return `<div class="card"><h3 style="margin:0 0 10px">Sua conta</h3>
        <div class="acct">${avatar(a.username, a.uid, a.av)}<div class="t"><div class="n"><b>${esc(a.username)}</b>${VF}</div>
        <div class="muted small">Suas Jams salvas aparecem em qualquer PC em que você entrar.</div></div></div>
        <input type="file" id="jam-photo" accept="image/png,image/jpeg,image/webp" style="display:none">
        <div class="actions" style="margin-top:12px"><button class="b g s" data-a="photo">${a.av ? 'Trocar foto' : 'Pôr foto'}</button>${
          a.av ? '<button class="b g s" data-a="nophoto">Remover foto</button>' : ''
        }<button class="b g s" data-a="logout">Sair da conta</button></div></div>`;
    }
    if (!S.authMode) {
      return `<div class="card"><h3 style="margin:0 0 4px">Conta</h3>
        <p class="muted small" style="margin:0 0 10px">Opcional. Com conta, suas Jams salvas vão com você para qualquer PC, e seu nome e sua foto são só seus.</p>
        <div class="actions"><button class="b s" data-a="authregister">Criar conta</button><button class="b g s" data-a="authlogin">Entrar</button></div></div>`;
    }
    const reg = S.authMode === 'register';
    return `<div class="card"><div class="top"><h3 style="margin:0">${reg ? 'Criar conta' : 'Entrar na conta'}</h3>${ib('authcancel', IC.close, 'Cancelar')}</div>
      <label class="lbl" for="jam-user">Usuário</label>
      <input id="jam-user" maxlength="20" autocomplete="username" spellcheck="false" placeholder="${reg ? 'letras, números, ponto ou _' : ''}">
      <label class="lbl" for="jam-pass">Senha</label>
      <input id="jam-pass" type="password" maxlength="200" autocomplete="${reg ? 'new-password' : 'current-password'}" placeholder="${reg ? 'pelo menos 8 caracteres' : ''}">
      ${reg ? '<label class="lbl" for="jam-pass2">Repita a senha</label><input id="jam-pass2" type="password" maxlength="200" autocomplete="new-password">' : ''}
      ${S.authErr ? `<p class="autherr">${esc(S.authErr)}</p>` : ''}
      <button class="b w" data-a="authgo" style="margin-top:12px" ${S.authBusy ? 'disabled' : ''}>${S.authBusy ? 'Aguarde…' : reg ? 'Criar conta' : 'Entrar'}</button>
      ${reg ? '<p class="muted small" style="margin:10px 0 0">Guarde a senha: não há recuperação por e-mail.</p>' : ''}</div>`;
  }

  // Reduz a foto para 160x160 (corte no centro) e manda em JPEG: o servidor aceita até 40 KB.
  async function uploadPhoto(file) {
    try {
      const bmp = await createImageBitmap(file);
      const side = Math.min(bmp.width, bmp.height);
      const cv = document.createElement('canvas');
      cv.width = cv.height = 160;
      cv.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 160, 160);
      let data = '';
      for (const q of [0.85, 0.7, 0.5]) {
        data = cv.toDataURL('image/jpeg', q).split(',')[1];
        if (data.length * 0.75 < 38 * 1024) break;
      }
      if (!send({ t: 'account:avatar', data })) notify('Jam: sem conexão com o servidor', true);
    } catch {
      notify('Jam: não deu para ler essa imagem', true);
    }
  }

  function renderInner() {
    const conn =
      (S.connected ? '' : `<p class="warn">Sem conexão com o servidor. Tentando de novo…</p>`) +
      (inJam() && busy() ? '<div class="update away"><span>Anúncio tocando. Quando acabar, a Jam volta sozinha para o ponto certo.</span></div>' : '') +
      (S.remote && inJam()
        ? `<div class="update away"><span>Você está ouvindo em <b>${esc(S.remote)}</b>. A Jam não mexe nesse aparelho; toque pelo PC para voltar a sincronizar.</span></div>`
        : S.device && inJam()
        ? `<div class="update away"><span>Tocando em <b>${esc(S.device)}</b>. A Jam continua sincronizada por este PC; deixe o Spotify do PC aberto.</span></div>`
        : '') +
      (S.latest
        ? `<div class="update"><span>Versão nova da Jam: <b>v${esc(S.latest)}</b> (você tem v${JAM_VERSION})</span><button class="b g s" data-a="update">Baixar</button></div>`
        : '');
    const serverBox = `
      <details><summary>Avançado</summary>
        <label class="lbl">Servidor</label>
        <div class="field"><input id="jam-server" value="${esc(cfg.server)}"><button class="b g s" data-a="server">Salvar</button></div>
      </details>
      <p class="muted small" style="margin-top:14px;text-align:center">Jam para PC v${JAM_VERSION}</p>`;

    if (!inJam()) {
      panel.innerHTML = html(`
        <div class="body">
          ${conn}
          <div class="card">
            <div class="top"><h3 style="margin:0">Ouça junto no PC</h3>${ib('close', IC.close, 'Fechar')}</div>
            <p class="muted" style="margin:4px 0 4px">Todo mundo no mesmo segundo da música, com uma fila que todos podem montar.</p>
            ${
              S.account
                ? `<p class="small" style="margin:12px 0 0">Entrando como <b>${esc(S.account.username)}</b>${VF}</p>`
                : `<label class="lbl" for="jam-name">Seu nome</label>
            <input id="jam-name" value="${esc(myName())}" maxlength="40">`
            }
            <button class="b w" data-a="create" style="margin-top:12px">Criar uma Jam</button>
            <div class="or">ou entre com um código</div>
            <div class="field">
              <input id="jam-code" placeholder="Ex.: K7Q2MZ" maxlength="12" style="text-transform:uppercase;letter-spacing:2px">
              <button class="b g" data-a="join">Entrar</button>
            </div>
          </div>
          ${lobbyHtml()}
          ${accountHtml()}
          ${serverBox}
        </div>`);
      return;
    }

    const r = S.room;
    const p = r.playback;
    const now = p.item;
    const ctrl = canControl();
    let content = '';

    if (tab === 'queue') {
      const controls = ctrl
        ? `<div class="ctrl">${ib('prev', IC.prev, 'Anterior')}<button class="play-btn" data-a="${p.playing ? 'pause' : 'play'}" title="${
            p.playing ? 'Pausar para todos' : 'Tocar para todos'
          }">${p.playing ? IC.pause : IC.play}</button>${ib('next', IC.next, 'Próxima')}</div>`
        : p.playing
        ? `<div class="ctrl"><button class="b g s" data-a="pause">${IC.pause}<span>Pausar para todos</span></button></div>`
        : '<p class="muted small" style="text-align:center;margin:8px 0">Pausado. Só o anfitrião pode voltar a tocar.</p>';
      content = `
        <h3>Tocando agora</h3>
        <div class="now">
          <img src="${esc(now ? now.image : '')}">
          <div style="flex:1;min-width:0">
            <div class="name ${now && p.playing ? 'playing' : ''}">${esc(now ? now.name : 'Nada tocando')}</div>
            <div class="muted">${esc(now ? now.artists : 'Adicione músicas para começar')}</div>
          </div>
          <span class="muted small" id="jam-prog"></span>
        </div>
        ${now ? controls : ''}
        <h3>Próximas${r.queue.length ? ` <span class="muted" style="font-weight:400">· ${r.queue.length}</span>` : ''}</h3>
        ${
          r.queue.length
            ? r.queue
                .map((q, i) =>
                  row(
                    q,
                    (ctrl ? ib('playnow', IC.play, 'Tocar agora') : '') +
                      (can('reorder') && i > 0 ? ib('up', IC.up, 'Subir') : '') +
                      (can('reorder') && i < r.queue.length - 1 ? ib('down', IC.down, 'Descer') : '') +
                      (can('remove') || q.addedByUid === cfg.uid ? ib('rm', IC.close, 'Remover') : '')
                  )
                )
                .join('')
            : `<p class="muted">A fila está vazia.</p><p class="muted small" style="margin-top:6px">${
                can('add')
                  ? HOST.addHint || 'Use "Adicionar à fila" do Spotify (botão direito ou tecla Q), até pelo celular: a música vem para a Jam.'
                  : 'O anfitrião desligou adicionar músicas para convidados.'
              }</p>`
        }${!r.queue.length && autoplayOn() && now ? upNextHtml(r) : ''}`;
    } else if (tab === 'match') {
      content = matchHtml();
    } else if (tab === 'lab' && S.account && S.account.dev) {
      content = labHtml();
    } else if (tab === 'history') {
      // mais recente primeiro, cada música uma vez só
      const seen = new Set();
      const list = r.history.slice().reverse().filter((h) => !seen.has(h.uri) && seen.add(h.uri));
      content = `<h3>Tocadas na Jam${list.length ? ` <span class="muted" style="font-weight:400">· ${list.length}</span>` : ''}</h3>${
        list.length
          ? list.map((h) => row(h, '', canControl() ? `<button class="hplay" data-a="histplay" title="Tocar de novo na Jam">${IC.play}</button>` : '')).join('')
          : '<p class="muted">Nenhuma música tocou ainda.</p>'
      }`;
    } else if (tab === 'chat') {
      S.unread = 0;
      content = chatHtml();
    } else if (tab === 'people') {
      content =
        `<h3>Na Jam <span class="muted" style="font-weight:400">· ${r.members.filter((m) => m.online).length} online</span></h3>` +
        r.members
          .map((m) => {
            const st = syncText(m.drift);
            const co = (r.cohosts || []).includes(m.uid);
            // Ações do anfitrião: ícones na própria linha (o nome explica no tooltip). Passar e remover pedem 2º clique.
            const pb = (a, icon, title, cls = '') => `<button class="icon-btn ${cls}" data-a="${a}" title="${title}" aria-label="${title}">${icon}</button>`;
            const roleBtns =
              isHost() && m.uid !== cfg.uid
                ? `<div class="pacts">${pb('cohost', IC.shield, co ? 'Tirar co-anfitrião' : 'Tornar co-anfitrião (controla a música e a fila)', co ? 'on' : '')}${pb(
                    'host',
                    IC.crown,
                    S.confirmHost === m.uid ? 'Clique de novo para passar o anfitrião' : 'Passar anfitrião',
                    S.confirmHost === m.uid ? 'confirm' : ''
                  )}${
                    r.saved && r.saved.ownerUid === m.uid
                      ? ''
                      : pb('kick', IC.kick, S.confirmKick === m.uid ? 'Clique de novo para remover' : 'Remover da Jam (só volta depois de 10 min)', S.confirmKick === m.uid ? 'confirm danger' : 'danger')
                  }</div>`
                : '';
            return `<div class="person" data-uid="${esc(m.uid)}"><div class="row">${avatar(m.name, m.uid, m.av)}<div class="t"><div class="n">${esc(m.name)}${m.verified ? VF : ''}${
              m.uid === cfg.uid ? ' <span class="muted">(você)</span>' : ''
            }${m.uid === r.hostUid ? '<span class="tag">Anfitrião</span>' : co ? '<span class="tag co">Co-anfitrião</span>' : ''}${
              !m.online
                ? ''
                : !m.ver
                ? '<span class="tag old" title="Extensão antiga: pode ficar fora de sincronia. Peça para atualizar.">versão antiga</span>'
                : S.serverExt && newerVersion(S.serverExt, m.ver)
                ? `<span class="tag old" title="Tem versão nova (v${esc(S.serverExt)}). Peça para atualizar.">v${esc(m.ver)}</span>`
                : ''
            }</div><div class="muted">${
              !m.online
                ? 'offline'
                : m.ad
                ? '<span class="dot" style="background:#f5c518"></span>ouvindo um anúncio'
                : m.device && !m.synced
                ? `<span class="dot" style="background:#777"></span>ouvindo em ${esc(m.device)} (fora da sincronia)`
                : `<span class="dot" style="background:${st.color}"></span>${st.txt}${m.device ? ` · no ${esc(m.device)}` : ''}`
            }</div></div>${roleBtns}</div></div>`;
          })
          .join('') +
        `<p class="muted small" style="margin-top:12px">O número mostra quanto cada PC está adiantado (+) ou atrasado (−). Verde = até 80 ms.</p>`;
    } else {
      content = `
        ${
          S.account
            ? ''
            : `<h3>Seu nome</h3>
        <div class="field"><input id="jam-name" value="${esc(myName())}" maxlength="40"><button class="b g s" data-a="savename">Salvar</button></div>`
        }
        <div style="margin-top:12px">${accountHtml()}</div>
        ${
          isHost()
            ? `<h3>O que os convidados podem fazer</h3>
               <p class="muted small" style="margin-bottom:4px">Você e os co-anfitriões podem tudo. Pausar para todos qualquer pessoa pode, sempre.</p>
               ${PERM_LIST.map(
                 ([k, t, d]) => `<label class="perm"><span><b>${t}</b><span class="muted small">${d}</span></span><input type="checkbox" class="sw" data-perm="${k}" ${
                   perms()[k] ? 'checked' : ''
                 }></label>`
               ).join('')}
               <p class="muted small" style="margin-top:8px">Para dar controle total a alguém, use <b>Tornar co-anfitrião</b> na aba Pessoas.</p>
               <h3>Quando a fila acabar</h3>
               <label class="perm"><span><b>Tocar recomendações</b><span class="muted small">Segue com as recomendações do ${APP} do anfitrião, todo mundo junto. Desligado: a Jam para no fim.</span></span><input type="checkbox" class="sw" id="jam-autoplay" ${
                 autoplayOn() ? 'checked' : ''
               }></label>`
            : `<h3>Seu papel</h3><p class="muted small">${
                isCohost() ? 'Você é co-anfitrião: controla a música e a fila.' : 'Convidado. ' + guestSummary()
              }</p>`
        }
        ${
          r.saved && r.saved.ownerUid === cfg.uid
            ? `<h3>Jam salva</h3>
               <p class="muted small">O código ${esc(r.code)} é sempre o mesmo. Você liga e desliga quando quiser.</p>
               <div class="field" style="margin-top:8px"><input id="jam-rename" value="${esc(r.saved.name)}" maxlength="40"><button class="b g s" data-a="rename">Renomear</button></div>
               <div class="actions" style="margin-top:8px"><button class="b g s" data-a="unsave">Deixar de salvar</button></div>
               <p class="muted small" style="margin-top:6px">Se deixar de salvar, ela vira uma Jam comum e some depois de 6 h vazia.</p>`
            : ''
        }
        ${HAS_MATCH ? `<h3>Jam Match</h3>
        <label class="perm"><span><b>Participar do Jam Match</b><span class="muted small">Compara suas músicas curtidas e os artistas que você segue com os da Jam. Os outros veem só a porcentagem e o que vocês têm em comum, nunca a sua lista inteira.</span></span><input type="checkbox" class="sw" id="jam-match" ${
          cfg.matchOn ? 'checked' : ''
        }></label>` : ''}
        ${SERVICE === 'spotify' ? `<h3>Outro aparelho</h3>
        <label class="perm"><span><b>Sincronizar quando tocar em outro aparelho</b><span class="muted small">Se o som estiver saindo no celular ou na TV (Spotify Connect), este PC continua mandando na música e mantém a Jam junta. Desligado: a Jam para de mexer até você tocar pelo PC de novo.</span></span><input type="checkbox" class="sw" id="jam-syncremote" ${
          cfg.syncRemote ? 'checked' : ''
        }></label>` : ''}
        ${
          Math.abs(S.clockOffset) > 1000
            ? `<p class="small" style="margin-top:12px;padding:10px 12px;border-radius:8px;background:#2a2a2a;color:#fff">O relógio do Windows está ${(Math.abs(S.clockOffset) / 1000).toFixed(1)} s ${
                S.clockOffset > 0 ? 'atrasado' : 'adiantado'
              }. A Jam compensa sozinha, mas vale acertar: Configurações → Hora e idioma → Data e hora → <b>Sincronizar agora</b>.</p>`
            : ''
        }
        <h3>Ouvindo eco com outro PC?</h3>
        <p class="muted small">Cada PC demora um pouco diferente para o som sair na caixa ou no fone (placa de som, driver, Bluetooth), e a Jam não consegue medir isso. Ouça os dois juntos: se o <b>seu</b> som sai <b>atrás</b>, aperte <b>+</b>; se sai na frente, aperte <b>−</b>. Vale na hora e fica salvo neste PC.</p>
        <p class="muted small">Fone ou caixa <b>Bluetooth</b> costuma precisar de <b>150 a 250 ms</b>: comece pelos botões de 100 e 50 e termine com os de 10.</p>
        <div class="beepbox">
          <button class="b ${S.beeps ? 'g s' : 's'}" data-a="beeps">${S.beeps ? 'Parar bipes' : 'Testar com bipes'}</button>
          <span class="muted small">${S.beeps ? `Tocando em todos os PCs da Jam. O seu é o bipe <b>${beepVoice().name}</b>.` : 'Liga um bipe por segundo em <b>todos os PCs</b> da Jam, cada um com um som. Com a música pausada, ajuste até os bipes virarem um só.'}</span>
        </div>
        <div class="offbtns">
          <button class="b g s" data-a="offadj" data-v="-100">−100</button><button class="b g s" data-a="offadj" data-v="-50">−50</button><button class="b g s" data-a="offadj" data-v="-10">−10</button>
          <button class="b g s" data-a="offadj" data-v="0">Zerar</button>
          <button class="b g s" data-a="offadj" data-v="10">+10</button><button class="b g s" data-a="offadj" data-v="50">+50</button><button class="b g s" data-a="offadj" data-v="100">+100</button>
        </div>
        <input id="jam-offset" type="range" min="-1500" max="1500" step="10" value="${cfg.offset}" style="margin-top:8px">
        <div class="muted small">Atual: <b id="jam-offset-v">${cfg.offset} ms</b> · relógio do PC: ${S.clockOffset >= 0 ? '−' : '+'}${(Math.abs(S.clockOffset) / 1000).toFixed(1)} s · ajuste aprendido: ${Math.round(S.seekLatency)} ms${S.device ? ` (no ${esc(S.device)}: ${Math.round(S.remoteLatency)} ms)` : ''} · ping: ${S.rtt} ms</div>
        ${serverBox}`;
    }

    const online = r.members.filter((m) => m.online).length;
    panel.innerHTML = html(`
      <div class="body${tab === 'chat' ? ' chatmode' : ''}">${conn}
        <div class="card">
          ${r.saved ? `<div class="jam-title">${esc(r.saved.name)}<span class="tag">Salva</span></div>` : ''}
          <div class="top"><span class="muted">Jam · ${online} ${online === 1 ? 'pessoa' : 'pessoas'}</span>
            <span style="display:flex;align-items:center;gap:4px"><span id="jam-badge"></span>${ib('leave', IC.leave, 'Sair da Jam')}${ib('close', IC.close, 'Fechar')}</span></div>
          <div class="code" data-a="copy" title="Clique para copiar o código">${esc(r.code)}</div>
          <div class="actions"><button class="b s" data-a="invite">${IC.link}<span>Copiar link de convite</span></button>${
            !r.saved && isHost() && !S.saving ? '<button class="b g s" data-a="save" title="Código fixo: você liga e desliga quando quiser">Salvar Jam</button>' : ''
          }${
            r.saved && r.saved.ownerUid === cfg.uid
              ? `<button class="b g s" data-a="off">${S.confirmOff ? 'Confirmar: desligar para todos' : 'Desligar'}</button>`
              : ''
          }</div>
          ${
            S.saving && !r.saved
              ? `<label class="lbl" for="jam-savename">Nome da Jam</label>
                 <div class="field"><input id="jam-savename" value="${esc('Jam de ' + myName())}" maxlength="40"><button class="b s" data-a="savejam">Salvar</button>${ib('cancelsave', IC.close, 'Cancelar')}</div>
                 <p class="muted small" style="margin-top:6px">O código ${esc(r.code)} fica fixo e a Jam não expira. Fila e chat ficam guardados quando você desliga.</p>`
              : ''
          }
        </div>
        <div class="chips">
          <button class="${tab === 'queue' ? 'on' : ''}" data-tab="queue">Fila</button>
          <button class="${tab === 'chat' ? 'on' : ''}" data-tab="chat">Chat${S.unread && tab !== 'chat' ? `<span class="badge">${S.unread}</span>` : ''}</button>
          <button class="${tab === 'people' ? 'on' : ''}" data-tab="people">Pessoas</button>
          <button class="${tab === 'history' ? 'on' : ''}" data-tab="history">Histórico</button>
          ${HAS_MATCH ? `<button class="${tab === 'match' ? 'on' : ''}" data-tab="match">Match</button>` : ''}
          ${S.account && S.account.dev ? `<button class="${tab === 'lab' ? 'on' : ''}" data-tab="lab">Lab</button>` : ''}
          <button class="${tab === 'settings' ? 'on' : ''}" data-tab="settings">Ajustes</button>
        </div>
        ${content}
      </div>`);
    renderSyncBadge();
  }

  panel.addEventListener('click', async (e) => {
    const tabBtn = e.target.closest('#jam-panel [data-tab]');
    if (tabBtn) {
      if (tabBtn.dataset.tab === 'lab' && hasPage()) return openLab(); // o Lab tem página própria
      tab = tabBtn.dataset.tab;
      return render();
    }
    const el = e.target.closest('[data-a]');
    if (!el) return;
    const a = el.dataset.a;
    const rowEl = el.closest('[data-id]');
    const id = rowEl && rowEl.dataset.id;
    const val = (sel) => (panel.querySelector(sel) || {}).value || '';

    switch (a) {
      case 'close':
        return panel.classList.remove('open');
      case 'authlogin':
      case 'authregister':
        S.authMode = a === 'authlogin' ? 'login' : 'register';
        S.authErr = '';
        render();
        return setTimeout(() => panel.querySelector('#jam-user') && panel.querySelector('#jam-user').focus(), 0);
      case 'authcancel':
        S.authMode = null;
        S.authErr = '';
        return render();
      case 'authgo': {
        if (S.authBusy) return;
        const username = val('#jam-user').trim();
        const password = val('#jam-pass');
        const reg = S.authMode === 'register';
        const fail = (t) => ((S.authErr = t), render(), panel.querySelector('#jam-user') && (panel.querySelector('#jam-user').value = username));
        if (!username || !password) return fail('Preencha usuário e senha.');
        if (reg && password !== val('#jam-pass2')) return fail('As senhas não são iguais.');
        if (!S.connected) return fail('Sem conexão com o servidor.');
        S.authBusy = true;
        S.authErr = '';
        // A chave vai junto: o servidor passa as Jams salvas deste PC para a conta.
        send({ t: reg ? 'account:register' : 'account:login', username, password, key: cfg.key });
        render();
        const u = panel.querySelector('#jam-user');
        if (u) u.value = username;
        return;
      }
      case 'logout':
        send({ t: 'account:logout', key: cfg.key, name: cfg.name || S.displayName || 'Convidado' });
        cfg.token = '';
        S.account = null;
        notify('Jam: você saiu da conta');
        return render();
      case 'photo': {
        const f = panel.querySelector('#jam-photo');
        if (f) f.click();
        return;
      }
      case 'matchon':
        cfg.matchOn = true;
        sendMatchProfile();
        return render();
      case 'matchadd': {
        const i = Number(el.closest('[data-mi]') && el.closest('[data-mi]').dataset.mi);
        const r = S.room;
        const sug = ((S.match && S.match.suggestions) || []).filter((x) => !r.queue.some((q) => q.uri === x.uri) && !(r.playback.item && r.playback.item.uri === x.uri));
        const x = sug[i];
        if (!x) return;
        return send({ t: 'queue:add', item: { uri: x.uri, name: x.name, artists: x.artists, image: x.image, durationMs: x.durationMs } });
      }
      case 'nophoto':
        return send({ t: 'account:avatar', remove: true });
      case 'jump': {
        const c = panel.querySelector('.chat');
        S.chatNew = false;
        if (c) c.scrollTo({ top: c.scrollHeight, behavior: 'smooth' });
        return;
      }
      case 'chat': {
        const input = panel.querySelector('#jam-chat');
        const text = (input && input.value.trim()) || '';
        if (!text) return;
        if (!send({ t: 'chat', text })) return notify('Jam: sem conexão', true);
        input.value = '';
        input.focus();
        return;
      }
      case 'enter': {
        const code = el.closest('[data-code]').dataset.code;
        cfg.name = val('#jam-name').trim() || cfg.name;
        S.wantRoom = code;
        tab = 'queue';
        return send({ t: 'join', code, name: myName() });
      }
      case 'forget': {
        const code = el.closest('[data-code]').dataset.code;
        cfg.savedJams = cfg.savedJams.filter((j) => j.code !== code);
        S.lobby = (S.lobby || []).filter((j) => j.code !== code);
        return render();
      }
      case 'save':
        S.saving = true;
        render();
        setTimeout(() => {
          const i = panel.querySelector('#jam-savename');
          if (i) (i.focus(), i.select());
        }, 0);
        return;
      case 'cancelsave':
        S.saving = false;
        return render();
      case 'savejam':
        S.saving = false;
        send({ t: 'room:save', name: val('#jam-savename').trim() });
        return notify('Jam salva: o código fica sempre o mesmo');
      case 'rename':
        send({ t: 'room:save', name: val('#jam-rename').trim() });
        return notify('Jam: nome salvo');
      case 'unsave':
        return send({ t: 'room:unsave' });
      case 'off':
        if (!S.confirmOff) {
          S.confirmOff = true;
          render();
          setTimeout(() => {
            S.confirmOff = false;
            render();
          }, 4000);
          return;
        }
        S.confirmOff = false;
        return send({ t: 'room:off' });
      case 'create':
        if (!S.account) cfg.name = val('#jam-name').trim();
        if (!S.connected) return notify('Jam: sem conexão com o servidor', true);
        return send({ t: 'create', name: myName() });
      case 'join': {
        cfg.name = val('#jam-name').trim() || cfg.name;
        const code = val('#jam-code').trim().toUpperCase();
        if (!code) return;
        S.wantRoom = code;
        if (!S.connected) return notify('Jam: sem conexão, vou entrar assim que conectar');
        return send({ t: 'join', code, name: myName() });
      }
      case 'server': {
        const v = val('#jam-server').trim();
        if (!/^wss?:\/\//.test(v)) return notify('Jam: use ws:// ou wss://', true);
        cfg.server = v;
        S.reconnectDelay = 1000;
        connect();
        return notify('Jam: servidor salvo');
      }
      case 'savename':
        cfg.name = val('#jam-name').trim();
        if (S.room) send({ t: 'join', code: S.room.code, name: myName() });
        return notify('Jam: nome salvo');
      case 'leave':
        send({ t: 'leave' });
        S.room = null;
        S.wantRoom = '';
        cfg.lastRoom = '';
        return render();
      case 'copy':
        try {
          await Spicetify.Platform.ClipboardAPI.copy(S.room.code);
        } catch {
          try {
            await navigator.clipboard.writeText(S.room.code);
          } catch {}
        }
        return notify(`Código ${S.room.code} copiado`);
      case 'update':
        // Baixa o instalador; ele atualiza a extensão e reaplica no Spotify.
        window.open(httpBase() + (HOST.updatePath || '/download'));
        return;
      case 'invite': {
        const link = inviteUrl(S.room.code);
        try {
          await Spicetify.Platform.ClipboardAPI.copy(link);
        } catch {
          try {
            await navigator.clipboard.writeText(link);
          } catch {}
        }
        return notify('Link de convite copiado: ' + link);
      }
      case 'play':
      case 'pause':
      case 'next':
      case 'prev':
        return send({ t: 'cmd', op: a });
      case 'playnow':
        return send({ t: 'cmd', op: 'playNow', id });
      case 'beeps':
        return send({ t: 'beeps', on: !S.beeps });
      case 'offadj':
        return setManualOffset(Number(el.dataset.v) === 0 ? 0 : cfg.offset + Number(el.dataset.v));
      case 'histplay':
        return send({ t: 'cmd', op: 'playHistory', id });
      case 'rm':
        return send({ t: 'queue:remove', id });
      case 'up':
      case 'down': {
        const idx = S.room.queue.findIndex((q) => q.id === id);
        return send({ t: 'queue:move', id, to: idx + (a === 'up' ? -1 : 1) });
      }
      case 'cohost': {
        const uid = el.closest('[data-uid]').dataset.uid;
        return send({ t: 'role', uid, cohost: !(S.room.cohosts || []).includes(uid) });
      }
      case 'kick': {
        const uid = el.closest('[data-uid]').dataset.uid;
        if (S.confirmKick !== uid) {
          S.confirmKick = uid;
          notify('Jam: clique de novo no ícone vermelho para remover');
          render();
          setTimeout(() => {
            if (S.confirmKick === uid) (S.confirmKick = null), render();
          }, 4000);
          return;
        }
        S.confirmKick = null;
        return send({ t: 'kick', uid });
      }
      case 'host': {
        const uid = el.closest('[data-uid]').dataset.uid;
        if (S.confirmHost !== uid) {
          S.confirmHost = uid;
          notify('Jam: clique de novo na coroa para passar o anfitrião');
          render();
          setTimeout(() => {
            if (S.confirmHost === uid) (S.confirmHost = null), render();
          }, 4000);
          return;
        }
        S.confirmHost = null;
        send({ t: 'transfer', uid });
        return notify('Jam: anfitrião passado. Você continua como co-anfitrião.');
      }
      case 'addcurrent': {
        const it = itemFromPlayer();
        if (!it || !ITEM_RE.test(it.uri || '')) {
          return notify('Jam: não achei a música que está tocando no seu Spotify', true);
        }
        return send({ t: 'queue:add', item: it });
      }
      case 'link': {
        const raw = val('#jam-link').trim();
        const m = raw.match(/(track|episode|album|playlist)[/:]([A-Za-z0-9]{10,40})/);
        if (!m) return notify('Jam: link inválido', true);
        panel.querySelector('#jam-link').value = '';
        return addUris([`spotify:${m[1]}:${m[2]}`], false);
      }
    }
  });

  // Enter envia: chat, código, link e nome da Jam.
  panel.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    const map = { 'jam-chat': 'chat', 'jam-code': 'join', 'jam-link': 'link', 'jam-savename': 'savejam', 'jam-rename': 'rename', 'jam-pass': 'authgo', 'jam-pass2': 'authgo' };
    const a = map[e.target.id];
    if (!a) return;
    e.preventDefault();
    const btn = panel.querySelector(`[data-a="${a}"]`);
    if (btn) btn.click();
  });

  panel.addEventListener('input', (e) => {
    if (e.target.id === 'jam-offset') setManualOffset(Number(e.target.value));
  });
  // Ajuste manual de atraso (eco com outro PC): grava e corrige já, sem esperar o laço (que podia levar 15 s).
  function setManualOffset(v) {
    cfg.offset = Math.max(-1500, Math.min(1500, Math.round(v / 10) * 10)); // até 1,5 s: TV, receiver e Bluetooth ruim passam de 500 ms
    const val = panel.querySelector('#jam-offset-v');
    if (val) val.textContent = `${cfg.offset} ms`;
    const range = panel.querySelector('#jam-offset');
    if (range && Number(range.value) !== cfg.offset) range.value = String(cfg.offset);
    clearTimeout(S.offsetTimer);
    S.offsetTimer = setTimeout(() => {
      jlog('ajuste manual', { ms: cfg.offset });
      const p = S.room && S.room.playback;
      if (!inJam() || S.remote || !p || !p.playing || !P.isPlaying() || currentUri() !== (p.item && p.item.uri)) return;
      const expected = expectedPosition();
      if (expected < 0 || nearRoomEnd(3000)) return;
      S.smallDriftTicks = 0;
      S.calib = { until: Date.now() + 9000, left: 3 };
      if (HOST.setRate && Math.abs(progress() - expected) <= NUDGE_MAX) return; // a velocidade acerta sem cortar o som
      localSeek(expected + lat());
    }, 700); // vários toques seguidos viram um pulo só
  }
  panel.addEventListener('change', (e) => {
    if (e.target.id === 'jam-photo' && e.target.files && e.target.files[0]) uploadPhoto(e.target.files[0]);
    if (e.target.id === 'jam-syncremote') {
      cfg.syncRemote = e.target.checked;
      checkDevice(true);
    }
    if (e.target.id === 'jam-match') {
      cfg.matchOn = e.target.checked;
      sendMatchProfile();
      render();
    }
    if (e.target.id === 'jam-autoplay') send({ t: 'settings', autoplay: e.target.checked });
    if (e.target.id === 'jam-guests') send({ t: 'settings', guestsControl: e.target.checked });
    if (e.target.dataset && e.target.dataset.perm) send({ t: 'settings', perms: { [e.target.dataset.perm]: e.target.checked } });
  });

  // Atualiza o tempo da música no painel.
  setInterval(() => panel.classList.contains('open') && renderSyncBadge(), 1000);

  // Nome padrão = nome da conta do Spotify.
  (async () => {
    try {
      const u = await Spicetify.Platform.UserAPI.getUser();
      S.displayName = u && (u.displayName || u.username);
    } catch {}
  })();

  // Link de convite: a página /j/CODIGO abre spotify:search:jam-CODIGO; aqui a gente pega essa busca e entra.
  function checkInvite(loc) {
    const m = decodeURIComponent((loc && loc.pathname) || '').match(/^\/search\/jam-([A-Za-z0-9]{4,12})\b/i);
    if (!m) return;
    const code = m[1].toUpperCase();
    try {
      Spicetify.Platform.History.replace('/');
    } catch {}
    tab = 'queue';
    openJam();
    if (S.room && S.room.code === code) {
      render();
      return notify(`Jam: você já está na Jam ${code}`);
    }
    S.wantRoom = code;
    if (S.connected) send({ t: 'join', code, name: myName() });
    else notify(`Jam: conectando para entrar na Jam ${code}…`);
    render();
  }
  // Spicetify.Platform.History pode ainda não existir quando a extensão carrega: espera ficar pronto.
  (function watchHistory() {
    const H = Spicetify.Platform && Spicetify.Platform.History;
    if (!H || !H.listen) return setTimeout(watchHistory, 500);
    // Conforme a versão, listen entrega (location, action) ou ({ location, action }).
    H.listen((a, b) => checkInvite(a && typeof a.pathname === 'string' ? a : (a && a.location) || b));
    checkInvite(H.location);
  })();

  computeUid().finally(connect);
})();
