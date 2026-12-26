# MEMÓRIA DO PROJETO — Jam para PC

Contexto para agentes (Claude, Codex, etc.) que forem trabalhar aqui. O [README.md](README.md) explica como usar e instalar. Este arquivo explica **como o código pensa**, as decisões já tomadas e as armadilhas que já custaram tempo.

> Mantenha este arquivo atualizado: ao terminar uma mudança que altera uma regra daqui, edite a seção correspondente e o "Estado atual".

---

## 1. O que é

"Jam" do Spotify para quem usa o **Spotify Desktop no PC**: várias pessoas ouvem a mesma música no mesmo segundo, com fila compartilhada, chat, papéis (anfitrião / co-anfitrião) e Jams salvas.

Desde a 1.25.0 existe também a versão para **YouTube Music** no navegador (`extension-ytm/`, ver §4 "YouTube Music"), com o mesmo `jam.js` e o mesmo servidor, mas **salas separadas**.

O projeto tem estas partes:

| Parte | Pasta | O que faz |
|---|---|---|
| Extensão | `extension/jam.js` | Extensão Spicetify: painel, relógio, correção de sincronia, fila. Toda a lógica do cliente fica aqui (um arquivo só, ~2000 linhas). |
| Custom app | `extension/jam-pc/` | Página `/jam-pc` dentro do Spotify. Só monta o painel via `window.JamUI.mount(el)`. A rota `/jam` já é da Jam nativa do Spotify. |
| YouTube Music | `extension-ytm/` | Extensão do Chrome/Edge (Manifest V3). `adapter.js` imita o `window.Spicetify` e descreve as diferenças em `window.JamHost`; o `jam.js` é o mesmo do Spotify, copiado na montagem por `deploy/build-ytm.ps1`. |
| Servidor | `server/` | Node + `ws`. Mantém as salas em memória e guarda snapshots no banco (knex: Postgres ou MySQL). Também serve a página de convite, o site e os downloads. |
| Instalador | `installer/` | Tauri 2 (Rust) + `ui/index.html`. Instala o Spicetify, a extensão e o custom app, repara e entra por convite. Embute `jam.js` com `include_str!`. Desde a 1.3.0 avisa quando o relógio do PC está mais de 2 min errado (ver §8). Desde a 1.4.0 o servidor não é fixo no código (ver §6). |
| Deploy | `deploy/` | `deploy.ps1` publica o servidor por Docker na VPS. `sign.ps1` assina o EXE (Certum). |

- **Produção:** o domínio do dono (em `$env:JAM_SERVER` no `deploy/deploy.local.ps1`, fora do git; **nunca** escreva o domínio em arquivo versionado), atrás do Nginx Proxy Manager, que aponta para o container `jam-server:8787` com Websockets ligado.
- **Repositório:** público em https://github.com/z3rdev/jam-para-pc, branch `main`, licença MIT.

Idioma: o dono do projeto fala **português (BR)**. Textos da interface, mensagens de commit e comentários do código são em português.

---

## 2. Regras de trabalho com o dono do projeto

- **Push só com "sim" explícito, a cada vez.** Faça o commit local, mostre o resumo e pergunte antes de `git push`. Um "sim" anterior não vale para o próximo push.
- **Deploy em produção:** rode `.\deploy\deploy.ps1` pelo PowerShell (ver §6). O dono já pede isso normalmente junto com a correção.
- **Nunca digite senhas.**
  - O acesso à VPS usa uma chave SSH com um atalho definido em `deploy/deploy.local.ps1`. Esse arquivo fica **fora do git**; nunca copie o nome do atalho para arquivos versionados.
  - A senha do banco fica só em `server/.env`, também fora do git.
- **Os proxy hosts do Nginx Proxy Manager o dono cria sozinho.** Diga a ele o que configurar.
- **Assinatura do EXE:** decisão atual é **deixar sem assinatura** (certificado pago descartado por enquanto). `sign.ps1` fica pronto para o futuro. O deploy só avisa que o EXE está sem assinatura e recusa um EXE assinado com o certificado de TESTE.
- **Auto-update da extensão** (um loader que baixa o `jam.js` novo sozinho): o dono recusou ("agora não"). Hoje o botão "Baixar" do aviso de versão nova só abre `/download`, que baixa o instalador.
- **Teste de verdade no Spotify** antes de dar uma correção de sincronia como feita (ver §7). O dono testa com o iPhone e com o PC de um amigo.

---

## 3. Protocolo WebSocket (JSON, campo `t`)

O tratamento das mensagens que chegam ao servidor fica em `server/src/index.js` (switch em `msg.t`). O que chega ao cliente é tratado em `extension/jam.js`, função `onMessage`.

**Cliente → servidor:**
- **Sala:** `create`, `join`, `leave`, `resync`.
  - `join` leva `{code, key, legacyUid?, name, device, synced, ver}`.
  - `create` leva `key` e `ver` também (o `send()` acrescenta `key`, `legacyUid` e `ver` sozinho, e apaga `uid`).
  - `lobby` também leva `key` (sem chave, só lista pelos códigos e nada aparece como "minha").
- **Aparelho:** `away {device, synced}`, que diz se a pessoa está tocando em outro aparelho pelo Spotify Connect.
- **Estado de reprodução:** `report`, `duration`, `meta`.
- **Fila:** `queue:add`, `queue:remove`, `queue:move`.
- **Comandos:** `cmd {op: play|pause|seek|next|prev, pos, at}`, `cmd {op: playNow, id}` (item da fila), `cmd {op: pick, item, pos?, at?}` (desde a 1.16.0: a pessoa escolheu uma música no próprio Spotify; `room.pick()` troca numa mudança só e, com a dica, começa em `at - pos`, onde o PC dela já está, sem cortar o som dela. Antes eram `queue:add`+`next`, e o estado do meio, ainda com a música anterior, fazia o PC de quem escolheu recarregar a anterior: silêncio e atraso. Na extensão, `S.localPick` impede recarregar a anterior por até 4 s) e `cmd {op: playHistory, id}` (desde a 1.13.0: toca de novo uma música do Histórico, `room.playHistory()`; ganha id novo, "adicionada por" vira quem apertou e sai da fila se também estava lá). Todos exigem controle, menos pause. No Histórico o botão é o play verde redondo em cima da capa (`row(item, acts, play)`, classe `.hplay`), só para quem pode controlar.
- **Gestão da sala:**
  - `settings`;
  - `role` e `transfer`;
  - `kick` (banimento de 10 min);
  - `room:save`, `room:unsave` e `room:off` (Jams salvas).
