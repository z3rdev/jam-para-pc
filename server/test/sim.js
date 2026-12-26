// Teste de ponta a ponta com clientes simulados (sem Spotify).
// Sobe o servidor em memória, cria uma sala, entra com outro cliente com relógio "errado",
// e verifica relógio sincronizado, fila, permissões e troca automática de faixa.
process.env.DB_CLIENT = '';
process.env.S3_ENDPOINT = ''; // fotos em memória: o teste nunca grava no MinIO de verdade
process.env.PORT = process.env.PORT || '18787';
process.env.TRACK_START_LEAD_MS = '300';

const assert = require('assert');
const WebSocket = require('ws');
const crypto = require('crypto');
const { server, rooms, limits, createdByIp, authByIp, accounts } = require('../src/index');
const { uidFromKey } = require('../src/auth');
const { Room } = require('../src/room');

// Deezer falso: os testes nunca chamam APIs de verdade (gêneros e artistas parecidos do Jam Match).
const FAKE_DEEZER = {
  'Artista 1': { id: 1, related: ['Artista 9'], genre: 79 },
  'Artista 9': { id: 9, related: ['Artista 1'], genre: 79 },
  'Artista 2': { id: 2, related: [], genre: 80 },
};
require('../src/enrich').setFetcherForTest(async (url) => {
  const u = new globalThis.URL(url);
  if (u.hostname !== 'api.deezer.com') return null;
  if (u.pathname === '/genre') return { data: [{ id: 79, name: 'Samba/Pagode' }, { id: 80, name: 'Sertanejo' }] };
  if (u.pathname === '/search/artist') {
    const a = FAKE_DEEZER[u.searchParams.get('q')];
    return { data: a ? [{ id: a.id, name: u.searchParams.get('q') }] : [] };
  }
  const m = u.pathname.match(/^\/artist\/(\d+)\/(related|albums)$/);
  const a = m && Object.values(FAKE_DEEZER).find((v) => String(v.id) === m[1]);
  if (!a) return { data: [] };
  return m[2] === 'related' ? { data: a.related.map((n) => ({ name: n })) } : { data: [{ genre_id: a.genre }, { genre_id: a.genre }] };
});

