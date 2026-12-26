<div align="center">

<img src="server/assets/icon.svg" width="96" alt="Jam para PC">

# Jam para PC

**Ouça junto no Spotify do computador, todo mundo no mesmo segundo da música.**

Fila compartilhada, chat, Jams salvas e uma sincronia medida em milissegundos, direto no Spotify Desktop.

[![Versão da extensão](https://img.shields.io/badge/extensão-1.25.1-1db954?style=flat-square)](extension/jam.js)
[![Instalador](https://img.shields.io/badge/instalador-1.5.0-1db954?style=flat-square)](installer/)
[![Node](https://img.shields.io/badge/node-18%2B-339933?style=flat-square&logo=node.js&logoColor=white)](server/)
[![Spicetify](https://img.shields.io/badge/Spicetify-extensão-ff6b6b?style=flat-square)](https://spicetify.app)
[![Tauri](https://img.shields.io/badge/Tauri-2-24c8db?style=flat-square&logo=tauri&logoColor=white)](installer/)
[![Licença MIT](https://img.shields.io/badge/licença-MIT-blue?style=flat-square)](LICENSE)

[**⬇️ Baixar o instalador**](https://github.com/z3rdev/jam-para-pc/releases/latest) · [Como funciona](#-como-funciona) · [Recursos](#-recursos) · [Rodar o servidor](#-rodar-o-servidor)

</div>

---

## ✨ Por que existe

A Jam oficial do Spotify nasceu no celular. No PC ela atrasa, fica fora de sincronia e esconde a fila. A **Jam para PC** é uma extensão do Spotify Desktop (via [Spicetify](https://spicetify.app)) com servidor próprio. Cada PC calcula sozinho onde a música deveria estar e se corrige o tempo todo.

> [!NOTE]
> Não depende da Web API do Spotify. Por isso não tem o limite de 5 usuários por app de desenvolvedor. Cada pessoa precisa de **Spotify Premium** e do Spicetify (o instalador instala sozinho).

## 🎧 Recursos

| | |
|---|---|
| 🎯 **Sincronia fina** | Relógio do servidor estilo NTP, início agendado e correção contínua a cada 0,5 s. A diferença entre PCs costuma ficar em dezenas de ms. |
| 📋 **Fila compartilhada** | Botão direito em música, álbum ou playlist → *Adicionar à Jam* ou *Tocar a seguir*. Também dá para colar link ou escolher uma música direto no Spotify. |
| 🔗 **Convite com um clique** | Código de 6 letras e link `seu-servidor/j/CODIGO`, que abre o Spotify já dentro da sala. |
| 💬 **Chat e pessoas** | Quem está online, quanto cada PC está adiantado ou atrasado, anfitrião e co-anfitrião, e remover alguém. |
| 💾 **Jams salvas** | A sala continua existindo, com histórico e botão de tocar de novo. |
| 👤 **Contas opcionais** | Usuário, senha e foto, com selo ✓. Sem e-mail. |
| 💚 **Jam Match** | Quanto o gosto de cada um combina: artistas, músicas e gêneros em comum. Só aparece o que é em comum, nunca a biblioteca de ninguém. |
| 🔊 **Ajuste de eco** | Fone Bluetooth ou caixa com atraso? O **teste com bipes** toca um som diferente em cada PC. Ajuste até os bipes virarem um só (±1500 ms). |
| 🧪 **Jam Sync Lab** | Para desenvolvedores: gráficos de erro de sincronia, ping e jitter por pessoa (separados ou juntos), e log para baixar. |
| 🛠️ **Instalador** | Instala Spotify, Spicetify e a extensão, e repara quando uma atualização do Spotify apaga a Jam. Avisa quando há versão nova e quando o relógio do PC está errado (e acerta com um clique). |

## 🚀 Começar

1. Tenha um **servidor da Jam** no ar: o seu ([rodar o servidor](#-rodar-o-servidor)) ou o de quem te convidou.
2. Baixe o **[instalador](https://github.com/z3rdev/jam-para-pc/releases/latest/download/Jam-para-PC-Instalador.exe)** (Windows). Na primeira vez ele pede o endereço do servidor; depois é só clicar em **Instalar Jam**.
3. Abra o Spotify. A Jam aparece como uma aba ao lado de **Fila**, e também no ícone Jam do topo.
4. **Criar uma Jam** → **Copiar link de convite** → mande para os amigos.

> [!TIP]
> Vai hospedar a Jam para os amigos? Compile o instalador com o seu servidor embutido e publique no seu servidor (veja [Compilar o instalador](#-rodar-o-servidor)). Quem baixar de lá não precisa digitar endereço nenhum.

<details>
<summary><b>O que o instalador faz</b></summary>

- **Sem Spotify:** baixa o instalador oficial (`download.scdn.co`), confere se a assinatura digital é da Spotify AB e instala.
- **Com o Spotify da Microsoft Store:** oferece trocar pela versão do site.
- **Depois:** espera o login, instala o Spicetify, baixa a extensão mais nova do servidor, ativa e aplica.
- **Reparo automático:** o Spotify se atualiza sozinho e isso apaga o Spicetify. A cada 15 min uma tarefa agendada do Windows (só do seu usuário, sem administrador) confere se o Spotify mudou de versão e, se mudou, atualiza o Spicetify, reinstala a Jam e aplica. O registro fica em `%LOCALAPPDATA%\JamParaPC\reparo.log`.
- **Reparar:** o mesmo, na hora, pelo botão.

</details>

<details>
<summary><b>Instalar na mão (sem o instalador)</b></summary>

1. Instale o Spicetify: https://spicetify.app

   ```powershell
   iwr -useb https://raw.githubusercontent.com/spicetify/cli/main/install.ps1 | iex
   ```

2. Copie `extension/jam.js` para `%appdata%\spicetify\Extensions\` e a pasta `extension/jam-pc` para `%appdata%\spicetify\CustomApps\`.
3. Ative e aplique:

   ```powershell
   spicetify config extensions jam.js
   spicetify config custom_apps jam-pc
   spicetify apply
   ```

</details>

> [!WARNING]
> O Spicetify modifica o cliente do Spotify. É muito usado, mas não é oficial e pode quebrar quando o Spotify atualiza. O instalador repara sozinho em até 15 min (ou na hora, pelo botão **Reparar**). Sem o instalador, rode `spicetify backup apply`.

## 🎬 YouTube Music

A Jam também funciona no **YouTube Music do navegador** (Chrome ou Edge no PC), com painel, fila, chat, convite e Jams salvas. As salas são **separadas** das do Spotify: cada Jam toca em um serviço só.

1. Abra `seu-servidor/youtube-music` e baixe a extensão, ou monte com `.\deploy\build-ytm.ps1 -Server https://jam.seudominio.com` (sai em `dist\jam-youtube-music`).
2. Em `chrome://extensions`, ligue o **Modo do desenvolvedor**, clique em **Carregar sem compactação** e escolha a pasta descompactada.
3. Abra [music.youtube.com](https://music.youtube.com) e clique em **Jam** no topo: a Jam abre como barra lateral.
4. No menu (⋮) de uma música, álbum ou playlist, use **Adicionar à Jam**.

> [!NOTE]
> **Sem Premium há anúncios.** O anúncio toca só para quem o recebeu e a Jam segue para os outros. Quando acaba, a pessoa volta sozinha para o ponto certo. A Jam não pula nem bloqueia anúncios.

## 🧠 Como funciona

```mermaid
flowchart LR
    subgraph PC["🖥️ Cada PC (Spotify Desktop + Spicetify)"]
        EXT["jam.js<br/>painel · relógio · correção"]
    end
    subgraph SRV["☁️ Servidor (Node + WebSocket)"]
        ROOM["Sala: música, posição no instante T,<br/>fila, pessoas, chat, Match"]
    end
    DB[("Postgres / MySQL<br/>salas · histórico · contas")]
    S3[("MinIO / S3<br/>fotos")]
    EXT <-- "wss://" --> ROOM
    ROOM --> DB
    ROOM --> S3
```

**O segredo da sincronia**

1. **Relógio do servidor, não do seu PC.** A extensão mede o relógio do servidor várias vezes e fica com a medida de menor ping. Um PC com o relógio 7 s errado ficou com erro de 0 ms.
2. **"Posição X no instante T".** A sala guarda isso em vez de "posição X agora", e cada PC calcula onde a música deveria estar sem depender de a mensagem chegar rápido.
3. **Início agendado.** Ao trocar de música, todos carregam a faixa, esperam no 0:00 e dão play no mesmo instante (~1,2 s depois).
4. **Correção contínua e adaptativa.** Erro acima de 120 ms é corrigido na hora; erro pequeno e estável, com calma. A extensão aprende quanto o seu Spotify demora para pular e compensa.
5. **Ajuste de eco por PC.** A demora do fone ou da caixa não aparece para o Spotify. O teste com bipes deixa você acertar de ouvido, e o valor fica salvo.

## 🖥️ Rodar o servidor

Requisitos: **Node 18+**.

```bash
cd server
cp .env.example .env   # banco, porta e (opcional) S3 para fotos
npm install
npm start              # porta 8787
npm test               # salas simuladas de ponta a ponta, sem banco
```

- `DB_CLIENT=pg` (PostgreSQL) ou `mysql2` (MySQL/MariaDB). As tabelas são criadas sozinhas. Com `DB_CLIENT` vazio, tudo fica só em memória.
- **Rotas HTTP:** `/` é o site, `/j/CODIGO` o convite, `/download` o instalador, `/version` as versões publicadas e `/health` a saúde do servidor.
- O Spotify roda numa página `https://`, então amigos em outras redes precisam de **`wss://`** (proxy reverso com TLS e WebSocket ligado).

<details>
<summary><b>Deploy na VPS com Docker (um comando)</b></summary>

Do Windows, na pasta do projeto, com acesso SSH por chave à VPS:

```powershell
.\deploy\deploy.ps1 -Server minha-vps
```

O script:

1. empacota `server/` com a extensão e o instalador;
2. envia para `/opt/jam-server`;
3. sobe o container `jam-server` com [docker-compose.yml](server/docker-compose.yml) e espera ele ficar saudável.

Para não digitar o servidor sempre, crie `deploy\deploy.local.ps1` (fora do git) com `$env:JAM_SSH_HOST = "minha-vps"`.

No proxy reverso (ex.: Nginx Proxy Manager), aponte o domínio para `jam-server:8787` com **Websockets Support** e SSL ligados.

</details>

<details>
<summary><b>Compilar o instalador</b></summary>

App Tauri 2 (Rust) em `installer/`. Precisa de Rust e das Build Tools do Visual Studio.

```powershell
cd installer
npm install
npm run build   # → installer/src-tauri/target/release/jam-instalador.exe
```

Compilado assim (como sai do GitHub), o instalador **não vem com servidor nenhum**: na primeira vez ele pede o endereço do servidor da Jam, confere se é mesmo um servidor Jam e guarda em `%APPDATA%\JamParaPC\server.txt`. Dá para trocar depois pelo link **Servidor** no rodapé. A extensão instalada passa a conectar nesse servidor.

Para distribuir o instalador do **seu** servidor já configurado (quem baixa não digita nada), compile com o endereço embutido:

```powershell
.\deploy\build-installer.ps1 -Server https://jam.seudominio.com
```

Ou ponha `$env:JAM_SERVER = "https://jam.seudominio.com"` no `deploy\deploy.local.ps1` (fora do git). Com `JAM_SERVER` definido, o `deploy.ps1` se recusa a publicar um EXE compilado sem ele.

O `deploy.ps1` publica o EXE em `/download`. Hoje o EXE vai **sem assinatura**; o `deploy/sign.ps1` está pronto para assinar com Certum (SimplySign) no futuro.

</details>

## 🔢 Versões

- **Extensão:** `// VERSION:` e `const JAM_VERSION` no topo de [extension/jam.js](extension/jam.js). Suba os dois a cada mudança e publique. Quem estiver com a versão velha vê o aviso **"Versão nova da Jam"**.
- **Instalador:** `version` em [Cargo.toml](installer/src-tauri/Cargo.toml).
- `GET /version` → `{"extension":"1.25.1","installer":"1.5.0"}`

## 🗂️ Estrutura

```
server/       Node + ws: salas, contas, Match, convite, site e downloads
  src/room.js   regras da sala (fila, play/pause/seek, troca de faixa)
  src/match.js  Jam Match · src/enrich.js gêneros e artistas parecidos
  test/sim.js   teste de ponta a ponta com clientes simulados
extension/
  jam.js        extensão Spicetify (painel, relógio, sincronia, Lab)
  jam-pc/       custom app: página /jam-pc dentro do Spotify
extension-ytm/  extensão do YouTube Music (usa o mesmo jam.js)
installer/    instalador Tauri (Rust + ui/index.html)
deploy/       deploy.ps1 (Docker na VPS) · build-ytm.ps1 (YouTube Music) · sign.ps1 (assinatura)
```

Detalhes de protocolo, modelo de sincronia e armadilhas conhecidas estão em [MEMORIA.md](MEMORIA.md).

## ⚠️ Limitações

- Sem conta obrigatória: quem tem o código entra (6 caracteres aleatórios, ~1 bilhão de combinações). Anfitrião pode remover pessoas.
- APIs internas do Spotify (`PlayerAPI`, `PlaylistAPI`) podem mudar entre versões. Uma playlist entra com no máximo 100 faixas por vez.
- Músicas indisponíveis no país de alguém não tocam para essa pessoa.
- O Spotify não permite mudar a velocidade, então a correção é sempre por *seek* (um pulinho imperceptível quando o erro é pequeno).

## 📄 Licença

[MIT](LICENSE). Projeto independente, **sem ligação com o Spotify nem com o YouTube**.