- **Serviço (desde a 1.25.0):** `create`, `join` e `lobby` levam `service` (`spotify` ou `ytmusic`; sem ele, vale `spotify`, por causa das extensões antigas). A sala guarda o serviço (também no banco) e só aceita uris dele (`SERVICES` em `room.js`). Entrar em sala de outro serviço devolve `error {code:'notfound', service}`: é `notfound` porque as extensões antigas só desistem com esse código.
- **Anúncio:** `ad {on}` marca a pessoa como ouvindo um anúncio (`members[].ad`). A sala não para; só deixa de escolher essa pessoa como líder da recomendação.
- **Outros:**
  - `autoplay {item, playing, pos, at}`: a recomendação do Spotify vira a faixa da sala quando a fila acaba;
  - `chat`.

**Servidor → cliente:**
- **Conexão e sala:** `hello` (traz a versão publicada da extensão), `joined {code, you}`, `state`, `members`, `left`, `kicked {reason, off?}`, `error {code}`, `ack`, `pong`.
  - Códigos de `error`: `notfound`, `off`, `kicked`, `update` (cliente sem chave, extensão antiga) e `limit` (limite de criação de salas).

**Identidade (desde a 1.7.0)** — `server/src/auth.js`:
- Cada PC guarda uma chave secreta aleatória (`jam-pc:key` no LocalStorage). O uid público é `'u' + sha256('jam-uid:' + chave)` em base64url, 24 caracteres. O servidor **nunca** aceita um uid mandado pelo cliente; sem chave válida, `create`/`join` recebem `error {code:'update'}`.
- O cliente calcula o mesmo uid com `crypto.subtle` (`computeUid()`, antes de conectar) e guarda em `jam-pc:me`; o `joined.you` confirma.
- Migração: o uid antigo (`jam-pc:uid`, escolhido pelo PC antes da 1.7.0) vai como `legacyUid`. Na primeira vez, `migrateLegacyOwner()` passa as Jams salvas daquele uid antigo para o uid novo. É "quem chegar primeiro": como o uid antigo aparecia na lista de pessoas, alguém que o tenha visto poderia reivindicar antes do dono. Por isso o deploy do servidor e a atualização do dono devem andar juntos.
- Extensões 1.6.0 ou anteriores **não entram mais** depois deste servidor: precisam atualizar pelo instalador (que baixa o `jam.js` do servidor).

**Contas (desde a 1.8.0, opcionais)** — `server/src/accounts.js`, `storage.js`:
- Usuário e senha, sem e-mail (não há recuperação de senha; quem esquecer precisa da ajuda do dono: na VPS, `docker exec -it jam-server node src/nova-senha.js USUARIO` pede a senha nova duas vezes sem mostrar, grava o hash e derruba as sessões da conta (`accounts.resetPassword`); depois `docker restart jam-server` para o servidor recarregar as contas. Quem digita a senha é sempre o dono, nunca o agente). Usuário: 3 a 20 caracteres `[A-Za-z0-9_.]`, único sem diferenciar maiúsculas; ele **é** o nome mostrado na Jam (fixo, com selo ✓ `verified`).
- Senha com scrypt (N=16384, sal por conta). Login com usuário inexistente gasta o mesmo tempo (hash falso). Limite de 20 tentativas de entrar/criar conta por IP a cada 15 min (`authByIp`).
- Sessão: token aleatório guardado na extensão (`jam-pc:token`); no banco fica só o sha256 dele (`jam_sessions`, vale 1 ano). Usuários e sessões ficam **em memória** (carregados ao subir) e cada mudança vai para o banco (`jam_users`, `jam_sessions`). Sem `DB_CLIENT`, contas somem ao reiniciar.
- Mensagens: `account:me {token}` (a extensão manda ao conectar, **antes** do `join`), `account:register|login {username, password, key}`, `account:logout {key, name}`, `account:avatar {data | remove}`. Resposta: `account {user: {uid, username, av} | null, token?, expired?}`. Erros: `invalid`, `taken`, `badlogin`, `limit`, `account`.
- Identidade: com sessão válida na conexão (`currentAccount(ws)`), o uid é o da conta (`'a' + aleatório`); sem conta, continua o da chave do PC. Ao entrar na conta, as Jams salvas do uid do PC passam para a conta (`migrateLegacyOwner`). Entrar/sair estando numa Jam troca a identidade sem sair da sala (`rebind()`).
- Convidado sem conta com o nome de uma conta vira `"<nome> (convidado)"` (`guestName`).
- Foto: a extensão corta e reduz para 160x160 JPEG; o servidor aceita até 40 KB, confere os bytes (JPG/PNG/WebP), guarda no MinIO (`avatars/<uid>/<v>.<ext>`, bucket `spotify-jam`, credenciais `S3_*` no `server/.env`) e serve em `GET /avatar/<uid>?v=<v>`. Membros levam `av` (versão da foto). Os testes forçam `S3_ENDPOINT=''` para nunca gravar no MinIO de verdade.

