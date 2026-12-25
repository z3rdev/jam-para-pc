// Mesmo protocolo do BgTimer do jam.js: ['s', id, ms] uma vez, ['i', id, ms] repetindo, ['c', id] cancela.
const timers = new Map();
onmessage = (e) => {
  const port = e.ports[0];
  port.onmessage = ({ data: [kind, id, ms] }) => {
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (kind === 's') {
      timers.set(id, setTimeout(() => {
        timers.delete(id);
        port.postMessage(id);
      }, ms));
    } else if (kind === 'i') timers.set(id, setInterval(() => port.postMessage(id), ms));
  };
  port.postMessage('pronto');
};
