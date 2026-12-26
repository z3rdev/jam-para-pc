// Página de convite: https://<servidor>/j/CODIGO
// O botão "Abrir no Spotify" usa spotify:search:jam-CODIGO; a extensão percebe essa busca e entra na sala.
// Sala do YouTube Music: o botão abre music.youtube.com/#jam=CODIGO e a extensão do navegador entra.
const fs = require('fs');
const path = require('path');

const esc = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const EXT_FILE = path.join(__dirname, '..', 'public', 'jam.js');

function extensionAvailable() {
  try {
    return fs.statSync(EXT_FILE).isFile();
  } catch {
    return false;
  }
}

const INSTALLER_FILE = path.join(__dirname, '..', 'public', 'Jam-para-PC.exe');

function installerAvailable() {
  try {
    return fs.statSync(INSTALLER_FILE).isFile();
  } catch {
    return false;
  }
}

// Extensão do YouTube Music (deploy/build-ytm.ps1).
const YTM_FILE = path.join(__dirname, '..', 'public', 'jam-youtube-music.zip');

function ytmAvailable() {
  try {
    return fs.statSync(YTM_FILE).isFile();
  } catch {
    return false;
  }
}

// Versões publicadas: a da extensão sai do próprio jam.js (const JAM_VERSION); a do instalador,
// do public/versions.json que o deploy.ps1 escreve.
const VERSIONS_FILE = path.join(__dirname, '..', 'public', 'versions.json');
let cache = { key: '', value: null };
function versions() {
  let key = '';
  try {
    key = [EXT_FILE, VERSIONS_FILE].map((f) => (fs.existsSync(f) ? fs.statSync(f).mtimeMs : 0)).join('|');
  } catch {}
  if (cache.value && cache.key === key) return cache.value;
  let extension = null;
  let installer = null;
  try {
    const m = fs.readFileSync(EXT_FILE, 'utf8').match(/JAM_VERSION\s*=\s*'([\d.]+)'/);
    if (m) extension = m[1];
  } catch {}
  try {
    installer = JSON.parse(fs.readFileSync(VERSIONS_FILE, 'utf8')).installer || null;
  } catch {}
  cache = { key, value: { extension, installer } };
  return cache.value;
}

// Ícones e imagem de compartilhamento (server/assets).
const ASSETS_DIR = path.join(__dirname, '..', 'assets');
const ASSETS = {
  '/favicon.ico': ['favicon.ico', 'image/x-icon'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  '/og.png': ['og.png', 'image/png'],
};
const MANIFEST = JSON.stringify({
  name: 'Jam para PC',
  short_name: 'Jam',
  description: 'Ouça junto no Spotify do PC, todo mundo no mesmo segundo da música.',
  start_url: '/',
  display: 'standalone',
  background_color: '#121212',
  theme_color: '#121212',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
  ],
});

// <head> comum: título, ícones, cartão de compartilhamento (WhatsApp/Discord mostram og:image).
function headTags(title, base, desc = 'Ouça junto no Spotify do PC, todo mundo no mesmo segundo da música.') {
  return `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<meta name="theme-color" content="#121212">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Jam para PC">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(base)}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">`;
}