**Jam Match (desde a 1.9.0)** — `server/src/match.js`, aba "Match" na extensão:
- O gosto vem da **biblioteca local do Spotify** (`Spicetify.Platform.LibraryAPI`): até 400 músicas curtidas (`getTracks`) e 300 artistas seguidos (`getContents({filters:['1']})`). A Web API (`/me/top/...`) responde **429** com o token do app desktop, e `Spicetify.CosmosAsync` não existe nesta versão: não dependa deles. Gêneros e artistas parecidos vêm de APIs grátis no servidor (ver abaixo; o Last.fm virou pago).
- A extensão manda `match:profile {tracks: [[id, nome, artistaId, artista, imagemId, ms]], artists: [[id, nome]]}` ao entrar na Jam, ou `{off:true}`. Desde a 1.16.0 a extensão relê a biblioteca a cada 30 s e reenvia só se mudou; o servidor recalcula o Match de todas as salas com perfis a cada 30 s e só transmite `match` se o resultado mudou (`room.matchKey`). Ligado por padrão; desliga em Ajustes ("Participar do Jam Match", `jam-pc:match`). O servidor aceita 1 perfil a cada 10 s por conexão.
- `maxPayload` do WebSocket é 192 KB por causa do perfil; qualquer outra mensagem acima de 64 KB é descartada.
- Perfis ficam só em memória, por sala (`room.matchProfiles`). `scheduleMatch()` recalcula 600 ms depois de mudar e manda `match {participants, pairs: [{a, b, pct, artists, tracks, genres, near}], suggestions, roomPct, roomGenres}` para todos; quem entra recebe o último. Só sai o que é **em comum**, nunca a lista de ninguém.
- **Gêneros e artistas parecidos (desde a 1.10.0)** — `server/src/enrich.js`. Só o NOME do artista vai para fora. Cadeia: parecidos = Deezer `/artist/:id/related` → ListenBrainz labs `similar-artists` (via MBID do MusicBrainz, nome exato e score ≥95); gêneros = Deezer (gênero mais comum nos álbuns, já em português, ex. Samba/Pagode, Sertanejo) → TheAudioDB (chave pública `123`) → MusicBrainz `inc=genres`. Deezer sem chave, ~50 consultas/5 s (fila com 200 ms entre artistas); MusicBrainz/ListenBrainz 1 consulta/s com User-Agent `JamPC/1.0`. Enriquece os 40 artistas mais fortes de cada pessoa (`profile.top`). Cache em memória + tabela `jam_artist_cache` (name_key, data JSON, fetched_at) por 30 dias; falha por limite (429/503) tenta de novo em 3 dias. Quando chega dado novo o servidor recalcula a sala (no máximo a cada 5 s, `room.matchLater`). `JAM_ENRICH=0` desliga as consultas. Nos testes `setFetcherForTest()` troca a rede por um Deezer falso (cuidado: `sim.js` tem uma constante `URL`; use `globalThis.URL`).
- Porcentagem: sobreposição normalizada (|A∩B| / √(|A|·|B|)). Sem gêneros conhecidos: artistas 65% + músicas 35%. Com gêneros/parecidos: artistas 55% + músicas 29% + gêneros (top 8 de cada) 6% + artistas parecidos 10% (`min(1, 2·sim)`). Tudo passa por `1 - e^(-12·x)`. `roomGenres` = gêneros que aparecem em 2+ pessoas. Sugestões: músicas que 2+ pessoas curtem e, depois, músicas de artistas em comum (até 20, fora as da fila).

**Jam Sync Lab (desde a 1.9.0, só contas de desenvolvimento)**:
- Conta dev = coluna `jam_users.is_dev` (criada sozinha ao subir). Para ligar: `UPDATE jam_users SET is_dev = true WHERE username_lc = 'fulano';` O servidor relê a cada 1 minuto (`refreshDevs()`), sem deploy, e avisa a conexão com `account {user: {..., dev: true}}`.
- A cada 2 s o `report` leva `lab {rtt, jitter, offset, precision, seekLat, seeks, remote}` (`labMetrics()`). O servidor limita os números (`cleanLab`), guarda 90 pontos por membro (3 min) e manda `lab {server: {loopLag, conns, rooms, uptime, mem}, members: [{cur, hist}]}` **só** para membros dev online.
- A aba "Lab" só aparece com `S.account.dev`; gráficos em SVG próprio (`spark()`), sem biblioteca.
- **Página própria (desde a 1.11.0):** com o custom app, clicar em "Lab" abre `/jam-pc` em modo Lab (`openLab()`, `labView`, elemento `#jam-lab` no lugar do painel; `JamUI.mount` guarda `pageHost` e chama `showPageView()`). Seções: resumo da sala, comparativo (tabela), por pessoa (3 gráficos), servidor (histórico local `S.labSrv`) e "O que significa cada métrica". "Voltar para a Jam" volta ao painel. Sem o custom app, o Lab continua como aba do painel (`labHtml()`).
- As métricas saem a cada 2 s **sempre** que a pessoa está na Jam (`syncTick()` no laço de 500 ms): antes só saíam com a música tocando neste PC, e o Lab ficava com "—" pausado ou em outro aparelho.
- **Baixar log (desde a 1.12.0):** botão no topo da página do Lab. Salva direto em Downloads (o `<a download>` funciona no Spotify) um `jam-log-<código>-<data>.json` (formato `jam-sync-lab-log/1`) com: app/versões, eu, sala, estado da sincronia, `drift` a cada 500 ms (últimos 10 min, `S.driftLog`), amostras do relógio (`S.clockLog`, 400), eventos (`jlog()`, últimos 3000: conexão, mensagens enviadas/recebidas, seeks de correção, play/pause/carregar locais) e as métricas do Lab de todos (vindas do servidor). `slim()` troca por "(omitido)" chave, token, senha, foto, texto do chat e listas do Match; ping/report/chat/match/lobby não entram no registro. Tudo fica só na memória do PC até baixar. A lista de membros (chega a cada 2 s) só entra no registro quando muda (sem contar o drift).

**Permissões específicas:** `duration`, `meta` e `autoplay` exigem `canControl` (silencioso quando recusa). `setDuration` só completa uma duração que falta (1 s a 6 h) e nunca troca uma já conhecida (exceção: no YouTube Music a fila traz segundos arredondados, então vale **um** acerto de até 2 s, `durExact`). No cliente, o líder da recomendação (`autoplayLeader()`) é escolhido só entre quem pode controlar.

**Limites de criação de salas** (`createRefused()` em `index.js`, ajustáveis por `.env` e pelo objeto `limits` nos testes):
- `MAX_ROOMS` (1000) salas no total; no limite, salas comuns vazias são despejadas antes de recusar (`evictEmptyRooms()`).
- `CREATE_PER_IP_HOUR` (20) por IP e `CREATE_PER_MIN` (60) no servidor todo.
- O IP vem do último valor de `X-Forwarded-For` só quando a conexão chega de rede privada (o NPM no Docker); senão, do socket.
- **Chat:** `chat`, `chat:history`.
- **Lobby:**
  - `lobby` é a lista das Jams salvas, para quem está fora de uma Jam;
  - `lobby:update` é enviado quando uma Jam salva é ligada ou desligada, a quem está fora de sala e "observa" aquele código. Ver `notifyWatchers()`.

