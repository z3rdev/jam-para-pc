// Teste de ponta a ponta com clientes simulados (sem Spotify).
// Sobe o servidor em memória, cria uma sala, entra com outro cliente com relógio "errado",
// e verifica relógio sincronizado, fila, permissões e troca automática de faixa.
process.env.DB_CLIENT = '';
process.env.PORT = process.env.PORT || '18787';
process.env.TRACK_START_LEAD_MS = '300';

const assert = require('assert');
const WebSocket = require('ws');
const { server } = require('../src/index');

const URL = `ws://localhost:${process.env.PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name, skewMs = 0) {
  const ws = new WebSocket(URL);
  const c = { ws, name, uid: name + '-uid', state: null, msgs: [], offset: 0, samples: [] };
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
  c.send = (m) => ws.send(JSON.stringify(m));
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
  }

  console.log('\nOK: todos os testes passaram');
  host.ws.close();
  guest.ws.close();
  process.exit(0);
})().catch((e) => {
  console.error('FALHOU:', e);
  process.exit(1);
});
