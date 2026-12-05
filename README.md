# Jam para PC (Spotify Desktop)

Ouvir junto no Spotify do PC, com todo mundo no mesmo ponto da música e a fila da Jam sempre visível.

## Como funciona

```
 Spotify Desktop + Spicetify            Servidor (Node + WebSocket)          Banco (MySQL ou Postgres)
 ┌──────────────────────────┐   wss    ┌─────────────────────────────┐      ┌───────────────────────┐
 │ extension/jam.js         │◄────────►│ fonte da verdade da sala:   │─────►│ jam_rooms (snapshot)  │
 │ - painel da Jam (fila)   │          │ música, posição, fila,      │      │ jam_plays (histórico) │
 │ - relógio sincronizado   │          │ quem está online            │      └───────────────────────┘
 │ - corrige o player local │          └─────────────────────────────┘
 └──────────────────────────┘
```

**Por que a sincronia é melhor que a Jam do celular**

1. **Relógio do servidor, não do seu PC.** Cada extensão mede o relógio do servidor várias vezes (estilo NTP) e usa a medida com menor ping. No teste, um PC com o relógio 7,3 s errado ficou com erro de 0 ms.
2. **A sala guarda "posição X no instante T"**, não "posição X agora". Assim cada PC calcula sozinho onde a música deveria estar, sem depender de mensagens chegarem rápido.
3. **Início agendado.** Ao trocar de música, o servidor marca o início ~1,2 s no futuro. Cada PC carrega a faixa, espera parado no 0:00 e dá play no mesmo instante.
4. **Correção contínua.** A cada 0,5 s a extensão compara o player com a posição esperada. Acima de 120 ms ela corrige na hora; erros pequenos (35 ms+) e estáveis são corrigidos com calma.
5. **Aprende a latência do seu PC.** Depois de cada correção mede quanto o Spotify demorou e compensa na próxima.
6. **Ajuste fino manual** (aba Ajustes) para fone bluetooth ou caixa com atraso.

No teste com dois PCs simulados (relógios 3 s diferentes, latências de seek diferentes) a diferença ficou em ~50 ms, estável por 20 s, e caiu para ~24 ms depois de pausar e voltar.

**Por que Spicetify e não a Web API oficial:** desde fevereiro de 2026 apps novos no modo de desenvolvimento da Web API ficam limitados a 5 usuários e o dono precisa ter Premium. A extensão Spicetify controla o próprio cliente do Spotify, então não precisa de app de desenvolvedor nem tem esse limite. Cada pessoa precisa de Spotify Premium (o desktop não deixa escolher música livremente no plano grátis) e do Spicetify instalado.

> Atenção: o Spicetify modifica o cliente do Spotify. É muito usado, mas não é oficial e pode quebrar quando o Spotify atualiza (basta rodar `spicetify backup apply` de novo).

## 1. Subir o servidor

Requisitos: Node 18+.

```bash
cd server
cp .env.example .env      # preencha DB_USER / DB_PASSWORD e confira DB_CLIENT e DB_PORT
npm install
npm start                 # ouve na porta 8787
npm test                  # teste com clientes simulados (não usa o banco)
```

- `DB_CLIENT=mysql2` para MySQL/MariaDB, `DB_CLIENT=pg` para PostgreSQL. As tabelas `jam_rooms` e `jam_plays` são criadas sozinhas.
- Deixe `DB_CLIENT` vazio para rodar só em memória.
- `GET /health` mostra se está no ar.

### Subir na VPS com um comando

Do Windows, na pasta do projeto (precisa de SSH na VPS Debian/Ubuntu):

```powershell
.\deploy\deploy.ps1 -Server minha-vps     # atalho SSH do ~/.ssh/config, login por chave
```

Para não digitar sempre, crie `deploy\deploy.local.ps1` (fica fora do git) com `$env:JAM_SSH_HOST = "minha-vps"`.

Ele empacota `server/` (com o `.env`), envia para `/opt/jam-server` e sobe o container `jam-server` com [server/docker-compose.yml](server/docker-compose.yml). O container fica nas redes `pgnet` (fala com o Postgres pelo nome `postgres`) e `infra_default` (o Nginx Proxy Manager encaminha para `jam-server:8787`), sem publicar porta nenhuma. Rodar de novo atualiza. Logs: `docker logs -f jam-server`.

No Nginx Proxy Manager, crie um Proxy Host: domínio `jam.seudominio.com`, destino `http` / `jam-server` / `8787`, **Websockets Support** ligado e, na aba SSL, certificado Let's Encrypt com Force SSL.

### HTTPS / WSS (necessário para amigos em outras redes)