**Regras da sala** ficam em `server/src/room.js`:
- fila sem repetição (`add` recusa uma uri que já está na fila);
- histórico sem repetição;
- troca automática de faixa;
- `autoplay()`, que só aceita a recomendação quando:
  - a fila está vazia;
  - faltam menos de 3 s para o fim da faixa;
  - a sala não está pausada há mais de 20 s;
  - a uri é diferente da atual.

---

## 4. Modelo de sincronia (o coração; mexa com cuidado)

### Posição da sala e relógio

- A sala guarda a posição como `positionMs` no instante `at`, que é **hora do servidor**. Cada cliente calcula `serverNow = Date.now() + S.clockOffset`, com `clockOffset` medido pelo ping/pong.
- Leia a posição atual sempre por `progress()`, nunca por `Spicetify.Player.getProgress()` direto. `progress()` aplica a correção de domínio de relógio quando a música toca em outro aparelho; `watchTimestamps()` decide quando aplicar votando.

### Correção

- `applySync()` compara a posição local com a esperada e corrige com **seek**. O Spotify não deixa mudar a velocidade, então não existe correção suave.
- Tolerâncias:

  | Onde toca | Tolerância | Intervalo mínimo entre seeks |
  |---|---|---|
  | No próprio PC | `DRIFT_TOLERANCE` = 120 ms | `SEEK_COOLDOWN` = 2000 ms |
  | Em outro aparelho (`S.device`) | 200 ms | 4000 ms |

- O atraso de um seek é aprendido separadamente para o PC (`seekLatency`) e para o aparelho remoto (`remoteLatency`). `lat()` escolhe qual usar. Desde a 1.14.0:
  - `seekLatency` só aprende com seek **com a música tocando** e fica guardada em `jam-pc:seekLatency` (antes voltava para 80 a cada abertura do Spotify; no PC do dono fica ~150–200 ms).
  - Começar a partir do pause (seek parado + play) tem atraso próprio e bem menor: `startLatency` (`startLat()`, `jam-pc:startLatency`, ~40 ms no PC do dono), usada e aprendida por `startFromPause()`. Usar a do seek aqui fazia a música entrar +120–170 ms adiantada.
  - Erro entre 35 e 80 ms: ajuste fino depois de 8 ciclos e 15 s do último seek. Entre 80 e 120 ms (`AUDIBLE_DRIFT`, fora da faixa verde do Lab): 6 ciclos e 5 s. Acima de 120 ms: na hora.
- **Eco entre PCs (desde a 1.15.0):** a Jam compara a posição que o **Spotify informa**; o tempo entre o player e a caixa/fone (buffer do Windows, placa de som, driver, Bluetooth) varia por PC e não é medido. Ex. real: os dois PCs do dono a ~28 ms pela posição, mas com eco audível. Compensa com o ajuste manual `cfg.offset` (`jam-pc:offset`, -1500 a +1500 ms desde a 1.21.0, somado em `expectedPosition()`): em Ajustes → "Ouvindo eco com outro PC?", botões −50/−10/Zerar/+10/+50 e slider. `setManualOffset()` grava e já corrige com um seek (antes o slider só valia quando o laço resolvia, até 15 s). O valor vai no Lab (`lab.manual`, coluna "Ajuste manual") e no log (`ajusteManualMs`, evento "ajuste manual"). **Experimento (1.18.0):** `measureOutputLatency()` abre um AudioContext mudo (ao abrir, em `devicechange` e a cada 60 s), lê `outputLatency`/`baseLatency` e fecha; vai no Lab (`lab.outLat`/`baseLat`, coluna "Saída de som") e no log (`saidaDeSom`, evento "saída de som"). Ainda **não** entra na sincronia: a ideia é comparar com o ajuste manual que tirou o eco e, se bater (ex.: Bluetooth), compensar sozinho. Resultado (log real, 06/12): ~48–56 ms nos dois PCs, com um deles no fone Bluetooth: **não enxerga o Bluetooth**, então não serve para compensar sozinho (fica só como informação no Lab). **Ajuste preciso (1.19.0):** o pulo de cada ajuste caía com ±30–50 ms de erro (maior que um toque de 10 ms) e o laço só corrigia acima de 35 ms depois de 15 s; agora, depois do ajuste, `S.calib` corrige até `CALIB_TOLERANCE` (15 ms), até 3 vezes em ~9 s (evento "ajuste manual acertado"); toques seguidos viram um pulo só (700 ms); botões ±100 e dica de 150–250 ms para Bluetooth. **Bipes de teste (1.20.0):** de ouvido com música o dono não achou o ponto (testou −200 a 0 com a Jam medindo 5–20 ms de erro). Em Ajustes, "Testar com bipes" manda `beeps {on}`; o servidor repassa para todos da Jam (1 por segundo por conexão) e cada PC toca um bipe de 60 ms no começo de cada segundo do relógio do servidor, adiantado por `cfg.offset` (`startBeeps()`, WebAudio, desliga sozinho em 60 s). Som por posição na lista de membros (`BEEP_VOICES`: agudo, grave, médio, bem grave). O bipe sai pelo mesmo fone/caixa que o Spotify: quando os bipes viram um só, o ajuste vale para a música. **Funcionou (06/12):** com os bipes o dono acertou **+240 ms** no PC do fone Bluetooth. Limite do ajuste: ±1500 ms desde a 1.21.0 (antes ±500; TV, receiver ou Bluetooth ruim podem passar disso).
- **Música trocada na mão** (Histórico, tocar agora, próxima): a sala marca o início ~1,2 s no futuro, mas o Spotify toca assim que carrega. `holdUntilStart()` confere a cada 40 ms e pausa assim que ela começa (sai ~30 ms de som, antes ~1 s), e o início dispara na hora.
- **Início agendado** (`expected < 0`): um timer por início (`S.startTimerKey`), que os ciclos seguintes **não** cancelam; na hora ele confere se a sala ainda é a mesma. Antes, cada ciclo de 500 ms cancelava e reagendava, e às vezes o início se perdia (entrava ~1,3 s atrasado); e o disparo 40 ms adiantado + o ciclo seguinte davam seek duplicado (`S.startDone` impede).

### Intenções

