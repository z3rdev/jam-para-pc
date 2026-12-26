// Entrega ao worker a porta que veio do adapter.js; daí em diante os dois conversam direto.
addEventListener('message', (e) => {
  if (e.data !== 'jam-timer' || !e.ports[0]) return;
  new Worker('timer-worker.js').postMessage(null, [e.ports[0]]);
});