const URL = `ws://localhost:${process.env.PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name, skewMs = 0) {
  const ws = new WebSocket(URL);
  const key = crypto.randomBytes(32).toString('base64url'); // a chave secreta do "PC" desta pessoa
  const c = { ws, name, key, uid: uidFromKey(key), state: null, msgs: [], offset: 0, samples: [] };
  const localNow = () => Date.now() + skewMs; // relógio local desajustado de propósito
  c.localNow = localNow;
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    c.msgs.push(m);
    if (m.t === 'state') c.state = m.state;
    if (m.t === 'pong') {
      const rtt = localNow() - m.c;
      c.samples.push({ rtt, offset: m.s - (m.c + rtt / 2) });
      c.offset = c.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
    }
  });
  // Como a extensão: create/join/lobby levam a chave (o uid que vai junto é ignorado pelo servidor).
  c.send = (m) => ws.send(JSON.stringify(['create', 'join', 'lobby'].includes(m.t) && !('key' in m) ? { key, ...m } : m));
  c.ready = new Promise((r) => ws.on('open', r));
  c.serverNow = () => localNow() + c.offset;
  return c;
}

const T = (id, durationMs, name) => ({ uri: `spotify:track:${id}`, name, artists: 'Teste', durationMs });

(async () => {
  await new Promise((r) => (server.listening ? r() : server.once('listening', r)));

  const host = client('Ana');
  const guest = client('Beto', -7345); // relógio do Beto está 7,3 s atrasado
  await Promise.all([host.ready, guest.ready]);

  // relógio
  for (let i = 0; i < 8; i++) {
    host.send({ t: 'ping', c: host.localNow() });
    guest.send({ t: 'ping', c: guest.localNow() });
    await sleep(30);
  }
  await sleep(100);
  const err = Math.abs(guest.serverNow() - Date.now());
  console.log(`erro do relógio do convidado após sync: ${err} ms (desvio real era 7345 ms)`);
  assert(err < 20, 'relógio deveria estar sincronizado em < 20 ms');

  // sala
  host.send({ t: 'create', uid: host.uid, name: host.name });
  await sleep(100);
  const code = host.state.code;
  assert(/^[A-Z2-9]{6}$/.test(code));
  guest.send({ t: 'join', code, uid: guest.uid, name: guest.name });
  await sleep(100);
  assert.strictEqual(guest.state.members.length, 2);
  console.log('sala', code, 'com', guest.state.members.map((m) => m.name).join(', '));

  // fila: primeira música começa sozinha, agendada no futuro
  guest.send({ t: 'queue:add', items: [T('aaaaaaaaaaaaaaaaaaaaaa', 1500, 'Faixa A'), T('bbbbbbbbbbbbbbbbbbbbbb', 60000, 'Faixa B')] });
  await sleep(80);
  let pb = host.state.playback;
  assert.strictEqual(pb.item.name, 'Faixa A');
  assert.strictEqual(pb.playing, true);
  assert(pb.at > Date.now(), 'início deve ser agendado no futuro (lead)');
  assert.strictEqual(host.state.queue.length, 1);
  assert.strictEqual(host.state.queue[0].addedBy, 'Beto');

  // os dois calculam a mesma posição esperada, apesar do relógio do Beto
  const posHost = pb.positionMs + (host.serverNow() - pb.at);
  const posGuest = pb.positionMs + (guest.serverNow() - guest.state.playback.at);
  console.log(`posição esperada: anfitrião ${posHost.toFixed(0)} ms, convidado ${posGuest.toFixed(0)} ms`);
  assert(Math.abs(posHost - posGuest) < 20);

  // URI inválida é rejeitada
  guest.send({ t: 'queue:add', item: { uri: 'javascript:alert(1)' } });
  await sleep(50);
  assert.strictEqual(host.state.queue.length, 1);

  // troca automática no fim da faixa A (1,5 s + lead 0,3 s)
  await sleep(2100);
  assert.strictEqual(host.state.playback.item.name, 'Faixa B', 'deveria ter avançado sozinho');
  assert.strictEqual(host.state.history[0].name, 'Faixa A');
  console.log('avançou sozinho para', host.state.playback.item.name);

  // pause / seek
  guest.send({ t: 'cmd', op: 'pause' });
  await sleep(50);
  assert.strictEqual(host.state.playback.playing, false);
  guest.send({ t: 'cmd', op: 'seek', ms: 30000 });
  await sleep(50);
  assert.strictEqual(host.state.playback.positionMs, 30000);

  // permissões: anfitrião bloqueia convidados
  host.send({ t: 'settings', guestsControl: false });
  await sleep(50);
  guest.send({ t: 'cmd', op: 'play' });
  await sleep(50);
  assert.strictEqual(host.state.playback.playing, false, 'convidado não pode dar play');
  assert(guest.msgs.some((m) => m.t === 'error'));
  host.send({ t: 'cmd', op: 'play' });
  await sleep(50);
  assert.strictEqual(host.state.playback.playing, true);
  assert.strictEqual(host.state.playback.by.name, 'Ana');

  // mesmo sem permissão, qualquer um pausa para todos, e todos sabem quem foi
  guest.send({ t: 'cmd', op: 'pause' });
  await sleep(50);
  assert.strictEqual(host.state.playback.playing, false, 'convidado deve conseguir pausar para todos');
  assert.strictEqual(host.state.playback.by.name, 'Beto');
  console.log('Beto pausou para todos mesmo com controle de convidados desligado');
  host.send({ t: 'cmd', op: 'play' });
  await sleep(50);

  // play/pause pelo botão do Spotify: a sala usa a posição e o instante exatos de quem apertou
  {
    const p0 = host.state.playback;
    const pos = Math.round(p0.positionMs + (guest.serverNow() - p0.at)) - 250; // Beto parou 250 ms "antes" da mensagem chegar
    guest.send({ t: 'cmd', op: 'pause', pos, at: Math.round(guest.serverNow()) });
    await sleep(50);
    assert.strictEqual(host.state.playback.playing, false);
    assert.strictEqual(host.state.playback.positionMs, pos, 'pause guarda a posição exata de quem apertou');
    const at = Math.round(host.serverNow()) - 200; // Ana deu play 200 ms antes da mensagem chegar
    host.send({ t: 'cmd', op: 'play', pos, at });
    await sleep(50);
    assert.strictEqual(host.state.playback.at, at, 'play usa o instante de quem apertou');
    assert.strictEqual(host.state.playback.positionMs, pos);
    guest.send({ t: 'cmd', op: 'pause', pos: pos + 99999, at: Math.round(guest.serverNow()) }); // dica absurda: ignorada
    await sleep(50);
    assert(Math.abs(host.state.playback.positionMs - pos) < 2000, 'dica fora do razoável é ignorada');
    host.send({ t: 'cmd', op: 'play' });
    await sleep(50);
    console.log('play/pause com posição exata de quem apertou (relógio do Beto 7,3 s errado)');
  }

  // anterior volta para a faixa A
  host.send({ t: 'cmd', op: 'prev' });
  await sleep(50);
  host.send({ t: 'cmd', op: 'prev' });
  await sleep(50);
  assert.strictEqual(host.state.playback.item.name, 'Faixa A');
  assert.strictEqual(host.state.queue[0].name, 'Faixa B');

  // chat: todo mundo recebe, quem entra depois recebe o histórico
  guest.send({ t: 'chat', text: '  oi   gente  ' });
  await sleep(50);
  const got = host.msgs.filter((m) => m.t === 'chat').pop();
  assert.strictEqual(got.msg.text, 'oi gente');
  assert.strictEqual(got.msg.name, 'Beto');
  guest.send({ t: 'chat', text: 'flood' }); // menos de 300 ms depois: ignorado
  await sleep(50);
  assert.strictEqual(host.msgs.filter((m) => m.t === 'chat').length, 1, 'flood deve ser ignorado');
  const caio = client('Caio');
  await caio.ready;
  caio.send({ t: 'join', code, uid: caio.uid, name: caio.name });
  await sleep(100);
  const hist = caio.msgs.find((m) => m.t === 'chat:history');
  assert.strictEqual(hist.messages.length, 1);
  console.log('chat: mensagem entregue e histórico enviado para quem entrou depois');

  // Jam salva: só o anfitrião salva; o dono desliga; ninguém entra desligada; o dono liga entrando
  guest.send({ t: 'room:save', name: 'Do Beto' });
  await sleep(50);
  assert.strictEqual(host.state.saved, null, 'convidado não pode salvar');
  host.send({ t: 'room:save', name: '  Sexta   da firma ' });
  await sleep(50);
  assert.deepStrictEqual(host.state.saved, { name: 'Sexta da firma', ownerUid: host.uid });
  caio.send({ t: 'lobby', uid: caio.uid, codes: [code, 'ZZZZZZ'] });
  host.send({ t: 'lobby', uid: host.uid, codes: [] });
  await sleep(50);
  const lc = caio.msgs.filter((m) => m.t === 'lobby').pop();
  assert.strictEqual(lc.rooms[0].name, 'Sexta da firma');
  assert.strictEqual(lc.rooms[0].mine, false);
  assert.deepStrictEqual(lc.missing, ['ZZZZZZ']);
  assert.strictEqual(host.msgs.filter((m) => m.t === 'lobby').pop().rooms[0].mine, true);
  guest.send({ t: 'room:off' });
  await sleep(50);
  assert.strictEqual(host.state.active, true, 'só o dono desliga');
  host.send({ t: 'room:off' });
  await sleep(50);
  for (const c of [host, guest, caio]) assert(c.msgs.some((m) => m.t === 'kicked' && m.off), c.name + ' deveria sair');
  guest.send({ t: 'join', code, uid: guest.uid, name: guest.name });
  await sleep(50);
  assert.strictEqual(guest.msgs.filter((m) => m.t === 'error').pop().code, 'off');
  host.send({ t: 'join', code, uid: host.uid, name: host.name });
  await sleep(50);
  assert.strictEqual(host.state.active, true, 'o dono liga entrando');
  assert.strictEqual(host.state.code, code, 'mesmo código');
  assert.strictEqual(host.state.playback.item.name, 'Faixa A', 'a fila continua guardada');
  assert.strictEqual(host.msgs.filter((m) => m.t === 'chat:history').pop().messages.length, 1, 'o chat continua guardado');
  guest.send({ t: 'join', code, uid: guest.uid, name: guest.name });
  await sleep(50);
  assert.strictEqual(guest.state.code, code);
  console.log(`Jam salva ${code}: desligou, recusou convidado, religou com o mesmo código, fila e chat`);
  // permissões separadas
  host.send({ t: 'settings', perms: { add: false, chat: false, remove: false } });
  await sleep(50);
  const q0 = host.state.queue.length;
  guest.send({ t: 'queue:add', item: T('NAOPODE000001', 1000, 'Bloqueada') });
  await sleep(300); // passa do limite anti-flood do chat também
  assert.strictEqual(host.state.queue.length, q0, 'convidado não adiciona com "add" desligado');
  guest.send({ t: 'chat', text: 'não deveria ir' });
  await sleep(50);
  assert(!host.msgs.some((m) => m.t === 'chat' && m.msg.text === 'não deveria ir'), 'chat desligado');
  host.send({ t: 'queue:add', item: T('DAANA0000001', 1000, 'Da Ana') });
  await sleep(50);
  const anaItem = host.state.queue.find((q) => q.name === 'Da Ana');
  assert.strictEqual(anaItem.addedByUid, host.uid);
  guest.send({ t: 'queue:remove', id: anaItem.id });
  await sleep(50);
  assert(host.state.queue.some((q) => q.id === anaItem.id), 'sem "remove", convidado não tira música dos outros');
  // co-anfitrião pode tudo
  host.send({ t: 'role', uid: guest.uid, cohost: true });
  await sleep(50);
  assert.deepStrictEqual(host.state.cohosts, [guest.uid]);
  guest.send({ t: 'queue:remove', id: anaItem.id });
  await sleep(50);
  assert(!host.state.queue.some((q) => q.id === anaItem.id), 'co-anfitrião remove');
  // passar anfitrião: quem passou vira co-anfitrião
  host.send({ t: 'transfer', uid: guest.uid });
  await sleep(50);
  assert.strictEqual(host.state.hostUid, guest.uid);
  assert.deepStrictEqual(host.state.cohosts, [host.uid]);
  console.log('permissões separadas, co-anfitrião e passar anfitrião ok');
  // remover da Jam: sai na hora e não volta por um tempo
  const duda = client('Duda');
  await duda.ready;
  duda.send({ t: 'join', code, uid: duda.uid, name: duda.name });
  await sleep(80);
  assert(host.state.members.some((m) => m.uid === duda.uid));
  duda.send({ t: 'kick', uid: guest.uid });
  await sleep(50);
  assert(host.state.members.some((m) => m.uid === guest.uid), 'convidado não remove ninguém');
  guest.send({ t: 'kick', uid: host.uid });
  await sleep(50);
  assert(host.state.members.some((m) => m.uid === host.uid), 'dono da Jam salva não é removido');
  guest.send({ t: 'kick', uid: duda.uid });
  await sleep(80);
  assert(duda.msgs.some((m) => m.t === 'kicked'), 'quem foi removido fica sabendo');
  assert(!host.state.members.some((m) => m.uid === duda.uid), 'some da lista');
  duda.send({ t: 'join', code, uid: duda.uid, name: duda.name });
  await sleep(80);
  assert(duda.msgs.some((m) => m.t === 'error' && m.code === 'kicked'), 'não volta na hora');
  duda.ws.close();
  console.log('remover da Jam ok');
  caio.ws.close();

  // desligar e religar: quem olha a lista fica sabendo na hora
  {
    const owner = host.state.saved.ownerUid === host.uid ? host : guest;
    const other = owner === host ? guest : host;
    owner.send({ t: 'room:off' });
    await sleep(100);
    assert(other.msgs.some((m) => m.t === 'kicked' && m.off), 'convidado sai quando desliga');
    other.send({ t: 'lobby', uid: other.uid, codes: [code] });
    await sleep(80);
    const before = other.msgs.filter((m) => m.t === 'lobby').pop();
    assert(before.rooms.some((r) => r.code === code && !r.active), 'lista mostra desligada');
    owner.send({ t: 'join', code, uid: owner.uid, name: owner.name });
    await sleep(100);
    const upd = other.msgs.filter((m) => m.t === 'lobby:update').pop();
    assert(upd && upd.room.code === code && upd.room.active, 'lista recebe "ligada" na hora');
    other.send({ t: 'join', code, uid: other.uid, name: other.name });
    await sleep(80);
    console.log('desligar e religar avisa quem está na lista ok');
  }

  // recomendação do Spotify no fim da fila
  {
    const { Room } = require('../src/room');
    const r = new Room('TESTE1', 'x');
    r.add(T('FIMDAFILA001', 10000, 'Última'), 'x');
    r.playback = { ...r.playback, playing: true, positionMs: 0, at: Date.now() - 4000 };
    assert(!r.autoplay(T('RECOMENDA001', 200000, 'Rec'), { pos: 100, at: Date.now() }, true), 'no meio da faixa não aceita');
    r.playback = { ...r.playback, playing: false, positionMs: 10000, at: Date.now() };
    assert(r.autoplay(T('RECOMENDA001', 200000, 'Rec'), { pos: 800, at: Date.now() }, true), 'no fim aceita');
    assert.strictEqual(r.playback.item.addedBy, 'Recomendação do Spotify');
    assert(r.playback.playing && Math.abs(r.positionAt() - 800) < 50, 'entra no ponto de quem já está tocando');
    assert(!r.autoplay(T('RECOMENDA002', 200000, 'Outra'), null, true), 'só a primeira vale');
    r.playback = { ...r.playback, playing: false, positionMs: 200000, at: Date.now() };
    r.settings.autoplay = false;
    assert(!r.autoplay(T('RECOMENDA003', 200000, 'Desligada'), null, true), 'desligado não aceita');
    console.log('recomendação no fim da fila ok');
    // prévia das próximas recomendações (fila vazia)
    const u = new Room('TESTE4', 'x');
    u.add(T('TOCANDOUP001', 200000, 'Tocando'), 'x');
    const cur = u.playback.item.uri;
    const recs = [T('PROXIMA00001', 1, 'P1'), T('PROXIMA00001', 1, 'P1 de novo'), T('TOCANDOUP001', 1, 'a atual'), { uri: 'javascript:alert(1)' }];
    for (let i = 2; i <= 7; i++) recs.push(T('PROXIMA0000' + i, 1, 'P' + i));
    assert(!u.setUpNext(recs, 'spotify:track:OUTRAMUSICA1'), 'prévia de outra música não vale');
    assert(u.setUpNext(recs, cur));
    assert.deepStrictEqual(u.snapshot().upNext.map((i) => i.name), ['P1', 'P2', 'P3', 'P4', 'P5'], 'até 5, sem repetidas, sem a atual, sem lixo');
    assert(!u.setUpNext(recs, cur), 'mesma lista não avisa a sala de novo');
    u.add(T('NAFILA000001', 1, 'Na fila'), 'x');
    assert.deepStrictEqual(u.snapshot().upNext, [], 'com música na fila a prévia some');
    u.queue = [];
    u.settings.autoplay = false;
    assert.deepStrictEqual(u.snapshot().upNext, [], 'recomendações desligadas: sem prévia');
    u.settings.autoplay = true;
    u.add(T('OUTRAUP00001', 1, 'Outra'), 'x');
    u.next();
    assert.strictEqual(u.playback.item.name, 'Outra');
    assert.deepStrictEqual(u.snapshot().upNext, [], 'música nova: a prévia antiga some');
    console.log('prévia das próximas recomendações ok');
    // Próxima com a fila vazia toca a primeira de "A seguir"; no fim natural, não
    const v = new Room('TESTE5', 'x');
    v.add(T('TOCANDOVV001', 200000, 'Tocando'), 'x');
    v.setUpNext([T('SEGUIR000001', 1, 'S1'), T('SEGUIR000002', 1, 'S2')], v.playback.item.uri);
    v.next('auto');
    assert.strictEqual(v.playback.item.name, 'Tocando', 'fim natural: quem emenda é o Spotify do PC');
    v.next();
    assert.strictEqual(v.playback.item.name, 'S1', 'Próxima com a fila vazia toca a primeira recomendação');
    assert(v.playback.playing && v.playback.item.auto);
    assert.deepStrictEqual(v.snapshot().upNext, [], 'a prévia antiga some com a música nova');
    v.next();
    assert.strictEqual(v.playback.item.name, 'S1', 'sem prévia nova, Próxima não faz nada');
    console.log('Próxima com a fila vazia toca a recomendação ok');
    // ordem da fila: quem adicionou primeiro toca primeiro, também no "Tocar a seguir"
    const o = new Room('TESTE6', 'x');
    o.add(T('ORDEMTOCA001', 200000, 'Tocando'), 'x');
    o.add(T('ORDEMFILA001', 1, 'F1'), 'x');
    o.add(T('ORDEMFILA002', 1, 'F2'), 'x');
    o.add(T('ORDEMNEXT001', 1, 'N1'), 'x', { playNext: true });
    o.add(T('ORDEMNEXT002', 1, 'N2'), 'x', { playNext: true });
    o.add(T('ORDEMFILA003', 1, 'F3'), 'x');
    assert.deepStrictEqual(o.queue.map((q) => q.name), ['N1', 'N2', 'F1', 'F2', 'F3'], '"a seguir" na ordem de quem pediu, antes do resto');
    o.next();
    o.add(T('ORDEMNEXT003', 1, 'N3'), 'x', { playNext: true });
    assert.deepStrictEqual(o.queue.map((q) => q.name), ['N2', 'N3', 'F1', 'F2', 'F3']);
    o.move(o.queue[3].id, 0);
    o.add(T('ORDEMNEXT004', 1, 'N4'), 'x', { playNext: true });
    assert.deepStrictEqual(o.queue.map((q) => q.name), ['F2', 'N2', 'N3', 'N4', 'F1', 'F3'], 'mudar de lugar à mão vale, e o próximo a seguir entra depois do último a seguir');
    console.log('ordem da fila ok');
    // sem repetidas
    const d = new Room('TESTE2', 'x');
    d.add(T('TOCANDO00001', 10000, 'Tocando'), 'x');
    assert(d.add(T('REPETIDA0001', 10000, 'Rep'), 'x'));
    assert(!d.add(T('REPETIDA0001', 10000, 'Rep'), 'x'), 'mesma música não entra duas vezes na fila');
    d.next(); d.next(); d.add(T('TOCANDO00001', 10000, 'Tocando'), 'x'); d.next(); d.add(T('OUTRA0000001', 10000, 'Outra'), 'x'); d.next();
    assert.deepStrictEqual(d.history.map((h) => h.name), ['Rep', 'Tocando'], 'histórico sem repetidas, a mais recente por último');
    const e = new Room('TESTE3', 'x');
    e.restore({ queue: [T('A00000000001', 1, 'a'), T('A00000000001', 1, 'a'), T('B00000000001', 1, 'b')], history: [T('C00000000001', 1, 'c'), T('D00000000001', 1, 'd'), T('C00000000001', 1, 'c')] });
    assert.deepStrictEqual(e.queue.map((q) => q.name), ['a', 'b']);
    assert.deepStrictEqual(e.history.map((q) => q.name), ['d', 'c']);
    console.log('fila e histórico sem repetidas ok');
    // tocar de novo pelo Histórico
    const h = new Room('TESTE4', 'x');
    h.add(T('HIST00000001', 10000, 'Um'), 'Ana', { uid: 'a' });
    h.add(T('HIST00000002', 10000, 'Dois'), 'Ana', { uid: 'a' });
    h.add(T('HIST00000001', 10000, 'Um'), 'Ana', { uid: 'a' }); // "Um" está tocando, então entra de novo na fila
    h.next(); // toca "Dois"; "Um" vai para o histórico
    const um = h.history.find((x) => x.name === 'Um');
    assert(h.playHistory(um.id, { uid: 'b', name: 'Beto' }), 'toca do histórico');
    assert.strictEqual(h.playback.item.name, 'Um');
    assert.strictEqual(h.playback.item.addedBy, 'Beto', 'vira adicionada por quem apertou');
    assert(h.playback.item.id !== um.id, 'id novo');
    assert(!h.queue.some((q) => q.uri === um.uri), 'sai da fila para não tocar duas vezes');
    assert.deepStrictEqual(h.history.map((x) => x.name), ['Dois'], 'a que tocava vai para o histórico, sem repetir');
    assert(!h.playHistory('nao-existe', null), 'id desconhecido não faz nada');
    console.log('tocar de novo pelo histórico ok');
    // escolher uma música no próprio Spotify: uma troca só, começando onde o PC de quem escolheu já está
    const k = new Room('TESTE5', 'x');
    k.add(T('PICK00000001', 60000, 'Antiga'), 'Ana', { uid: 'a' });
    k.add(T('PICK00000002', 60000, 'Escolhida'), 'Ana', { uid: 'a' }); // também está na fila
    let changes = 0;
    k.hooks.onChange = () => changes++;
    const t0 = Date.now();
    assert(k.pick(T('PICK00000002', 60000, 'Escolhida'), { uid: 'b', name: 'Beto' }, { pos: 400, at: t0 }), 'escolha vira a música da Jam');
    assert.strictEqual(k.playback.item.name, 'Escolhida');
    assert.strictEqual(k.playback.item.addedBy, 'Beto');
    assert(k.playback.playing);
    assert.strictEqual(k.playback.at, t0 - 400, 'começa onde o PC de quem escolheu já está, sem esperar');
    assert(!k.queue.some((q) => q.name === 'Escolhida'), 'sai da fila');
    assert.deepStrictEqual(k.history.map((x) => x.name), ['Antiga']);
    assert(changes <= 1, 'uma troca só (sem estado intermediário com a música antiga)');
    assert(!k.pick(T('PICK00000002', 60000, 'Escolhida'), null, null), 'a mesma que já toca não troca');
    assert(k.pick(T('PICK00000003', 60000, 'Sem dica'), null, { pos: 99999, at: t0 }));
    assert(k.playback.at > Date.now(), 'dica inválida: começa no futuro, como troca normal');
    console.log('escolher música no Spotify ok');
  }

  // identidade: o uid vem da chave secreta; quem só sabe o uid de alguém não se passa por ele
  {
    const owner = host.state.saved.ownerUid === host.uid ? host : guest;
    const eva = client('Eva');
    await eva.ready;
    eva.send({ t: 'join', code, uid: owner.uid, name: 'Eva' }); // tenta usar o uid do dono (visível na lista)
    await sleep(80);
    const you = eva.msgs.find((m) => m.t === 'joined').you;
    assert.strictEqual(you, eva.uid, 'o uid é o da chave da Eva');
    assert.notStrictEqual(you, owner.uid, 'mandar o uid de outra pessoa não adianta');
    eva.send({ t: 'room:off' });
    await sleep(50);
    assert.strictEqual(host.state.active, true, 'Eva não desliga a Jam do dono');
    assert(host.state.members.some((m) => m.uid === owner.uid && m.online), 'o dono não foi derrubado');
    eva.send({ t: 'lobby', uid: owner.uid, codes: [] });
    await sleep(50);
    assert.strictEqual(eva.msgs.filter((m) => m.t === 'lobby').pop().rooms.length, 0, 'lobby não mostra Jams de outro uid');
    const velho = client('Velho');
    await velho.ready;
    // extensão antiga, sem chave: só o uid
    velho.ws.send(JSON.stringify({ t: 'join', code, uid: owner.uid, name: 'Velho' }));
    await sleep(80);
    assert(velho.msgs.some((m) => m.t === 'error' && m.code === 'update'), 'sem chave: pede para atualizar');
    assert(!velho.msgs.some((m) => m.t === 'joined'), 'sem chave não entra');
    velho.ws.close();
    eva.ws.close();
    console.log('identidade pela chave: uid falso e cliente sem chave recusados');

    // migração: a Jam salva do uid antigo (antes da 1.7.0) passa para o uid novo na primeira entrada
    const old = new Room('ANTIGA', 'legacy-uuid-0000-1111', {});
    old.saved = { name: 'Antiga', ownerUid: 'legacy-uuid-0000-1111' };
    old.active = false;
    rooms.set(old.code, old);
    const fred = client('Fred');
    await fred.ready;
    fred.send({ t: 'lobby', codes: [], legacyUid: 'legacy-uuid-0000-1111' });
    await sleep(50);
    assert.strictEqual(old.saved.ownerUid, fred.uid, 'dono migrado para o uid da chave');
    assert.strictEqual(fred.msgs.filter((m) => m.t === 'lobby').pop().rooms[0].mine, true);
    const gil = client('Gil');
    await gil.ready;
    gil.send({ t: 'lobby', codes: [], legacyUid: 'legacy-uuid-0000-1111' }); // depois de migrada, o uid antigo não vale mais
    await sleep(50);
    assert.strictEqual(old.saved.ownerUid, fred.uid, 'migração só acontece uma vez');
    old.destroy();
    rooms.delete(old.code);
    fred.ws.close();
    gil.ws.close();
    console.log('migração da Jam salva do uid antigo ok');
  }

  // duração, metadados e recomendação: só quem pode controlar a reprodução
  {
    const ana = client('Ana2');
    const bia = client('Bia2');
    await Promise.all([ana.ready, bia.ready]);
    ana.send({ t: 'create', name: 'Ana2' });
    await sleep(80);
    const c2 = ana.state.code;
    bia.send({ t: 'join', code: c2, name: 'Bia2' });
    await sleep(80);
    ana.send({ t: 'settings', guestsControl: false });
    ana.send({ t: 'queue:add', item: { uri: 'spotify:track:SEMDURACAO01', name: 'spotify:track:SEMDURACAO01' } });
    await sleep(80);
    const uri = ana.state.playback.item.uri;
    assert.strictEqual(ana.state.playback.item.durationMs, 0);
    bia.send({ t: 'duration', uri, ms: 2000 });
    bia.send({ t: 'meta', uri, meta: { name: 'Nome falso', artists: 'X' } });
    await sleep(80);
    assert.strictEqual(ana.state.playback.item.durationMs, 0, 'convidado sem controle não muda a duração');
    assert.strictEqual(ana.state.playback.item.name, uri, 'convidado sem controle não muda o nome');
    ana.send({ t: 'duration', uri, ms: 180000 });
    await sleep(80);
    assert.strictEqual(ana.state.playback.item.durationMs, 180000, 'anfitrião completa a duração');
    ana.send({ t: 'duration', uri, ms: 3000 });
    await sleep(80);
    assert.strictEqual(ana.state.playback.item.durationMs, 180000, 'duração conhecida não muda');
    // fim da faixa, fila vazia: só quem controla emenda a recomendação
    const room2 = rooms.get(c2);
    room2.playback = { ...room2.playback, playing: false, positionMs: 180000, at: Date.now() };
    bia.send({ t: 'autoplay', item: T('RECDABIA0001', 200000, 'Rec da Bia'), playing: true, pos: 100, at: Date.now() });
    await sleep(80);
    assert.strictEqual(room2.playback.item.uri, uri, 'convidado sem controle não escolhe a recomendação');
    bia.send({ t: 'upnext', forUri: uri, items: [T('PREVIABIA001', 1, 'Prévia da Bia')] });
    await sleep(80);
    assert.deepStrictEqual(room2.snapshot().upNext, [], 'convidado sem controle não manda a prévia');
    ana.send({ t: 'upnext', forUri: uri, items: [T('PREVIAANA001', 1, 'Prévia da Ana')] });
    await sleep(80);
    assert.strictEqual(bia.state.upNext[0] && bia.state.upNext[0].name, 'Prévia da Ana', 'a sala vê a prévia do anfitrião');
    ana.send({ t: 'autoplay', item: T('RECDAANA0001', 200000, 'Rec da Ana'), playing: true, pos: 100, at: Date.now() });
    await sleep(80);
    assert.strictEqual(room2.playback.item.name, 'Rec da Ana', 'anfitrião emenda a recomendação');
    bia.ws.close();
    ana.ws.close();
    await sleep(50);
    console.log('duração, metadados e recomendação exigem controle ok');
  }

  // limite de criação de salas: total no servidor e por IP
  {
    createdByIp.clear();
    const saved = { ...limits };
    // tira as salas vazias dos testes anteriores (seriam despejadas e abririam espaço)
    for (const r of [...rooms.values()]) if (!r.saved && ![...r.members.values()].some((m) => m.ws)) rooms.delete(r.code);
    const filler = [];
    for (let i = 0; rooms.size < 5; i++) {
      const r = new Room('CHEIA' + i, 'x', {});
      r.members.set('x', { uid: 'x', ws: { readyState: 3 } }); // alguém "online": não pode ser despejada
      rooms.set(r.code, r);
      filler.push(r);
    }
    limits.maxRooms = rooms.size;
    const ze = client('Ze');
    await ze.ready;
    ze.send({ t: 'create', name: 'Ze' });
    await sleep(80);
    assert(ze.msgs.some((m) => m.t === 'error' && m.code === 'limit'), 'servidor cheio recusa sala nova');
    assert(!ze.msgs.some((m) => m.t === 'joined'));
    // uma sala comum vazia é despejada para abrir espaço
    filler[0].members.clear();
    ze.send({ t: 'create', name: 'Ze' });
    await sleep(80);
    assert(ze.msgs.some((m) => m.t === 'joined'), 'sala vazia despejada abre espaço');
    assert(!rooms.has(filler[0].code));
    for (const r of filler) rooms.delete(r.code);
    limits.maxRooms = saved.maxRooms;
    // por IP
    limits.perIpHour = 3;
    for (let i = 0; i < 3; i++) {
      ze.send({ t: 'create', name: 'Ze' });
      await sleep(60);
    }
    const errs = ze.msgs.filter((m) => m.t === 'error' && m.code === 'limit');
    assert.strictEqual(errs.length, 2, 'depois de 3 salas na hora, o mesmo IP é recusado');
    assert(/última hora/.test(errs[1].error));
    Object.assign(limits, saved);
    ze.ws.close();
    console.log('limite de criação de salas (total e por IP) ok');
  }

  // contas: criar, entrar em outro PC, nome único, foto, sair
  {
    authByIp.clear();
    const last = (c, t) => c.msgs.filter((m) => m.t === t).pop();
    const pc1 = client('Pc1');
    const pc2 = client('Pc2');
    const intruso = client('Intruso');
    await Promise.all([pc1.ready, pc2.ready, intruso.ready]);
    // entra numa Jam como convidado e salva; depois cria a conta: a Jam salva vai para a conta
    pc1.send({ t: 'create', name: 'jota' });
    await sleep(80);
    const jc = pc1.state.code;
    pc1.send({ t: 'room:save', name: 'Jam do Jota' });
    await sleep(50);
    assert.strictEqual(pc1.state.saved.ownerUid, pc1.uid);
    pc1.send({ t: 'account:register', username: 'jo', password: '12345678', key: pc1.key });
    await sleep(50);
    assert.strictEqual(last(pc1, 'error').code, 'invalid', 'usuário curto demais');
    pc1.send({ t: 'account:register', username: 'Jota', password: '123', key: pc1.key });
    await sleep(50);
    assert.strictEqual(last(pc1, 'error').code, 'invalid', 'senha curta demais');
    pc1.send({ t: 'account:register', username: 'Jota', password: 'senha-forte-1', key: pc1.key });
    await sleep(300);
    const acc = last(pc1, 'account');
    assert(acc && acc.user && acc.user.username === 'Jota' && acc.token, 'conta criada com token');
    const accUid = acc.user.uid;
    assert(/^a/.test(accUid) && accUid !== pc1.uid);
    assert.strictEqual(pc1.state.saved.ownerUid, accUid, 'a Jam salva do PC passou para a conta');
    const meM = pc1.state.members.find((m) => m.uid === accUid);
    assert(meM && meM.verified && meM.name === 'Jota', 'continua na Jam, agora com a conta');
    assert(!pc1.state.members.some((m) => m.uid === pc1.uid), 'o uid do PC sumiu da Jam');
    assert.strictEqual(pc1.state.hostUid, accUid, 'continua anfitrião');
    // nome já usado
    intruso.send({ t: 'account:register', username: 'jota', password: 'outra-senha-1' });
    await sleep(300);
    assert.strictEqual(last(intruso, 'error').code, 'taken', 'nome único (sem diferenciar maiúsculas)');
    // convidado sem conta com o nome da conta
    intruso.send({ t: 'join', code: jc, name: 'JOTA' });
    await sleep(80);
    const fake = pc1.state.members.find((m) => m.uid === intruso.uid);
    assert.strictEqual(fake.name, 'JOTA (convidado)', 'ninguém usa o nome de uma conta');
    assert(!fake.verified);
    // senha errada
    intruso.send({ t: 'account:login', username: 'Jota', password: 'chute-errado' });
    await sleep(300);
    assert.strictEqual(last(intruso, 'error').code, 'badlogin');
    intruso.send({ t: 'account:me', token: 'token-inventado-0000000000000' });
    await sleep(50);
    assert.strictEqual(last(intruso, 'account').user, null, 'token inventado não vale');
    // outro PC: mesma conta, mesmas Jams salvas
    pc2.send({ t: 'account:login', username: 'JOTA', password: 'senha-forte-1', key: pc2.key });
    await sleep(300);
    const acc2 = last(pc2, 'account');
    assert.strictEqual(acc2.user.uid, accUid, 'mesma conta no outro PC');
    pc2.send({ t: 'lobby', codes: [] });
    await sleep(50);
    const l2 = last(pc2, 'lobby');
    assert(l2.rooms.some((r) => r.code === jc && r.mine), 'a Jam salva aparece como minha no outro PC');
    // reconectar com o token guardado
    const pc3 = client('Pc3');
    await pc3.ready;
    pc3.send({ t: 'account:me', token: acc.token });
    pc3.send({ t: 'lobby', codes: [] });
    await sleep(80);
    assert.strictEqual(last(pc3, 'account').user.uid, accUid, 'token guardado volta para a conta');
    assert(last(pc3, 'lobby').rooms.some((r) => r.code === jc && r.mine));
    // foto de perfil
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(500)]);
    intruso.send({ t: 'account:avatar', data: jpg.toString('base64') });
    await sleep(50);
    assert.strictEqual(last(intruso, 'error').code, 'account', 'sem conta não tem foto');
    pc1.send({ t: 'account:avatar', data: Buffer.from('<svg onload=alert(1)>').toString('base64') });
    await sleep(80);
    assert.strictEqual(last(pc1, 'error').code, 'invalid', 'só JPG, PNG ou WebP');
    await sleep(3000); // intervalo mínimo entre trocas de foto
    pc1.send({ t: 'account:avatar', data: jpg.toString('base64') });
    await sleep(150);
    const av = last(pc1, 'account').user.av;
    assert(av, 'foto salva');
    assert.strictEqual(pc1.state.members.find((m) => m.uid === accUid).av, av, 'a Jam vê a foto nova');
    const got = await new Promise((resolve) => {
      require('http').get(`http://localhost:${process.env.PORT}/avatar/${accUid}?v=${av}`, (res) => {
        const chunks = [];
        res.on('data', (d) => chunks.push(d));
        res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
      });
    });
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.type, 'image/jpeg');
    assert(got.body.equals(jpg), 'GET /avatar devolve a foto');
    // sair: volta a ser o PC, a Jam salva fica com a conta
    pc1.send({ t: 'account:logout', key: pc1.key, name: 'jota' });
    await sleep(80);
    assert.strictEqual(last(pc1, 'account').user, null);
    assert(pc1.state.members.some((m) => m.uid === pc1.uid && !m.verified && m.name === 'jota (convidado)'), 'volta como convidado do PC');
    assert.strictEqual(pc1.state.saved.ownerUid, accUid, 'a Jam salva continua da conta');
    pc3.send({ t: 'account:me', token: acc.token });
    await sleep(50);
    assert.strictEqual(last(pc3, 'account').user, null, 'o token de quem saiu não vale mais');
    // muitas tentativas de senha: bloqueia o IP por um tempo
    for (let i = 0; i < 25; i++) intruso.send({ t: 'account:login', username: 'Jota', password: 'chute' + i });
    await sleep(1500);
    assert(intruso.msgs.some((m) => m.t === 'error' && m.code === 'limit'), 'tentativas demais por IP são recusadas');
    authByIp.clear();
    // esqueci a senha: o dono troca pelo src/nova-senha.js (accounts.resetPassword)
    assert.strictEqual((await accounts.resetPassword('ninguem', 'senha-nova-123')).code, 'notfound');
    assert.strictEqual((await accounts.resetPassword('jota', 'curta')).code, 'invalid', 'senha nova também precisa de 8 caracteres');
    const rp = await accounts.resetPassword('JOTA', 'senha-nova-123');
    assert.strictEqual(rp.user.uid, accUid, 'troca a senha da conta certa');
    pc3.send({ t: 'account:me', token: acc2.token });
    await sleep(50);
    assert.strictEqual(last(pc3, 'account').user, null, 'trocar a senha derruba as sessões abertas');
    pc3.send({ t: 'account:login', username: 'Jota', password: 'senha-forte-1', key: pc3.key });
    await sleep(300);
    assert.strictEqual(last(pc3, 'error').code, 'badlogin', 'a senha antiga não vale mais');
    pc3.send({ t: 'account:login', username: 'Jota', password: 'senha-nova-123', key: pc3.key });
    await sleep(300);
    assert.strictEqual(last(pc3, 'account').user.uid, accUid, 'entra com a senha nova');
    authByIp.clear();
    for (const c of [pc1, pc2, pc3, intruso]) c.ws.close();
    console.log('contas: criar, nome único, outro PC, token, foto, sair e limite de tentativas ok');
    console.log('contas: senha nova pelo dono do servidor ok');
  }

  // Jam Match: compatibilidade e músicas em comum, só com o que é em comum
  {
    authByIp.clear();
    const last = (c, t) => c.msgs.filter((m) => m.t === t).pop();
    const id = (n) => ('T' + String(n).padStart(21, '0')).slice(0, 22);
    const art = (n) => ('A' + String(n).padStart(21, '0')).slice(0, 22);
    const tr = (n, a, name) => [id(n), name || 'Faixa ' + n, art(a), 'Artista ' + a, '', 200000];
    const lia = client('Lia');
    const max = client('Max');
    const nao = client('Nao');
    await Promise.all([lia.ready, max.ready, nao.ready]);
    lia.send({ t: 'create', name: 'Lia' });
    await sleep(80);
    const mc = lia.state.code;
    max.send({ t: 'join', code: mc, name: 'Max' });
    nao.send({ t: 'join', code: mc, name: 'Nao' });
    await sleep(80);
    // Lia e Max: 3 músicas e 2 artistas em comum; Nao: nada em comum
    lia.send({ t: 'match:profile', tracks: [tr(1, 1, 'Comum 1'), tr(2, 1, 'Comum 2'), tr(3, 2, 'Comum 3'), tr(4, 3, 'Só da Lia'), tr(5, 1, 'Do artista 1')], artists: [[art(1), 'Artista 1'], [art(2), 'Artista 2']] });
    max.send({ t: 'match:profile', tracks: [tr(1, 1), tr(2, 1), tr(3, 2), tr(6, 4, 'Só do Max')], artists: [[art(1), 'Artista 1'], [art(2), 'Artista 2'], [art(4), 'Artista 4']] });
    nao.send({ t: 'match:profile', tracks: [tr(90, 90), tr(91, 91)], artists: [[art(90), 'Artista 90']] });
    await sleep(900);
    const m1 = last(lia, 'match');
    assert(m1, 'todo mundo recebe o resultado do Match');
    const lm = m1.pairs.find((p) => [p.a, p.b].includes(lia.uid) && [p.a, p.b].includes(max.uid));
    const ln = m1.pairs.find((p) => [p.a, p.b].includes(lia.uid) && [p.a, p.b].includes(nao.uid));
    assert(lm.pct > 60, 'Lia e Max são bem compatíveis: ' + lm.pct);
    assert.strictEqual(ln.pct, 0, 'Lia e Nao não têm nada em comum');
    assert.deepStrictEqual(lm.artists.slice().sort(), ['Artista 1', 'Artista 2']);
    assert.strictEqual(lm.tracks, 3);
    const names = m1.suggestions.map((x) => x.name);
    assert(['Comum 1', 'Comum 2', 'Comum 3'].every((n) => names.includes(n)), 'as curtidas em comum vêm primeiro');
    assert(names.includes('Do artista 1'), 'depois, músicas de artistas em comum');
    assert(!names.includes('Só da Lia') && !names.includes('Só do Max'), 'o que só um curte e não é de artista em comum fica de fora');
    assert(m1.suggestions[0].likedBy.length === 2 && m1.suggestions[0].uri.startsWith('spotify:track:'));
    assert(!JSON.stringify(m1).includes('Artista 90'), 'a biblioteca de ninguém vaza: só o que é em comum');
    // sair do Match tira a pessoa
    nao.send({ t: 'match:profile', off: true });
    await sleep(900);
    const m2 = last(lia, 'match');
    assert(!m2.participants.includes(nao.uid), 'quem desliga sai do Match');
    assert.strictEqual(m2.pairs.length, 1);
    // quem entra depois já recebe o último resultado
    const zoe = client('Zoe');
    await zoe.ready;
    zoe.send({ t: 'join', code: mc, name: 'Zoe' });
    await sleep(100);
    assert(last(zoe, 'match'), 'quem entra recebe o Match na hora');
    console.log(`Jam Match: Lia e Max ${lm.pct}%, Lia e Nao ${ln.pct}%, ${m1.suggestions.length} sugestões ok`);

    // Jam Sync Lab: só conta de desenvolvimento recebe
    lia.send({ t: 'account:register', username: 'lia_dev', password: 'senha-forte-lia', key: lia.key });
    max.send({ t: 'account:register', username: 'max_comum', password: 'senha-forte-max', key: max.key });
    await sleep(400);
    const liaUid = last(lia, 'account').user.uid;
    accounts.setDevForTest(liaUid, true);
    lia.send({ t: 'report', drift: 12, lab: { rtt: 40, jitter: 5, offset: -300, precision: 20, seekLat: 90, seeks: 3, remote: false, manual: 1400, outLat: 180, baseLat: 10 } });
    max.send({ t: 'report', drift: -30, lab: { rtt: 'x', jitter: 1e12 } });
    await sleep(4300);
    const lab = last(lia, 'lab');
    assert(lab, 'conta dev recebe o Lab');
    const ml = lab.members.find((m) => m.uid === liaUid);
    assert.strictEqual(ml.cur.rtt, 40);
    assert.strictEqual(ml.cur.manual, 1400, 'ajuste manual de atraso aparece no Lab');
    assert.strictEqual(ml.cur.outLat, 180, 'demora da saída de som aparece no Lab');
    assert(ml.hist.length >= 1 && ml.hist[ml.hist.length - 1].rtt === 40, 'histórico para os gráficos');
    const mx = lab.members.find((m) => m.name === 'max_comum');
    assert.strictEqual(mx.cur.rtt, null, 'número inválido vira null');
    assert.strictEqual(mx.cur.jitter, 60000, 'número absurdo é limitado');
    assert(lab.server && Number.isFinite(lab.server.loopLag));
    assert(!max.msgs.some((m) => m.t === 'lab'), 'conta comum não recebe o Lab');
    assert(!nao.msgs.some((m) => m.t === 'lab'), 'convidado sem conta não recebe o Lab');
    // teste de eco: quem liga os bipes liga para todos da Jam
    max.send({ t: 'beeps', on: true });
    await sleep(150);
    for (const c of [lia, max, nao]) assert(last(c, 'beeps') && last(c, 'beeps').on === true, 'bipes ligam em todos os PCs');
    assert.strictEqual(last(lia, 'beeps').by, 'max_comum');
    max.send({ t: 'beeps', on: false }); // menos de 1 s depois: ignorado
    await sleep(150);
    assert.strictEqual(last(lia, 'beeps').on, true, 'limite de 1 comando de bipes por segundo');
    for (const c of [lia, max, nao, zoe]) c.ws.close();
    console.log('Jam Sync Lab: só a conta de desenvolvimento recebe as métricas ok');
    console.log('bipes de teste para todos ok');
  }

  // Jam Match com gêneros e artistas parecidos (Deezer): sem nenhum artista igual não dá mais 0%
  {
    const last = (c, t) => c.msgs.filter((m) => m.t === t).pop();
    const id = (n) => ('T' + String(n).padStart(21, '0')).slice(0, 22);
    const art = (n) => ('A' + String(n).padStart(21, '0')).slice(0, 22);
    const tr = (n, a) => [id(n), 'Faixa ' + n, art(a), 'Artista ' + a, '', 200000];
    const ana = client('Ana3');
    const kai = client('Kai3');
    await Promise.all([ana.ready, kai.ready]);
    ana.send({ t: 'create', name: 'Ana3' });
    await sleep(80);
    kai.send({ t: 'join', code: ana.state.code, name: 'Kai3' });
    await sleep(80);
    ana.send({ t: 'match:profile', tracks: [tr(1, 1), tr(2, 1), tr(3, 2)], artists: [[art(1), 'Artista 1'], [art(2), 'Artista 2']] });
    kai.send({ t: 'match:profile', tracks: [tr(70, 9), tr(71, 9)], artists: [[art(9), 'Artista 9']] });
    await sleep(900);
    const before = last(ana, 'match').pairs[0];
    assert.strictEqual(before.artists.length, 0, 'nenhum artista igual');
    // a consulta ao Deezer (falso) termina e o servidor recalcula sozinho
    for (let i = 0; i < 30 && !(last(ana, 'match').pairs[0].genres || []).length; i++) await sleep(500);
    const after = last(ana, 'match').pairs[0];
    assert.deepStrictEqual(after.genres, ['Samba/Pagode'], 'gênero em comum: ' + JSON.stringify(after.genres));
    assert(after.near.includes('Artista 9') || after.near.includes('Artista 1'), 'artistas parecidos: ' + JSON.stringify(after.near));
    assert(after.pct > before.pct && after.pct > 0, `parecidos sobem a porcentagem (${before.pct}% -> ${after.pct}%)`);
    assert.deepStrictEqual(last(kai, 'match').roomGenres, ['Samba/Pagode'], 'gêneros da Jam: só os de 2+ pessoas');
    assert(!JSON.stringify(last(kai, 'match')).includes('Sertanejo'), 'gênero de uma pessoa só não vaza');
    ana.ws.close();
    kai.ws.close();
    console.log(`Jam Match com Deezer: ${before.pct}% -> ${after.pct}% (gênero e artistas parecidos) ok`);
  }

  // ---------- YouTube Music: salas separadas das do Spotify ----------
  {
    limits.perIpHour = 1000;
    const Y = (id, durationMs, name) => ({ uri: `ytmusic:track:${id}`, name, artists: 'Teste', durationMs });
    const err = (c) => c.msgs.filter((m) => m.t === 'error').pop();
    const yt = client('Yara');
    const yt2 = client('Yuri');
    const sp = client('Sol');
    await Promise.all([yt.ready, yt2.ready, sp.ready]);
    yt.send({ t: 'create', name: 'Yara', service: 'ytmusic' });
    await sleep(80);
    const code = yt.state.code;
    assert.strictEqual(yt.state.service, 'ytmusic');
    yt2.send({ t: 'join', code, name: 'Yuri', service: 'ytmusic' });
    // extensão antiga do Spotify (sem service) não entra, e recebe o código que a faz desistir
    sp.send({ t: 'join', code, name: 'Sol' });
    await sleep(80);
    assert.strictEqual(yt2.state.code, code);
    assert.strictEqual(sp.state, null, 'Spotify não entra em sala do YouTube Music');
    assert.strictEqual(err(sp).code, 'notfound');
    assert(/YouTube Music/.test(err(sp).error));
    // só músicas do serviço da sala; ids com - e _ valem
    yt.send({ t: 'queue:add', items: [Y('dQw4w9WgXcQ', 214000, 'A'), Y('a-b_c-d_e-f', 180000, 'B'), T('1111111111111111111111', 1000, 'X'), Y('curto', 1000, 'Y')] });
    await sleep(80);
    assert.strictEqual(yt.state.playback.item.name, 'A');
    assert.deepStrictEqual(yt.state.queue.map((q) => q.name), ['B']);
    // duração exata do player: vale uma vez e só se for perto da que veio da fila
    const uri = yt.state.playback.item.uri;
    yt.send({ t: 'duration', uri, ms: 90000 });
    yt.send({ t: 'duration', uri, ms: 213061 });
    yt.send({ t: 'duration', uri, ms: 212000 });
    await sleep(80);
    assert.strictEqual(yt.state.playback.item.durationMs, 213061);
    // anúncio: a sala sabe quem está num, e continua tocando
    yt.send({ t: 'ad', on: true });
    await sleep(80);
    assert.strictEqual(yt2.state.members.find((m) => m.uid === yt.uid).ad, true);
    assert.strictEqual(yt2.state.playback.playing, true, 'anúncio de uma pessoa não para a Jam');
    yt.send({ t: 'ad', on: false });
    await sleep(80);
    assert.strictEqual(yt2.state.members.find((m) => m.uid === yt.uid).ad, false);
    // e o contrário: sala do Spotify não aceita YouTube Music
    sp.send({ t: 'create', name: 'Sol' });
    await sleep(80);
    sp.send({ t: 'queue:add', item: Y('dQw4w9WgXcQ', 214000, 'A') });
    await sleep(80);
    assert.strictEqual(sp.state.service, 'spotify');
    assert.strictEqual(sp.state.playback.item, null);
    yt2.send({ t: 'join', code: sp.state.code, name: 'Yuri', service: 'ytmusic' });
    await sleep(80);
    assert(/Spotify/.test(err(yt2).error));
    // Jam salva: só aparece na extensão do serviço dela, sem ser dada como apagada na outra
    yt.send({ t: 'room:save', name: 'Jam YT' });
    await sleep(80);
    yt.msgs.length = 0;
    yt.send({ t: 'lobby', codes: [code], service: 'ytmusic' });
    yt.send({ t: 'lobby', codes: [code] });
    await sleep(80);
    const [a, b] = yt.msgs.filter((m) => m.t === 'lobby');
    assert.deepStrictEqual(a.rooms.map((r) => r.code), [code]);
    assert.deepStrictEqual([b.rooms, b.missing], [[], []]);
    // reiniciar o servidor mantém o serviço
    const back = new Room(code, 'u');
    back.restore(JSON.parse(JSON.stringify(rooms.get(code).persistable())));
    assert.strictEqual(back.service, 'ytmusic');
    assert(back.add(Y('dQw4w9WgXcZ', 1000, 'Z'), 'x'));
    // convite
    const page = (p) =>
      new Promise((ok, no) => {
        const get = require('http').get(`http://localhost:${process.env.PORT}${p}`, (res) => {
          let body = '';
          res.on('data', (d) => (body += d)).on('end', () => ok(body));
        });
        get.on('error', no);
      });
    const inv = await page('/j/' + code);
    assert(inv.includes(`https://music.youtube.com/#jam=${code}`) && !inv.includes('spotify:search') && !inv.includes('Spicetify'));
    assert((await page('/j/' + sp.state.code)).includes('spotify:search:jam-' + sp.state.code));
    assert((await page('/youtube-music')).includes('chrome://extensions'));
    for (const c of [yt, yt2, sp]) c.ws.close();
    console.log('YouTube Music: salas, fila, duração, Jams salvas e convite separados do Spotify ok');
  }

  console.log('\nOK: todos os testes passaram');
  host.ws.close();
  guest.ws.close();
  process.exit(0);
})().catch((e) => {
  console.error('FALHOU:', e);
  process.exit(1);
});