- `intend('play'|'pause')` marca que **nós** pedimos aquilo. `ourIntent(playing)` evita tratar o eco do nosso próprio comando como ação do usuário.
- As intenções são separadas por tipo (`S.intents.play` / `S.intents.pause`). Por isso um evento de pause atrasado, depois de um pause+play, não pausa a sala inteira.

### Seek do usuário (barra do PC ou do celular)

- `detectUserSeek()` detecta o pulo e manda `cmd seek`. Depois disso o laço **não corrige** até o servidor responder (`S.awaitSeekUntil`).
- Antes dessa espera, o `applySync` desfazia o seek no mesmo tick e "a barra não aceitava".
- Caminho de **drift grande** (> 2500 ms): também vira seek da sala, mas só quando:
  - não acabou de trocar de faixa (`S.playbackAt`);
  - não acabou de trocar de aparelho (`S.deviceAt`);
  - não está carregando;
  - não está perto do fim;
  - a pessoa pode controlar a sala.

  Sem esses filtros, ele revertia seeks feitos por outras pessoas.

### Pausa

- Ao pausar, todos param no **ponto exato** de quem pausou: o comando leva `pos`.
- No ramo pausado, `S.pausedSeek` evita repetir o seek (janela de 2500 ms remoto, 1000 ms local).

### Outro aparelho via Spotify Connect

- `checkDevice()` lê `Spicetify.Platform.ConnectAPI.state.activeDevice`. Com `cfg.syncRemote` ligado (padrão), a Jam **continua sincronizando** mesmo quando o som sai pelo celular: os comandos passam pelo PC.
- `markResume()` faz até 2 correções rápidas depois de dar play num aparelho remoto.
- Medido num iPhone real: os timestamps do estado remoto já chegam no relógio **local** do PC. A hipótese de "relógio do celular adiantado" foi descartada; a correção adaptativa ficou só como proteção.

### Fim de faixa e recomendação

- Perto do fim, quando a fila está vazia e a recomendação está ligada (`settings.autoplay`, padrão `true`), o **líder** deixa o Spotify tocar a recomendação e manda `autoplay` para a sala. Ver `letAutoplay()`, `autoplayLeader()` e `sendAutoplay()`.
- Sem recomendação, a extensão pausa ~200 ms antes do fim. Isso evita o "gaguejo" de o Spotify começar outra música por conta própria.

### YouTube Music (desde a 1.25.0)

- **`JamHost`** é o único ponto de diferença: sem ele, o `jam.js` age como no Spotify. Tem o que o site oferece a mais (`setRate`, `busy`, `stalled`, `prefetch`, `urisToItems`, `css`) e esconde Match e "Outro aparelho".
- **Correção:** até 400 ms de erro, pela **velocidade** (2,5%, ou 5% acima de 150 ms; o tom não muda); acima disso, seek. A velocidade volta a 1 ao pausar ou sair. O atraso aprendido do seek é limitado a 200 ms: no site ele varia muito, e aprendido inteiro fazia o próximo entrar adiantado.
- **Anúncio (conta sem Premium):** toca só naquele PC. Durante ele nada vai para a sala, o painel avisa e, no fim, a pessoa pula para o ponto da sala. O anúncio **não** é pulado nem bloqueado. Consequência: quem está sozinho, ou se todos pegam anúncio juntos, perde aquele trecho da música.
- **Pulo da pessoa** vem do evento `seeking`, não da diferença de posição: carregamento lento e anúncio nunca viram comando para a sala.
- **Trocar de música:** `music/get_queue` + `ADD_ITEMS` + `SET_INDEX` na store do site (atualiza barra e URL). `loadVideoById` sozinho deixa a barra com a música anterior. Com o player fechado, `yt-navigate`.
- **Erro do player** (indisponível, falha do site): avisa, a sala segue, e tenta de novo em 30 s com `loadVideoById` (só `playVideo` não recupera).
- **Timers:** iframe `timer.html` da extensão com um Worker; a página não deixa criar Worker por Blob. **Trusted Types:** `innerHTML` só por `html()`.
- **Convite:** `/j/CODIGO` abre `music.youtube.com/#jam=CODIGO`. Em aba já aberta, o adapter pega no `popstate`, porque o site apaga o `#` antes do `hashchange`.
- **Barra lateral (pedido do dono, no lugar do painel flutuante):** `#jam-panel` fixo à direita, entre o topo e o player, com 23% da janela (`--jam-w`, de 360 a 460 px; o dono pediu mais largo que os 360 iniciais). Com ela aberta, a margem direita da página do player cai para 16 px, senão sobra um vão. A classe `jam-side` no `<html>` encolhe o conteúdo e a página do player (`watchSide()`); abaixo de 936 px de janela ela fica por cima. Lembra se estava aberta (`jam-pc:side`). O `z-index` é 4 **de propósito**: maior que isso, os menus do site abriam escondidos atrás dela.
- **"Adicionar à Jam" no menu do site** (`hookMenu()`): entra no topo do menu ⋮/botão direito sempre que ele tem "Adicionar à fila", usa o alvo desse item (`queueTarget`) e busca as músicas por conta própria. Fora da Jam, abre a barra para criar uma. "Adicionar à fila" e "Tocar a seguir" do site continuam indo para a Jam.
- **Várias abas:** o Web Lock `jam-pc` deixa só a primeira voltar sozinha para a sala.

### Fila nativa do Spotify

- `hookSpotifyQueue()` intercepta `addToQueue`, `insertIntoQueue` e `playAsNextInQueue`: dentro de uma Jam, o item vai para a fila **da Jam**.
- `drainSpotifyQueue()` roda a cada 1 s. Ele pega o que entrou na fila local por outros caminhos (inclusive pelo celular), manda para a Jam e remove da fila local. `takenQueue` guarda os uids já processados.

---

## 5. Versões

- **Extensão:** `// VERSION:` e `const JAM_VERSION` no topo de `jam.js`. Suba **os dois** a cada mudança no cliente.
  - Sobe o minor para recurso e o patch para correção.
  - O servidor lê a versão publicada do próprio `jam.js` e avisa quem está desatualizado.
  - Na aba Pessoas aparece a etiqueta laranja "versão antiga" ou "vX.Y.Z".