const STYLE = `<style>
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  html{-webkit-text-size-adjust:100%}
  body{margin:0;min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:#121212;color:#fff;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px 16px;overflow-x:hidden}
  main{width:100%;max-width:440px;min-width:0}
  @media (max-width:420px){.card{padding:22px 18px}h1{font-size:23px}}
  .card{background:#1db954;color:#000;border-radius:16px;padding:28px}
  .eyebrow{margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;opacity:.75}
  h1{margin:0 0 16px;font-size:26px;line-height:1.2}
  .now{display:flex;gap:12px;align-items:center;background:rgba(0,0,0,.15);border-radius:10px;padding:10px;margin-bottom:12px}
  .now img{width:52px;height:52px;border-radius:6px;object-fit:cover}
  .t{font-weight:700}
  .m{opacity:.75;font-size:14px;margin:0}
  .btn{display:block;text-align:center;background:#000;color:#fff;text-decoration:none;font-weight:700;border-radius:999px;padding:14px;margin:16px 0 12px}
  .code{display:flex;justify-content:space-between;align-items:center;gap:8px}
  #copy{font:700 20px/1 ui-monospace,Consolas,monospace;letter-spacing:.15em;background:rgba(0,0,0,.15);border:0;border-radius:8px;padding:8px 12px;cursor:pointer;color:#000}
  section{padding:24px 4px 0;color:#b3b3b3;font-size:14px}
  section h2{color:#fff;font-size:16px;margin:0 0 8px}
  section ol{padding-left:20px;margin:0}
  section li{margin-bottom:6px}
  code{background:#2a2a2a;color:#fff;border-radius:4px;padding:1px 5px;font-size:13px;overflow-wrap:anywhere}
  h1,.t,.m{overflow-wrap:anywhere}
  section a{color:#1db954}
  .ytm .card{background:#f1f1f1}
  .ytm section a{color:#fff}
  .ytm .dl{background:#fff}
  .mob{display:none}
  body.is-mobile .mob{display:block}
  body.is-mobile .desk{display:none}
  .dl{display:block;text-align:center;background:#1db954;color:#000 !important;text-decoration:none;font-weight:700;border-radius:999px;padding:12px;margin:4px 0 14px}
  details{margin-top:12px}
  summary{cursor:pointer;color:#fff}
  .note{background:rgba(0,0,0,.15);border-radius:10px;padding:12px;margin:16px 0 0;font-size:14px}
  button.btn{width:100%;border:0;font:inherit;font-weight:700;cursor:pointer}
</style>`;

// Passos para instalar a extensão do YouTube Music (convite e página /youtube-music).
function ytmSteps() {
  return `${
    ytmAvailable()
      ? '<a class="dl" href="/jam-youtube-music.zip" download>Baixar a extensão para o navegador</a>'
      : '<p>Peça a extensão <b>Jam para YouTube Music</b> para quem te convidou.</p>'
  }
    <ol>
      <li>Extraia o arquivo .zip numa pasta que você não vai apagar.</li>
      <li>No Chrome, Edge ou Brave, abra <code>chrome://extensions</code> e ligue o <b>Modo do desenvolvedor</b>.</li>
      <li>Clique em <b>Carregar sem compactação</b> e escolha a pasta extraída.</li>
    </ol>`;
}

