// Troca a senha de uma conta (a Jam não tem e-mail, então "esqueci a senha" passa pelo dono do servidor).
// Na VPS:
//   docker exec -it jam-server node src/nova-senha.js NOME_DE_USUARIO
//   docker restart jam-server
// Pede a senha nova duas vezes sem mostrar na tela, grava no banco e derruba as sessões abertas da conta.
// O restart faz o servidor que está rodando recarregar as contas do banco.
require('dotenv').config();
const readline = require('readline');
const db = require('./db');
const accounts = require('./accounts');

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = (s) => (muted ? write(s.includes('\n') ? '\n' : '') : write(s));
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}

(async () => {
  const username = process.argv[2];
  if (!username) {
    console.error('Uso: node src/nova-senha.js NOME_DE_USUARIO');
    process.exit(2);
  }
  if (!(await db.init())) {
    console.error('Sem banco (DB_CLIENT vazio): as contas só existem na memória do servidor.');
    process.exit(1);
  }
  await accounts.init();
  const a = await ask(`Senha nova para ${username}: `);
  const b = await ask('Repita a senha nova: ');
  if (a !== b) {
    console.error('As duas senhas não são iguais. Nada mudou.');
    process.exit(1);
  }
  const r = await accounts.resetPassword(username, a);
  if (r.error) {
    console.error(r.error + ' Nada mudou.');
    process.exit(1);
  }
  console.log(`Senha de ${r.user.username} trocada. Agora rode: docker restart jam-server`);
  process.exit(0);
})().catch((e) => {
  console.error('Erro:', (e && e.message) || e);
  process.exit(1);
});