- **Instalador:** `version` em `installer/src-tauri/Cargo.toml`. Mude só quando o instalador mudar; compile com `cd installer; npm run build`.
- **README:** os selos do topo e o exemplo de `/version` (seção "Versões") trazem as versões da extensão e do instalador escritas à mão. Atualize junto quando publicar.
- **Para trocar a versão pelo PowerShell** sem estragar a codificação, use `-replace` e grave com `Set-Content -Encoding utf8NoBOM -NoNewline`.

**Estado atual (dez/2026):** extensão **1.25.1**, feita em 26/12/2026 e **ainda não publicada** (só a barra lateral do YouTube Music mais larga; nada muda no Spotify); antes, **1.25.0**, publicada em 26/12/2026: versão para YouTube Music (salas separadas, painel, fila, chat, convite e anúncios), que precisa do servidor da mesma data em diante (antes ele não conhecia `service`; salas criadas pelo YouTube Music no servidor antigo ficaram como Spotify e não abrem no site). Testada em dois Chromes de verdade, sem login: 0 a 20 ms de diferença com a música assentada, até ~120 ms logo após um pulo. Não testada: com conta logada ou Premium, no Edge, entre dois PCs, o aviso "Ainda está ouvindo?", o clique no ícone, nem o `jam.js` 1.25.0 no Spotify de verdade (só com um Spicetify simulado). Antes, **1.24.0**, em 12/12/2026 (fila na ordem em que se adicionou: addUris busca os dados em paralelo mas envia em fila (inOrder/addChain), antes a música que carregava primeiro entrava primeiro; no servidor, "Tocar a seguir" marca item.next e entra depois do último item.next (antes era unshift e invertia), mover à mão apaga o next; Próxima com a fila vazia toca upNext[0] (room.next sem reason auto), o fim natural continua com o Spotify do PC que escolhe); antes, **1.23.0**, publicada em 12/12/2026 (fila vazia mostra "A seguir · recomendações do Spotify": o PC que escolhe a recomendação (autoplayLeader) lê PlayerAPI._queue._queue.nextTracks com provider diferente de queue, manda {t:"upnext", forUri, items} (até 5) só quando muda; o servidor guarda em room.upNext só para a música atual, não vai para o banco, e só quem controla pode mandar. Não testado no Spotify real: se o Spotify só separa as recomendações no fim da música, a lista aparece só nos últimos segundos; o log do Lab registra "a seguir do Spotify" com os providers vistos); antes, **1.22.0**, publicada em 12/12/2026 ( relógio do laço de sincronia num Web Worker e travas de ciclo atrasado, ver §8 "Spotify em segundo plano"; junto vai a 1.21.2: `DEFAULT_SERVER` vazio no git, o deploy grava o servidor do dono na cópia do site e, sem servidor, a extensão avisa para configurar em Ajustes → Avançado); antes, **1.21.1**, publicada em 06/12/2026 (só o padrão do servidor virou `DEFAULT_SERVER`, que o instalador troca); antes, **1.21.0**, publicada em 06/12/2026 (limite do ajuste de eco de ±500 para ±1500 ms); antes, **1.20.0**, publicada em 06/12/2026 (teste de eco com bipes em todos os PCs); antes, **1.19.0**, publicada em 06/12/2026 (ajuste de eco preciso, botões ±100, aviso de que a "Saída de som" não enxerga Bluetooth); antes, **1.18.0**, publicada em 06/12/2026 (medição experimental da demora da saída de som no Lab e no log); antes, **1.17.0**, publicada em 06/12/2026 (Lab: "Por pessoa" com botão Separado/Juntos; Juntos = um gráfico por métrica com uma linha e uma cor por pessoa, `multiSpark()`, `LAB_COLORS`, lembrado em `jam-pc:labMerged`); antes, **1.16.0**, publicada em 06/12/2026 (música escolhida no Spotify vira a da Jam numa troca só, sem silêncio em quem escolheu; Jam Match conferido a cada 30 s); antes, **1.15.0**, publicada em 06/12/2026 (ajuste de eco entre PCs em Ajustes; ajuste manual no Lab e no log); antes, **1.14.0** (sincronia no começo das músicas e latências guardadas, a partir da análise do log do Lab); antes, **1.13.0** (play no Histórico); antes, **1.12.0** (botão Baixar log no Lab); antes, **1.11.0**, em 05/12/2026 (página própria do Jam Sync Lab; métricas também com a música pausada); antes, **1.10.0** (gêneros e artistas parecidos no Jam Match via Deezer/TheAudioDB/MusicBrainz/ListenBrainz; abas da coluna lateral quebram linha); antes, **1.9.0** (Jam Match e Jam Sync Lab; junto foram as novidades da 1.8.0, que não chegou a ser publicada sozinha: contas opcionais com usuário/senha e foto, botão Jam único e item no menu do perfil; 1.7.0 trouxe identidade por chave, permissões em duration/meta/autoplay e limite de salas), instalador **1.5.0**, publicado em 12/12/2026 no site e como Release v1.5.0 no GitHub ( reparo automático do Spicetify por tarefa agendada e Spicetify atualizado ao instalar/reparar, ver §8); antes, **1.4.0**, publicado em 06/12/2026 (servidor configurável: o código do GitHub não traz servidor e pede o endereço na primeira vez; o oficial sai com `JAM_SERVER` embutido por `deploy\build-installer.ps1`); antes, **1.3.0**, publicado em 06/12/2026 (aviso de relógio do PC errado com botão "Acertar hora"); antes, **1.2.0**.

---

## 6. Rodar, testar, publicar

```powershell
# testes do servidor (salas simuladas de ponta a ponta) — devem terminar com "OK: todos os testes passaram"
cd server; npm test

# instalar a extensão local no Spotify deste PC
Copy-Item extension\jam.js "$env:APPDATA\spicetify\Extensions\jam.js" -Force
spicetify --bypass-admin -q refresh -e

# montar a extensão do YouTube Music em dist\jam-youtube-music (e o .zip); -Server ws://127.0.0.1:8787 para testar
.\deploy\build-ytm.ps1

# publicar servidor + jam.js + extensão do YouTube Music + instalador (se compilado) na VPS
.\deploy\deploy.ps1
```