O Spotify Desktop roda numa página `https://`, então ele pode bloquear `ws://` para um IP externo. `ws://localhost` funciona para teste. Em produção o servidor fica em **`wss://jam.seudominio.com`** (Nginx Proxy Manager com Let's Encrypt), que já é o endereço padrão da extensão.

## 2. Instalar a extensão (cada pessoa da Jam)

**Jeito fácil:** baixe o instalador em `https://jam.seudominio.com/download` (ou pelo link de convite) e clique em **Instalar Jam**. Se não houver Spotify, ele baixa o instalador oficial mais novo (`https://download.scdn.co/SpotifySetup.exe`), confere se a assinatura digital é da Spotify AB e instala; se houver o da Microsoft Store, oferece trocar pelo do site. Depois espera o login, instala o Spicetify, baixa a extensão mais nova do servidor, ativa e aplica. O botão **Reparar** resolve quando a Jam some depois de uma atualização do Spotify.

O instalador é um app Tauri (Rust) em `installer/`. Para compilar: `cd installer && npm install && npm run build` (precisa de Rust e das Build Tools do Visual Studio). Sai em `installer/src-tauri/target/release/jam-instalador.exe`; o `deploy.ps1` publica esse arquivo como `/download`.

**Na mão:**

1. Instale o Spicetify: https://spicetify.app (no Windows, PowerShell: `iwr -useb https://raw.githubusercontent.com/spicetify/cli/main/install.ps1 | iex`).
2. Copie `extension/jam.js` para `%appdata%\spicetify\Extensions\` e a pasta `extension/jam-pc` para `%appdata%\spicetify\CustomApps\`.
3. Rode:
   ```
   spicetify config extensions jam.js
   spicetify config custom_apps jam-pc
   spicetify apply
   ```

## 3. Usar

- A Jam fica numa aba **Jam** na coluna da Fila do Spotify (ao lado de "Fila" e "Tocado recentemente"). O ícone Jam no topo abre essa aba. Se uma atualização do Spotify mudar essa coluna, o ícone abre a página `/jam-pc`.
- **Criar uma Jam** gera um código de 6 letras. **Copiar link de convite** gera `https://jam.seudominio.com/j/CODIGO`: quem abre o link clica em "Abrir no Spotify e entrar" e cai direto na sala.
- **Entrar**: cole o código (ou use o link).
- **Adicionar músicas**: botão direito em uma música, álbum ou playlist → *Adicionar à Jam* ou *Tocar a seguir na Jam*. Também dá para colar um link do Spotify no painel ou adicionar a música que você está ouvindo.
- **Controles**: play, pause, pular, voltar e arrastar a barra do próprio Spotify viram comandos da Jam. Se você clicar em outra música, ela passa a tocar para todo mundo.
- **Pessoas**: mostra quem está online e quanto cada PC está adiantado ou atrasado (verde = até 80 ms).
- **Ajustes**: ajuste fino de atraso, nome, e (anfitrião) se convidados podem controlar.
- Se o anfitrião sair por mais de 1 minuto, outro membro vira anfitrião. Sala vazia some depois de 6 h.

## Versões

- **Extensão:** `const JAM_VERSION` no topo de [extension/jam.js](extension/jam.js) (e o comentário `// VERSION:`). Suba o número a cada mudança e rode o deploy. Quem estiver com a versão velha vê no painel o aviso "Versão nova da Jam" com o botão **Baixar**; o instalador mostra "Atualizar para vX".
- **Instalador:** `version` em [installer/src-tauri/Cargo.toml](installer/src-tauri/Cargo.toml). Depois de `npm run build`, o deploy publica e o instalador velho mostra "instalador vX disponível" no rodapé.
- `GET /version` responde `{"extension":"1.1.0","installer":"1.1.0"}`. A versão aparece também em Ajustes, no fim do painel.

## Assinatura do instalador

Certificado **Certum Open Source Code Signing (nuvem / SimplySign)**. A cada versão do instalador:

1. `cd installer; npm run build`
2. Abra o **SimplySign Desktop** e faça login (código do app SimplySign no celular).
3. `.\deploy\sign.ps1` (acha sozinho o certificado da Certum, assina com SHA-256 e carimbo de tempo `time.certum.pl`)
4. `.\deploy\deploy.ps1` (avisa se o EXE estiver sem assinatura e recusa um assinado com o certificado de teste)

`.\deploy\sign.ps1 -Test` assina com um certificado autoassinado só para conferir o script.

## Estrutura

```
server/
  src/index.js   WebSocket, salas, permissões, manutenção
  src/room.js    regras da sala (fila, play/pause/seek, troca automática de faixa)
  src/db.js      persistência (MySQL ou Postgres via knex)
  test/sim.js    teste de ponta a ponta com clientes simulados
  src/invite.js  página de convite /j/CODIGO
extension/
  jam.js         extensão Spicetify (painel, relógio, correção de sincronia)
  jam-pc/        custom app: página /jam-pc dentro do Spotify (plano B da aba)
installer/
  src-tauri/     instalador (Rust + Tauri): Spicetify, extensão, reparar, entrar por convite
  ui/            tela do instalador
deploy/
  deploy.ps1     publica o servidor (Docker) na VPS
```

## Limitações conhecidas do MVP

- Sem login: quem tem o código entra. O código tem 6 caracteres aleatórios (~1 bilhão de combinações).
- Ler playlist pelo menu usa uma API interna do Spotify (`PlaylistAPI`) que pode mudar de versão para versão; máximo de 100 faixas por vez.
- Músicas indisponíveis no país de alguém não tocam para essa pessoa.
- O Spotify não permite mudar a velocidade de reprodução, então a correção é sempre por "seek" (um pulinho imperceptível quando o erro é pequeno).

## Licença

MIT, veja [LICENSE](LICENSE). Projeto independente, sem ligação com o Spotify.
