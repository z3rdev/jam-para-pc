// Página "Jam" dentro do Spotify (custom app do Spicetify, rota /jam-pc; /jam já é da Jam nativa do Spotify).
// Toda a lógica fica na extensão jam.js; esta página só dá um lugar para o painel dela.
function render() {
  return Spicetify.React.createElement(JamPage);
}

function JamPage() {
  const ref = Spicetify.React.useRef(null);
  Spicetify.React.useEffect(() => {
    const el = ref.current;
    let tries = 0;
    let timer;
    const attach = () => {
      if (window.JamUI) window.JamUI.mount(el);
      else if (tries++ < 40) timer = setTimeout(attach, 250);
      else el.textContent = 'A extensão Jam não carregou. Rode o instalador da Jam e clique em Reparar.';
    };
    attach();
    return () => {
      clearTimeout(timer);
      if (window.JamUI) window.JamUI.unmount(el);
    };
  }, []);
  return Spicetify.React.createElement('div', { ref, className: 'jam-page-host' });
}