- **Servidor do instalador (desde a 1.4.0):** o código não tem endereço fixo. `option_env!("JAM_SERVER")` embute um na compilação; sem ele (quem compila do GitHub), a tela "Servidor da Jam" pede o endereço, `set_server` confere `GET /version` (precisa ter `extension`) e grava em `%APPDATA%\JamParaPC\server.txt` (o arquivo vence o embutido; link "Servidor" no rodapé troca). Ao instalar, `with_server()` troca `const DEFAULT_SERVER = '…'` do `jam.js` (ou, em jam.js antigo, o `|| '…'` do `cfg.server`) pelo `wss://` do servidor. **O seu EXE oficial:** compile com `.\deploy\build-installer.ps1` (lê `$env:JAM_SERVER` do `deploy.local.ps1`, fora do git); o `deploy.ps1` recusa publicar um EXE sem o `https://…` embutido quando `JAM_SERVER` está definido (procura com `https://`, porque o `jam.js` embutido sempre tem o domínio com `wss://`). Não use mais `npm run build` direto para publicar.
- **Dois instaladores:** o do **site** (`/download`, oficial, com o servidor do dono) e o do **GitHub** (Release, genérico, pede o servidor). O README do GitHub aponta só para o Release (`releases/latest/download/Jam-para-PC-Instalador.exe`) e não cita o domínio do dono. Para gerar o genérico sem estragar o oficial que o deploy publica, compile em outra pasta: no PowerShell, sem `JAM_SERVER`, `$env:CARGO_TARGET_DIR = "…\installer\src-tauri\target-github"; cd installer; npm run build` (pasta no `.gitignore`). Publicar (só com "sim" do dono): copie o EXE genérico para uma pasta temporária como `Jam-para-PC-Instalador.exe` e `gh release create vX.Y.Z <essa cópia>` (o `#rótulo` do gh só muda o texto mostrado, não o nome); o nome do arquivo precisa ser sempre `Jam-para-PC-Instalador.exe` para o link do README funcionar.
- `deploy.ps1` faz o seguinte:
  - copia `jam.js` (e o EXE, se existir) para `server/public/`, que é gitignored;
  - gera `versions.json`;
  - empacota a pasta e envia por `scp`;
  - roda `docker compose up -d --build` e espera o container ficar `healthy`.
- O destino é o atalho SSH de `deploy/deploy.local.ps1`, ou `-Server`, ou `$env:JAM_SSH_HOST`.
- Sem `DB_CLIENT` no `.env`, o servidor roda só em memória e as salas somem ao reiniciar.
- **Rotas HTTP:**
  - `/` é o site;
  - `/j/CODIGO` é a página de convite;
  - `/download` baixa o instalador;
  - `/youtube-music` explica como instalar a extensão do YouTube Music e `/jam-youtube-music.zip` a baixa (só existe depois do deploy);
  - `/version` traz as versões publicadas;
  - também servem os ícones de `server/assets/` e `/site.webmanifest`.
- Ao mexer em regra de sala: **acrescente um caso em `server/test/sim.js`** e rode `npm test`.

---

## 7. Teste no Spotify de verdade (sincronia e telas novas)

O que funcionou nesta base:

1. Feche o Spotify e abra com depuração remota:

   ```powershell
   & "$env:APPDATA\Spotify\Spotify.exe" --remote-debugging-port=9229
   ```

2. Pela CDP (`http://127.0.0.1:9229/json`), rode scripts Node que:
   - leem `Spicetify.Player`, `Spicetify.Platform.PlayerAPI` e `ConnectAPI`;
   - leem o estado da extensão;
   - registram os comandos enviados à sala.

   Esses scripts são descartáveis: deixe-os na pasta temporária, fora do repo.
3. Para cenários com celular: peça ao dono para mudar o som para o iPhone, pausar ou pular, e meça do lado do PC. Rode a medição em segundo plano **antes** de pedir a ação, porque ele precisa de alguns segundos.
4. Para telas novas: suba um servidor local em memória (`DB_CLIENT= S3_ENDPOINT= PORT=8787 HOST=127.0.0.1 node src/index.js`), aponte a extensão com `Spicetify.LocalStorage.set('jam-pc:server','ws://127.0.0.1:8787')` + `location.reload()` e navegue com `Spicetify.Platform.History.push('/jam-pc')`. Para o Match, um cliente Node simulado entra na Jam com um perfil. Cuidado: pôr música na fila vazia começa a tocar no Spotify do dono.
5. **No fim, sempre:** devolva `jam-pc:server` para produção, limpe `jam-pc:token`/`jam-pc:room`, reinstale o `jam.js` publicado (`git show <commit publicado>:extension/jam.js`) e reabra o Spotify normalmente, sem a porta de depuração.

**YouTube Music:** abra dois Chromes com perfis novos (`--user-data-dir`), `--load-extension` apontando para `dist\jam-youtube-music` montado com o servidor local, e comande pela CDP. Cuidados: headless é recusado pelo site; o Chrome pede permissão de rede local para `ws://127.0.0.1` (sem ela o WebSocket fica pendente para sempre; com `wss://` público não acontece); com música tocando a página mostra "Sair do site?"; sem login, às vezes o player dá "Algo deu errado" depois de ~40 s **mesmo sem a Jam**.

---

## 8. Armadilhas conhecidas

- **Seek desfeito no mesmo tick**, antes do servidor responder. Já resolvido com `awaitSeekUntil`; não remova essa espera.
- **Eco de comando tratado como ação do usuário.** Use `intend()` e `ourIntent()` em todo play, pause ou seek que a extensão fizer.
- **Pausas repetidas no fim da fila:** era o autoplay do Spotify começando uma recomendação. Ver §4.
- **Saved Jam desligada e religada aparecia "offline"** para quem estava fora. Resolvido na 1.6.0:
  - o servidor manda `lobby:update` a quem observa o código;
  - o cliente guarda `offRoom` quando recebe `kicked {off:true}`;
  - `rejoinIfBack()` volta sozinho se a Jam for religada em até 12 h.