function renderYtm(base = '') {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
${headTags('Jam para YouTube Music', base, 'Ouça junto no YouTube Music, todo mundo no mesmo segundo da música.')}
${STYLE}
</head>
<body class="ytm">
<main>
  <div class="card">
    <p class="eyebrow">YouTube Music no computador</p>
    <h1>Ouça junto no YouTube Music</h1>
    <p class="m">Uma extensão para o navegador. As Jams do YouTube Music são separadas das do Spotify.</p>
  </div>
  <section>
    <h2>Instalar</h2>
    ${ytmSteps()}
    <p>Já tinha instalado? Extraia por cima da pasta antiga e clique em <b>Recarregar</b> no cartão da extensão.</p>
    <p>Depois, abra o <a href="https://music.youtube.com/#jam">YouTube Music</a> e clique em <b>Jam</b>, no topo da página.</p>
  </section>
</main>
</body>
</html>`;
}

function renderInvite(code, room, base = '') {
  const host = room && room.members.get(room.hostUid);
  const hostName = host ? host.name : '';
  const now = room && room.playback.item;
  const online = room ? [...room.members.values()].filter((m) => m.ws).length : 0;
  const ytm = !!room && room.service === 'ytmusic';
  const appName = ytm ? 'YouTube Music' : 'Spotify';
  const openUrl = ytm ? `https://music.youtube.com/#jam=${code}` : `spotify:search:jam-${code}`;
  const jamName = room && room.saved ? room.saved.name : '';
  const off = room && !room.active;
  const title = !room
    ? 'Jam não encontrada'
    : jamName
    ? `Convite para a Jam "${jamName}"`
    : `${hostName || 'Alguém'} te chamou para uma Jam`;

  const body = off
    ? `
      <p class="eyebrow">Jam salva</p>
      <h1>${esc(jamName)} está desligada agora</h1>
      <p class="m">O código <b>${esc(code)}</b> é sempre o mesmo. Quando o dono ligar a Jam, volte neste link e clique em entrar.</p>
      <div class="code">
        <span class="m">código da Jam</span>
        <button id="copy" data-code="${esc(code)}">${esc(code)}</button>
      </div>`
    : room
    ? `
      <p class="eyebrow">${jamName ? `Jam salva · ${esc(jamName)}` : 'Convite para Jam'}</p>
      <h1>${esc(hostName || 'Alguém')} te chamou para ouvir junto</h1>
      ${
        now
          ? `<div class="now">${now.image ? `<img src="${esc(now.image)}" alt="">` : ''}<div><div class="t">${esc(now.name)}</div><div class="m">${esc(
              now.artists
            )}</div></div></div>`
          : ''
      }
      <p class="m">${online} pessoa${online === 1 ? '' : 's'} na Jam agora</p>
      <a class="btn desk" href="${esc(openUrl)}"${ytm ? ' target="_blank" rel="noopener"' : ''}>Abrir no ${appName} e entrar</a>
      <div class="mob">
        <p class="note">${
          ytm ? 'Esta Jam funciona só no <b>YouTube Music do navegador, no computador</b>.' : 'A Jam para PC funciona só no <b>Spotify do computador</b>.'
        } O app do celular não aceita a extensão. Abra este link no PC.</p>
        <button class="btn" id="copylink" type="button">Copiar link para abrir no PC</button>
      </div>
      <div class="code">
        <span class="m">ou digite o código no painel Jam</span>
        <button id="copy" data-code="${esc(code)}">${esc(code)}</button>
      </div>`
    : `
      <p class="eyebrow">Convite para Jam</p>
      <h1>Essa Jam não existe mais</h1>
      <p class="m">O código <b>${esc(code)}</b> não corresponde a nenhuma Jam ativa. Peça um convite novo para quem criou.</p>`;

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
${headTags(title, base, ytm ? 'Ouça junto no YouTube Music, todo mundo no mesmo segundo da música.' : undefined)}
${STYLE}
</head>
<body${ytm ? ' class="ytm"' : ''}>
<main>
  <div class="card">${body}</div>
  <section class="desk">
    <h2>Primeira vez?</h2>
    ${
      ytm
        ? `${ytmSteps()}
    <p>Pronto? Volte aqui e clique em <b>Abrir no YouTube Music e entrar</b>.</p>`
        : `${
      installerAvailable()
        ? `<a class="dl" href="/download">Baixar o instalador da Jam (Windows)${versions().installer ? ` · v${esc(versions().installer)}` : ''}</a>
    <ol>
      <li>Abra o <b>Jam-para-PC.exe</b> e clique em <b>Instalar Jam</b>. Se o Windows avisar que o app é desconhecido, clique em <i>Mais informações → Executar assim mesmo</i>.</li>
      <li>Ele instala tudo: se você não tiver o Spotify (ou tiver o da Microsoft Store), ele baixa e instala o mais novo direto da Spotify. Quando o Spotify abrir, entre na sua conta (precisa de Premium).</li>
      <li>Volte aqui e clique em <b>Abrir no Spotify e entrar</b>.</li>
    </ol>
    <details><summary>Prefiro instalar na mão</summary>`
        : '<details open><summary>Instalação manual</summary>'
    }
    <ol>
      <li>Instale o Spicetify: no PowerShell, rode <code>iwr -useb https://raw.githubusercontent.com/spicetify/cli/main/install.ps1 | iex</code></li>
      <li>${
        extensionAvailable() ? '<a href="/jam.js" download>Baixe a extensão jam.js</a>' : 'Pegue o arquivo <code>jam.js</code> com quem te convidou'
      } e coloque em <code>%appdata%\\spicetify\\Extensions\\</code></li>
      <li>Rode <code>spicetify config extensions jam.js</code> e depois <code>spicetify apply</code></li>
    </ol>
    </details>`
    }
  </section>
</main>
<script>
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) document.body.classList.add('is-mobile');
  const cl = document.getElementById('copylink');
  if (cl) cl.onclick = async () => {
    try { await navigator.clipboard.writeText(location.href); cl.textContent = 'Link copiado'; }
    catch { if (navigator.share) navigator.share({ url: location.href }).catch(() => {}); }
  };
  const b = document.getElementById('copy');
  if (b) b.onclick = async () => {
    try { await navigator.clipboard.writeText(b.dataset.code); b.textContent = 'Copiado'; setTimeout(() => (b.textContent = b.dataset.code), 1500); } catch {}
  };
