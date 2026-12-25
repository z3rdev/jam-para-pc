// Adaptador do YouTube Music. Roda no mundo da página, antes do jam.js, e faz duas coisas:
//   window.Spicetify  imita as partes do Spicetify que o jam.js usa (player, armazenamento, avisos, botão)
//   window.JamHost    diz ao jam.js o que é diferente aqui (serviço, anúncios, velocidade, textos…)
// O site não tem API oficial para isto: tudo que depende do interior dele fica neste arquivo.
(() => {
  if (window.JamHost) return;
  const now = () => Date.now();
  const URI = 'ytmusic:track:';
  const uriOf = (id) => URI + id;
  const idOf = (uri) => String(uri || '').slice(URI.length);

  // O convite chega como music.youtube.com/#jam=CODIGO. O site apaga o # ao abrir: guarda já.
  let invite = null;
  let openOnLoad = false;
  function readHash() {
    const m = location.hash.match(/^#jam(?:=([A-Za-z0-9]{4,12}))?$/);
    if (!m) return false;
    if (m[1]) invite = m[1];
    else openOnLoad = true;
    return true;
  }
  readHash();

  const policy = window.trustedTypes ? trustedTypes.createPolicy('jam-pc', { createHTML: (s) => s }) : { createHTML: (s) => s };

  // ---------------- peças do site ----------------
  const app = () => document.querySelector('ytmusic-app');
  const mp = () => {
    const el = document.getElementById('movie_player');
    return el && typeof el.playVideo === 'function' ? el : null;
  };
  const video = () => document.querySelector('#movie_player video');
  function store() {
    const q = (app() || {}).queue || (document.querySelector('#queue') || {}).queue;
    const s = q && q.store;
    return (s && (s.store || s)) || null;
  }
  const queueState = () => {
    const s = store();
    return (s && s.getState && s.getState().queue) || null;
  };
  const videoId = () => {
    const p = mp();
    const d = p && p.getVideoData && p.getVideoData();
    return (d && d.video_id) || '';
  };
  const adOn = () => {
    const p = mp();
    if (!p) return false;
    return p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting') || (!!p.getAdState && p.getAdState() === 1);
  };

  // ---------------- músicas da fila do site ----------------
  // A fila às vezes embrulha a música com a versão clipe/áudio; usa sempre a principal, que é a mesma para todos.
  const plain = (c) => {
    const w = c && c.playlistPanelVideoWrapperRenderer;
    return w ? w.primaryRenderer : c;
  };
  const text = (t) => (t ? (t.runs ? t.runs.map((r) => r.text).join('') : t.simpleText || '') : '');
  const lengthMs = (s) => (/^[\d:]+$/.test(s) ? s.split(':').reduce((a, x) => a * 60 + Number(x), 0) * 1000 : 0);
  const cache = new Map(); // id -> { content, item }
  function remember(content) {
    const c = plain(content);
    const r = c && c.playlistPanelVideoRenderer;
    if (!r || !/^[\w-]{11}$/.test(r.videoId || '')) return null;
    const th = (r.thumbnail && r.thumbnail.thumbnails) || [];
    const item = {
      uri: uriOf(r.videoId),
      name: text(r.title),
      artists: text(r.shortBylineText) || text(r.longBylineText).split(' • ')[0],
      image: (th[th.length - 1] || {}).url || '',
      durationMs: lengthMs(text(r.lengthText)),
    };
    cache.delete(r.videoId);
    cache.set(r.videoId, { content: c, item });
    if (cache.size > 600) cache.delete(cache.keys().next().value);
    return item;
  }
  async function fetchItems(ids) {
    const net = (app() || {}).networkManager;
    if (!net) return [];
    const Q = queueState();
    const r = await net.fetch('/music/get_queue', { queueContextParams: (Q && Q.queueContextParams) || '', videoIds: ids });
    return ((r && r.queueDatas) || []).map((d) => remember(d.content)).filter(Boolean);
  }
  const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('demorou demais')), ms))]);

  // ---------------- player ----------------
  const listeners = { songchange: new Set(), onplaypause: new Set() };
  const emit = (ev) => {
    for (const fn of listeners[ev]) {
      try {
        fn();
      } catch (e) {
        console.error('[Jam]', e);
      }
    }
  };

  let cur = null; // música confirmada (só muda junto com o evento songchange)
  let playing = false;
  let state = -1;
  let loadAt = 0;
  let want = null; // última música que a Jam mandou carregar
  let pauseWhenLoaded = false; // a Jam pausou antes de a música terminar de carregar
  let pauseTimer = null;
  let last = { pos: 0, at: 0 }; // última posição vista, para reconhecer um pulo da pessoa
  let ownSeekAt = 0;
  let userSeekAt = 0;
  const RETRY_MS = 30000;
  const failed = new Map(); // id -> quando deu erro (indisponível no país, falha do site…): espera antes de tentar de novo
  const isFailed = (id) => now() - (failed.get(id) || 0) < RETRY_MS;

  function setPlaying(v) {
    clearTimeout(pauseTimer);
    pauseTimer = null;
    if (playing === v) return;
    playing = v;
    emit('onplaypause');
  }

  // Confirma a música que o player carregou.
  function commit() {
    const id = videoId();
    if (!id) return;
    if (want && want.id !== id && now() - want.at < 6000) {
      // O site trocou por outra versão (clipe/áudio): pede de novo, direto ao player.
      if (!want.forced) {
        want.forced = true;
        mp().loadVideoById(want.id);
      }
      return;
    }
    const p = mp();
    const d = ((p.getPlayerResponse && p.getPlayerResponse()) || {}).videoDetails || {};
    const known = (cache.get(id) || {}).item || {};
    const th = (d.thumbnail && d.thumbnail.thumbnails) || [];
    const mine = d.videoId === id ? d : {};
    const next = {
      id,
      name: known.name || mine.title || (cur && cur.id === id && cur.name) || '',
      artists: known.artists || mine.author || (cur && cur.id === id && cur.artists) || '',
      image: known.image || (mine.videoId && (th[th.length - 1] || {}).url) || '',
      lengthMs: known.durationMs || Number(mine.lengthSeconds) * 1000 || 0,
    };
    const changed = !cur || cur.id !== id;
    cur = next;
    if (!changed) return;
    last = { pos: 0, at: now() };
    userSeekAt = 0;
    emit('songchange');
  }

  function onState(s) {
    state = s;
    if (s === -1) loadAt = now();
    if (adOn()) return;
    if (s === 1) {
      if (pauseWhenLoaded) {
        pauseWhenLoaded = false;
        mp().pauseVideo();
        return;
      }
      if (cur && videoId() !== cur.id) commit();
      setPlaying(true);
    } else if (s === 0 || s === 5) setPlaying(false);
    else if (s === 2) {
      pauseWhenLoaded = false;
      // Ao trocar de música o player passa por "pausado" por alguns ms: só vale se continuar parado.
      clearTimeout(pauseTimer);
      pauseTimer = setTimeout(() => {
        if (state !== 2 || adOn() || (cur && videoId() !== cur.id)) return;
        // "Ainda está ouvindo?" pausa sozinho: na Jam isso não pode parar a música de todo mundo.
        const ask = document.querySelector('ytmusic-you-there-renderer');
        if (ask && ask.getClientRects().length && HOST.inJam && HOST.inJam()) return mp().playVideo();
        setPlaying(false);
      }, 250);
    }
  }

  function onError() {
    const id = videoId() || (want && want.id);
    if (!id || isFailed(id)) return;
    failed.set(id, now());
    if (!HOST.inJam || !HOST.inJam()) return;
    toast('Jam: o YouTube Music não conseguiu tocar esta música aqui. A Jam segue; tento de novo em 30 s.', true);
    mp().pauseVideo(); // senão o site pula para outra sozinho
  }

  let hooked = null;
  function hookPlayer() {
    const p = mp();
    if (!p || p === hooked) return;
    hooked = p;
    p.addEventListener('onStateChange', onState);
    p.addEventListener('onError', onError);
    p.addEventListener('videodatachange', (kind) => (kind === 'dataloaded' || kind === 'newdata') && setTimeout(commit, 0));
    state = p.getPlayerState();
    commit();
    if (state === 1 && !adOn()) setPlaying(true);
  }

  let wasAd = false;
  // O site às vezes troca de música sem o evento chegar: confere de tempos em tempos.
  setInterval(() => {
    hookPlayer();
    hookStore();
    hookButton();
    const p = mp();
    if (!p) return;
    const id = videoId();
    const ad = adOn();
    if (wasAd && !ad) loadAt = now(); // o anúncio acabou: a música ainda vai carregar
    wasAd = ad;
    if (id && (!cur || cur.id !== id) && p.getPlayerState() === 1) commit();
    if (!adOn() && p.getPlayerState() === 1 && !playing && !pauseWhenLoaded && cur && cur.id === id) setPlaying(true); // fim do anúncio
  }, 500);

  // Pulo da pessoa (barra do player): um "seeking" que a Jam não pediu e que cai longe de onde a música estava.
  const inPlayer = (e) => e.target === video();
  document.addEventListener('timeupdate', (e) => inPlayer(e) && !adOn() && !e.target.seeking && (last = { pos: e.target.currentTime * 1000, at: now() }), true);
  document.addEventListener(
    'seeking',
    (e) => {
      if (!inPlayer(e) || adOn() || !cur || videoId() !== cur.id) return;
      if (now() - ownSeekAt < 1000 || now() - loadAt < 1500) return;
      const expected = last.pos + (playing ? now() - last.at : 0);
      if (Math.abs(e.target.currentTime * 1000 - expected) > 1500) userSeekAt = now();
    },
    true
  );

  const Player = {
    get origin() {
      return mp();
    },
    get data() {
      if (!cur) return {};
      return { item: { uri: uriOf(cur.id), name: cur.name, artists: [{ name: cur.artists }], metadata: { image_url: cur.image }, duration: { milliseconds: Player.getDuration() } } };
    },
    getProgress() {
      const p = mp();
      if (!p || adOn()) return last.pos;
      if (cur && videoId() !== cur.id) return last.pos; // trocando de música
      return (p.getCurrentTime() || 0) * 1000;
    },
    getDuration() {
      const p = mp();
      if (p && !adOn() && cur && videoId() === cur.id) return (p.getDuration() || 0) * 1000 || cur.lengthMs;
      return cur ? cur.lengthMs : 0;
    },
    isPlaying: () => playing,
    play() {
      const p = mp();
      if (!p) return;
      pauseWhenLoaded = false;
      const id = cur && cur.id;
      if (failed.has(id) && !isFailed(id)) {
        failed.delete(id); // depois de um erro o player não volta só com o play: carrega de novo no mesmo ponto
        loadAt = now();
        p.loadVideoById(id, last.pos / 1000);
      } else p.playVideo();
      askForClick();
    },
    pause() {
      const p = mp();
      if (!p) return;
      if (state !== 1 && state !== 2) pauseWhenLoaded = true;
      p.pauseVideo();
      setPlaying(false);
    },
    seek(ms) {
      const p = mp();
      if (!p) return;
      ownSeekAt = now();
      userSeekAt = 0;
      last = { pos: ms, at: now() };
      p.seekTo(ms / 1000, true);
    },
    async playUri(uri) {
      const id = idOf(uri);
      const p = mp();
      if (!p) return;
      if (isFailed(id)) return Player.pause();
      const w = (want = { id, at: now(), forced: false });
      pauseWhenLoaded = false;
      loadAt = now();
      askForClick();
      const a = app();
      const s = store();
      // Player ainda fechado: abre a música como se a pessoa tivesse clicado nela (aparece a barra do player).
      if (!s || !a || a.playerUiState === 'INACTIVE') {
        if (a) a.dispatchEvent(new CustomEvent('yt-navigate', { bubbles: true, composed: true, detail: { endpoint: { watchEndpoint: { videoId: id } } } }));
        else p.loadVideoById(id);
        return;
      }
      if (!cache.has(id)) await within(fetchItems([id]), 1500).catch(() => {});
      if (want !== w) return; // já pediram outra
      const c = cache.get(id);
      const Q = queueState();
      if (!c || !Q) return p.loadVideoById(id);
      // Entra na fila do site logo depois da atual e vira a selecionada: capa, letra e barra acompanham.
      const at = Q.items.length ? Q.selectedItemIndex + 1 : 0;
      passThrough = true;
      try {
        s.dispatch({ type: 'ADD_ITEMS', payload: { nextQueueItemId: Q.nextQueueItemId, index: at, items: [c.content], shuffleEnabled: false, shouldAssignIds: true } });
        s.dispatch({ type: 'SET_INDEX', payload: at });
      } finally {
        passThrough = false;
      }
      setTimeout(() => want === w && videoId() !== id && !isFailed(id) && p.loadVideoById(id), 1500);
    },
    addEventListener: (ev, fn) => listeners[ev] && listeners[ev].add(fn),
    removeEventListener: (ev, fn) => listeners[ev] && listeners[ev].delete(fn),
  };

  // O Chrome só deixa tocar som depois de um clique na página (quem abre o convite ainda não clicou em nada).
  let askEl = null;
  let askTimer = null;
  function askForClick() {
    clearTimeout(askTimer);
    askTimer = setTimeout(() => {
      if (askEl || playing || adOn() || pauseWhenLoaded || !navigator.userActivation || navigator.userActivation.hasBeenActive) return;
      if (!HOST.inJam || !HOST.inJam()) return;
      askEl = document.createElement('button');
      askEl.id = 'jam-click';
      askEl.textContent = 'Clique para ouvir a Jam';
      askEl.addEventListener('click', () => {
        askEl.remove();
        askEl = null;
        const p = mp();
        if (p) p.playVideo();
      });
      document.body.appendChild(askEl);
    }, 1500);
  }

  // ---------------- "Tocar a seguir" / "Adicionar à fila" do site vão para a Jam ----------------
  let passThrough = false;
  let menuAdd = null; // { at, next }: a pessoa acabou de clicar num desses itens
  document.addEventListener(
    'click',
    (e) => {
      for (const el of e.composedPath()) {
        const d = el && el.data;
        const add = d && d.serviceEndpoint && d.serviceEndpoint.queueAddEndpoint;
        if (add) {
          menuAdd = { at: now(), next: add.queueInsertPosition === 'INSERT_AFTER_CURRENT_VIDEO' };
          return;
        }
      }
    },
    true
  );
  const localQueue = {
    addToQueue() {
      localQueue.refused = true; // o jam.js troca esta função; se ela rodar, a pessoa está fora da Jam
    },
  };
  const platformPlayer = {
    _queue: localQueue,
    playAsNextInQueue() {
      localQueue.refused = true;
    },
    removeFromQueue: async () => {},
  };
  function offerToJam(items, next) {
    localQueue.refused = false;
    if (next) platformPlayer.playAsNextInQueue(items);
    else localQueue.addToQueue(items);
    return !localQueue.refused;
  }
  let hookedStore = null;
  function hookStore() {
    const s = store();
    if (!s || !s.dispatch || s === hookedStore) return;
    hookedStore = s;
    const orig = s.dispatch;
    s.dispatch = function (a) {
      if (!passThrough && a && a.type === 'ADD_ITEMS' && menuAdd && now() - menuAdd.at < 8000 && a.payload) {
        const items = (a.payload.items || []).map(remember).filter(Boolean);
        const next = menuAdd.next;
        menuAdd = null;
        if (items.length && offerToJam(items, next)) return a;
      }
      return orig.apply(this, arguments);
    };
  }

  // O que o site vai tocar depois da atual (fila dele e, no fim, as recomendações), no formato do Spotify.
  Object.defineProperty(localQueue, '_queue', {
    get() {
      const Q = queueState();
      if (!Q) return { nextTracks: [] };
      const list = [...Q.items.slice(Q.selectedItemIndex + 1), ...(Q.autoplay === false ? [] : Q.automixItems || [])].slice(0, 8);
      return {
        nextTracks: list.map(remember).filter(Boolean).map((i) => ({
          provider: 'context',
          contextTrack: { uri: i.uri, uid: i.uri, metadata: { title: i.name, artist_name: i.artists, image_url: i.image, duration: String(i.durationMs) } },
        })),
      };
    },
  });

  // ---------------- Próxima / Anterior ----------------
  let skip = null;
  document.addEventListener(
    'click',
    (e) => {
      const b = e.target.closest && e.target.closest('ytmusic-player-bar .next-button, ytmusic-player-bar .previous-button');
      if (!b || !skip || !skip(b.classList.contains('next-button') ? 'next' : 'prev')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    true
  );
  if (navigator.mediaSession) {
    const orig = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
    navigator.mediaSession.setActionHandler = (action, fn) => {
      const op = { nexttrack: 'next', previoustrack: 'prev' }[action];
      return orig(action, op && fn ? (d) => (skip && skip(op)) || fn(d) : fn);
    };
  }

  // ---------------- botão no topo e avisos ----------------
  let button = null;
  let onButton = null;
  function hookButton() {
    if (!button || button.isConnected) return;
    const box = document.querySelector('ytmusic-nav-bar #right-content');
    if (box) box.prepend(button);
  }
  const panelOpen = () => !!document.querySelector('#jam-panel.open');
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || !e.data.jamPc || !onButton) return;
    if (e.data.jamPc === 'toggle' || !panelOpen()) onButton();
  });

  function toast(msg, isError) {
    let box = document.getElementById('jam-toasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'jam-toasts';
      box.setAttribute('role', 'status');
      document.body.appendChild(box);
    }
    const t = document.createElement('div');
    t.textContent = msg;
    if (isError) t.className = 'err';
    box.appendChild(t);
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => t.remove(), 4500);
  }

  // ---------------- o que o jam.js lê ----------------
  const HOST = (window.JamHost = {
    service: 'ytmusic',
    app: 'YouTube Music',
    itemRe: /^ytmusic:track:[\w-]{11}$/,
    html: (s) => policy.createHTML(s),
    match: false, // o Jam Match usa a biblioteca do Spotify
    isolateKeys: true,
    refineDuration: true,
    updatePath: '/youtube-music',
    updateHint: 'Baixe de novo e recarregue a extensão.',
    addHint: 'Use "Adicionar à fila" ou "Tocar a seguir" no menu (⋮) de uma música, álbum ou playlist: tudo vem para a Jam.',
    inJam: null, // o jam.js preenche
    busy: adOn,
    stalled() {
      if (state === 3 || (!!cur && (videoId() !== cur.id || isFailed(cur.id)))) return true;
      if (state !== -1) return false;
      const v = video();
      return now() - loadAt < 8000 || (!!v && !v.paused && v.readyState < 3); // ainda carregando: pular de novo só atrasa
    },
    takeUserSeek() {
      const ok = now() - userSeekAt < 1500;
      userSeekAt = 0;
      return ok;
    },
    setRate(r) {
      const v = video();
      if (v && !adOn()) v.playbackRate = r;
    },
    prefetch(uri) {
      const id = idOf(uri);
      if (!cache.has(id)) fetchItems([id]).catch(() => {});
    },
    async urisToItems(list) {
      const known = list.map((x) => (cache.get(idOf(x)) || {}).item);
      const missing = list.filter((_, i) => !known[i]).map(idOf);
      const got = missing.length ? await fetchItems(missing) : [];
      return list.map((x, i) => known[i] || got.find((g) => g.uri === x)).filter(Boolean);
    },
    onSkip: (fn) => (skip = fn),
    // Web Worker no iframe da extensão (ver bridge.js); imita a interface de um Worker.
    makeWorker() {
      const ch = new MessageChannel();
      const w = { onmessage: null, onerror: null, postMessage: (m) => ch.port1.postMessage(m), terminate: () => ch.port1.close() };
      let ok = false;
      ch.port1.onmessage = (e) => {
        if (e.data === 'pronto') ok = true;
        else if (w.onmessage) w.onmessage(e);
      };
      const iv = setInterval(() => {
        const f = document.getElementById('jam-pc-timer');
        if (!f || !f.dataset.ready) return;
        clearInterval(iv);
        f.contentWindow.postMessage('jam-timer', '*', [ch.port2]);
      }, 50);
      setTimeout(() => {
        clearInterval(iv);
        if (!ok && w.onerror) w.onerror();
      }, 5000);
      return w;
    },
    css: `
  /* Visual do YouTube Music: painel à direita, botões brancos. */
  #jam-panel{--jam-green:#fff;--jam-green-hover:#d9d9d9;--jam-muted:#aaa;left:auto;right:16px;transform:none;top:72px;max-height:calc(100vh - 160px);
    background:#212121;border:1px solid rgba(255,255,255,.1);border-radius:12px;z-index:2100;font-family:Roboto,"Noto Sans",sans-serif}
  #jam-panel input{background:#0f0f0f}
  #jam-panel input.sw:checked:before{background:#000}
  #jam-panel .mgen span,#jam-panel .update{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.2)}
  #jam-panel .chat-input{border-color:#3a3a3a}
  #jam-top{display:inline-flex;align-items:center;gap:6px;background:none;border:0;color:#fff;font:500 14px Roboto,sans-serif;cursor:pointer;padding:8px 12px;margin-right:4px;border-radius:999px}
  #jam-top:hover{background:rgba(255,255,255,.1)}
  #jam-top:focus-visible,#jam-click:focus-visible{outline:2px solid #fff;outline-offset:2px}
  #jam-toasts{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;gap:8px;z-index:2300;pointer-events:none}
  #jam-toasts div{background:#fff;color:#0f0f0f;font:400 14px/1.4 Roboto,sans-serif;padding:10px 16px;border-radius:8px;max-width:min(480px,90vw);box-shadow:0 4px 16px rgba(0,0,0,.4)}
  #jam-toasts div.err{background:#ffb4ab}
  #jam-click{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2400;background:#fff;color:#0f0f0f;border:0;border-radius:999px;padding:18px 32px;font:700 18px Roboto,sans-serif;cursor:pointer;box-shadow:0 0 0 100vmax rgba(0,0,0,.6)}`,
  });

  const noop = class {
    register() {}
  };
  const historyListeners = [];
  const inviteLocation = () => ({ pathname: invite ? `/search/jam-${invite}` : '/' });
  // Convite aberto numa aba que já estava no site. O popstate vem antes do hashchange, e o site apaga o # nele.
  window.addEventListener('popstate', (e) => {
    if (!readHash()) return;
    e.stopImmediatePropagation(); // para o site não é uma página: ele daria erro
    history.replaceState(history.state, '', location.pathname + location.search);
    if (invite) for (const fn of historyListeners) fn(inviteLocation());
    else if (onButton && !panelOpen()) onButton();
  });

  const start = (primary) => {
    window.Spicetify = {
      Player,
      Platform: {
        PlayerAPI: platformPlayer,
        History: {
          get location() {
            return inviteLocation();
          },
          listen: (fn) => historyListeners.push(fn),
          push() {},
          replace: () => (invite = null),
        },
      },
      LocalStorage: {
        // Outra aba já está com a Jam: esta não entra sozinha na sala (derrubaria a primeira).
        get: (k) => (k === 'jam-pc:room' && !primary ? null : localStorage.getItem(k)),
        set: (k, v) => localStorage.setItem(k, v),
      },
      showNotification: toast,
      Topbar: {
        Button: class {
          constructor(label, icon, onClick) {
            onButton = onClick;
            button = document.createElement('button');
            button.id = 'jam-top';
            button.title = 'Jam: ouvir junto';
            button.innerHTML = policy.createHTML(icon);
            button.append(label);
            button.addEventListener('click', onClick);
            hookButton();
            if (openOnLoad) setTimeout(onClick, 0); // o jam.js ainda está montando o painel
          }
        },
      },
      ContextMenu: { Item: noop },
      Menu: { Item: noop },
      URI: { Type: {}, fromString: () => ({}) },
    };
  };

  // Espera o player existir; a primeira aba com a Jam segura uma trava até ser fechada.
  const boot = setInterval(() => {
    if (!mp() || !app()) return;
    clearInterval(boot);
    hookPlayer();
    hookStore();
    if (!navigator.locks) return start(true);
    navigator.locks.request('jam-pc', { ifAvailable: true }, (lock) => {
      start(!!lock);
      return lock ? new Promise(() => {}) : null;
    });
  }, 200);
})();