- **APIs internas do Spotify** (`PlayerAPI._queue`, `PlaylistAPI`, `ConnectAPI`) mudam entre versões. Proteja sempre com `?.` e try/catch.
- **Layout do site no celular:** use flex com `min-height:100dvh`, não grid com `place-items:center`, que estourava a largura.
- **Nomes grandes na aba Pessoas:** as ações são **ícones** dentro do cartão da pessoa (`.pacts`), não botões com texto. "Remover" e "tornar anfitrião" pedem um segundo clique para confirmar.
- **Confiar em uid do cliente:** era a falha crítica até a 1.6.0 (qualquer um virava dono de uma Jam salva só mandando o uid dele). Toda mensagem que define identidade usa `uidFromKey(msg.key)`; não volte a ler `msg.uid` para isso. `msg.uid` só aparece como **alvo** (`kick`, `role`, `transfer`).
- **Dois botões "Jam" na barra de cima:** o custom app `jam-pc` já ganha um botão do próprio Spicetify. O `Spicetify.Topbar.Button` da extensão só é criado quando o custom app **não** está instalado (`hasPage()`). A aba "Jam" na coluna da Fila continua existindo sempre. O menu da foto de perfil tem o item "Jam" (`Spicetify.Menu.Item`), que chama `openJam()`: abre a coluna da Fila já na aba Jam.
- **`render()` restaura o valor dos inputs** depois de redesenhar: campos `type=file` ficam de fora (atribuir valor a eles lança erro).
- **Spotify em segundo plano (extensão 1.22.0):** minimizado ou atrás de outras janelas, o Chromium do Spotify freia os timers da página (até 1 vez por minuto). O PC dessincronizava e, pior, bagunçava a sala: `detectUserSeek()` comparava com o ciclo de 1 min antes e, com troca de música no meio, via um "pulo" de minutos e mandava `seek` para todos; o `songchange` de uma música que o Spotify emendou sozinho podia virar `pick`. Correção: `BgTimer` (Web Worker criado por Blob; timers de worker não são freados) roda o laço de 500 ms, o início agendado (`startTimer`), `scheduleLocalEnd`, os preloads, o `holdUntilStart`, o ping e a reconexão; sem worker, cai nos timers normais (`relogioWorker` no log baixado e evento "relógio em segundo plano"). Travas: ciclo com intervalo > 1,5 s ou janela que acabou de voltar ligam `quietSync()` por 2–3 s, e nesse tempo o PC só se corrige sozinho (sem `seek`, `pause`, `autoplay` ou `pick` para a sala); `detectUserSeek` só compara com ciclo recente da mesma música. Eventos no log: "ciclo atrasado", "janela do Spotify", "troca de música ignorada". Não testado ainda no Spotify de verdade em segundo plano.
- **Spicetify some depois de atualização do Spotify (instalador 1.5.0):** o Spotify se atualiza sozinho e apaga o Spicetify; antes era preciso rodar `spicetify backup apply` ou reinstalar o Spicetify na mão. Agora instalar/reparar também atualiza o Spicetify velho (`update_spicetify_if_needed`) e liga o reparo automático: copia o EXE para `%LOCALAPPDATA%\JamParaPC\jam-instalador.exe` e cria a tarefa `JamParaPC\Reparo` (`schtasks /SC MINUTE /MO 15`, do usuário, sem admin) que roda `--reparo-automatico` (sem janela, antes do Tauri). Ele compara a versão do `Spotify.exe` com `[Backup] version` do `config-xpui.ini` (`same_spotify`: "1.3.12.2781.g…" é do exe "1.3.12.2781"); diferente → atualiza Spicetify, reinstala a extensão e `apply(true)` (reinicia o Spotify). No máximo 3 tentativas por versão do Spotify (`reparo.json`); log em `reparo.log`. "Remover a Jam" apaga a tarefa. Diagnóstico só leitura: `cargo test diagnostico -- --ignored --nocapture`. **Com o Spotify atualizado o `restore` falha** ("Spotify version and backup version are mismatched… run spicetify backup apply"): `apply()` checa `backup_outdated()` e vai direto em `backup apply` (o `restore backup apply` fica de segunda tentativa). Testado em 12/12 neste PC (Spotify 1.3.12 → 1.3.13): reparo em ~30 s, segunda rodada sai em 0,4 s sem log, tarefa criada sem admin. **Armadilha de teste:** o app desktop do Claude é empacotado (MSIX); o que um processo aberto por ele cria em `%LOCALAPPDATA%` vai para `…\Packages\AnthropicPBC.Claude_…\LocalCache\Local`, e a tarefa agendada (fora do pacote) não acha o EXE (resultado 0x80070002). Arquivos que já existiam (Spicetify, Spotify) são alterados no lugar de verdade. Para testar a tarefa, o instalador precisa ser aberto pela pessoa (duplo clique); para ver os arquivos "de fora", use uma tarefa temporária que grava o resultado na pasta do projeto.
- **Relógio do PC errado (instalador 1.3.0):** a sincronia **não** depende da hora do PC (usa o relógio do servidor). O problema é horas/dias de erro: o HTTPS falha (certificado "vencido"), o Spotify não loga e a Jam não conecta. O instalador mede a hora pelo cabeçalho `Date` de `http://…/version` (**sem TLS de propósito**, para funcionar justamente nesse caso; `clock_offset()`), avisa acima de 2 min e o botão "Acertar hora" (`fix_clock`) roda, com UAC, `Set-Date -Adjust` pela diferença medida (vale mesmo com dias de erro, que o `w32tm` recusa) + liga o serviço `w32time` e `w32tm /resync`. Fuso errado não se corrige assim: o aviso manda para "Ajustes de data e hora". Teste com rede: `cargo test -- --ignored`.
- **Domínio do dono fora do git:** em 06/12/2026 o histórico todo foi reescrito (`git filter-branch`, push forçado do `main` e da tag `v1.4.0`) para trocar o domínio por `jam.seudominio.com`. Os códigos dos commits antigos mudaram: clones antigos precisam de `git fetch` + `git reset --hard origin/main`. O domínio fica só no `deploy/deploy.local.ps1` (`JAM_SERVER`); o deploy grava no `jam.js` do site e o `build-installer.ps1` embute no EXE oficial.
- **Heredoc no Bash com `\n` em Python** quebrou edições antes. Para editar código, prefira a ferramenta de edição de arquivo.

---

## 9. Ideias em aberto (não pedidas ainda)

- Teste real com dois PCs (o dono e o amigo) na 1.6.0.
- Ajuste manual de atraso por aparelho, caso o celular continue ~1 s fora.
- Loader de auto-update da extensão (recusado por enquanto).
- Contas: recuperar senha (hoje só com ajuda do dono), "sair de todos os PCs", trocar nome de usuário.
- Assinar o EXE: SignPath (grátis para open source, com aprovação) ou Certum (pago).
