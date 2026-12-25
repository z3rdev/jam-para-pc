// Clique no ícone da extensão: vai para a aba do YouTube Music (ou abre uma) e mostra o painel da Jam.
const SITE = 'https://music.youtube.com/';

chrome.action.onClicked.addListener(async (tab) => {
  const here = tab && tab.url && tab.url.startsWith(SITE) ? tab : null;
  const target = here || (await chrome.tabs.query({ url: SITE + '*' }))[0];
  if (!target) return chrome.tabs.create({ url: SITE + '#jam' });
  if (!here) {
    await chrome.tabs.update(target.id, { active: true });
    await chrome.windows.update(target.windowId, { focused: true });
  }
  // Aba aberta antes de instalar a extensão: ainda não tem a Jam, então recarrega.
  chrome.tabs.sendMessage(target.id, { jam: here ? 'toggle' : 'open' }).catch(() => chrome.tabs.reload(target.id));
});
