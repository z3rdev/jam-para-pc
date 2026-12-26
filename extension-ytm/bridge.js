// Mundo isolado da extensão. O adapter.js e o jam.js rodam no mundo da página (precisam do player) e não têm
// acesso às APIs do Chrome; aqui fica o pouco que depende delas.

// Relógio que não dorme em segundo plano: a página não pode criar Web Workers, então o worker mora num
// iframe invisível da extensão (timer.html). O adapter.js fala com ele por um MessageChannel.
const frame = document.createElement('iframe');
frame.id = 'jam-pc-timer';
frame.src = chrome.runtime.getURL('timer.html');
frame.style.cssText = 'display:none!important';
frame.setAttribute('aria-hidden', 'true');
frame.addEventListener('load', () => (frame.dataset.ready = '1'));
document.documentElement.appendChild(frame);

// Clique no ícone da extensão.
chrome.runtime.onMessage.addListener((m) => {
  if (m && (m.jam === 'open' || m.jam === 'toggle')) window.postMessage({ jamPc: m.jam }, location.origin);
});