</script>
</body>
</html>`;
}

// Página inicial: o que é, baixar o instalador e entrar com um código.
function renderHome(base = '') {
  const v = versions();
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
${headTags('Jam para PC: ouça junto no Spotify do computador', base)}
${STYLE}
<style>
  .brand{display:flex;align-items:center;gap:12px;margin-bottom:16px}
  .brand img{width:48px;height:48px}
  .brand b{font-size:20px}
  form.join{display:flex;gap:8px;margin-top:4px}
  form.join input{flex:1;min-width:0;width:100%;font:700 18px/1 ui-monospace,Consolas,monospace;letter-spacing:.15em;text-transform:uppercase;background:rgba(0,0,0,.15);border:0;border-radius:999px;padding:12px 16px;color:#000}
  form.join input::placeholder{color:rgba(0,0,0,.5);letter-spacing:.05em;font-family:system-ui,sans-serif;font-weight:600;text-transform:none;font-size:15px}
  form.join button{border:0;border-radius:999px;background:#000;color:#fff;font:inherit;font-weight:700;padding:0 18px;cursor:pointer}
  .feat{list-style:none;padding:0;margin:0}
  .feat li{margin-bottom:8px}
  .feat b{color:#fff}
</style>
</head>
<body>
<main>
  <div class="brand"><img src="/icon.svg" alt=""><b>Jam para PC</b></div>
  <div class="card">
    <p class="eyebrow">Spotify do computador</p>
    <h1>Ouça junto com os amigos, no mesmo segundo da música</h1>
    ${
      installerAvailable()
        ? `<a class="btn desk" href="/download">Baixar para Windows${v.installer ? ` · v${esc(v.installer)}` : ''}</a>`
        : ''
    }
    <p class="m" style="margin-bottom:6px">Já tem um código de Jam?</p>
    <form class="join" onsubmit="event.preventDefault();var c=this.c.value.replace(/[^a-z0-9]/gi,'').toUpperCase();if(c)location.href='/j/'+c">
      <input name="c" maxlength="12" placeholder="Digite o código" autocomplete="off" aria-label="Código da Jam">
      <button>Entrar</button>
    </form>
  </div>
  <section>
    <h2>Como funciona</h2>
    <ul class="feat">
      <li><b>Fila compartilhada:</b> todo mundo adiciona música, até pelo "Adicionar à fila" do Spotify.</li>
      <li><b>Sincronia fina:</b> play, pause e troca de faixa chegam juntos em todos os PCs.</li>
      <li><b>Chat e Jams salvas:</b> converse na Jam e guarde a sua com o mesmo código para sempre.</li>${
        ytmAvailable() ? '\n      <li><b>Usa YouTube Music?</b> Tem uma <a href="/youtube-music">extensão para o navegador</a>.</li>' : ''
      }
    </ul>
    <p class="mob note" style="color:#fff">Funciona só no Spotify do computador. Abra este site no PC para instalar.</p>
    ${installerAvailable() ? '<p class="desk">O instalador coloca tudo: Spotify (se faltar), Spicetify e a extensão. Precisa de Spotify Premium.</p>' : ''}
  </section>
</main>
<script>if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) document.body.classList.add('is-mobile');</script>
</body>
</html>`;
}

module.exports = { renderHome, renderYtm, YTM_FILE, ytmAvailable, versions, renderInvite, ASSETS, ASSETS_DIR, MANIFEST, EXT_FILE, extensionAvailable, INSTALLER_FILE, installerAvailable };
