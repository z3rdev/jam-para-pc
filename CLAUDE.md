# Instruções para agentes

Leia **[MEMORIA.md](MEMORIA.md)** antes de qualquer mudança: arquitetura, protocolo, modelo de sincronia, como testar e publicar, regras de trabalho com o dono do projeto e armadilhas conhecidas.

Resumo das regras:
- Responda em português (BR); interface, commits e comentários também em português.
- Nunca faça `git push` sem um "sim" explícito do dono, a cada vez.
- Nunca digite senhas nem versione `server/.env` ou `deploy/deploy.local.ps1`.
- Mudou a extensão? Suba `JAM_VERSION` e `// VERSION:` em `extension/jam.js`.
- Mudou regra de sala? Acrescente um caso em `server/test/sim.js` e rode `cd server; npm test`.
- Ao terminar, atualize a seção "Estado atual" e o que mudou na MEMORIA.md.
