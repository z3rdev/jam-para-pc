// Contas (opcionais): usuário e senha. Quem tem conta leva as Jams salvas para qualquer PC,
// tem nome fixo e único (ninguém usa o nome dela numa Jam) e pode ter foto de perfil.
//
// Usuários e sessões ficam em memória (carregados do banco ao subir) e cada mudança é gravada no
// banco. Assim toda consulta é síncrona, como o resto do servidor. Serve bem até milhares de contas.
const crypto = require('crypto');
const db = require('./db');
const storage = require('./storage');

const USER_RE = /^[A-Za-z0-9_.]{3,20}$/;
const SESSION_MAX_MS = 365 * 24 * 60 * 60 * 1000; // sessão vale 1 ano
const SCRYPT = { N: 16384, r: 8, p: 1 };
const AVATAR_MAX = 40 * 1024; // a extensão reduz a foto para 160x160 antes de mandar

const byUid = new Map(); // uid -> user
const byName = new Map(); // username minúsculo -> user
const sessions = new Map(); // sha256(token) -> { userUid, createdAt }

async function init() {
  for (const u of await db.loadUsers()) add(u);
  for (const s of await db.loadSessions(SESSION_MAX_MS)) sessions.set(s.tokenHash, s);
  if (byUid.size) console.log(`[contas] ${byUid.size} conta(s), ${sessions.size} sessão(ões)`);
}

function add(u) {
  byUid.set(u.uid, u);
  byName.set(u.username.toLowerCase(), u);
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, SCRYPT, (err, key) => {
      if (err) return reject(err);
      resolve(`scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`);
    });
  });
}

function checkPassword(password, stored) {
  return new Promise((resolve) => {
    const [alg, N, r, p, salt, hash] = String(stored || '').split('$');
    if (alg !== 'scrypt') return resolve(false);
    const want = Buffer.from(hash, 'base64');
    crypto.scrypt(password, Buffer.from(salt, 'base64'), want.length, { N: +N, r: +r, p: +p }, (err, key) => {
      resolve(!err && key.length === want.length && crypto.timingSafeEqual(key, want));
    });
  });
}

// Senha falsa para gastar o mesmo tempo quando o usuário não existe (não entrega quem tem conta).
let dummyHash = null;
hashPassword('senha-que-ninguem-usa').then((h) => (dummyHash = h));

function validUsername(v) {
  return typeof v === 'string' && USER_RE.test(v) && !/^[._]|[._]$/.test(v);
}
function validPassword(v) {
  return typeof v === 'string' && v.length >= 8 && v.length <= 200;
}

async function newSession(user) {
  const token = crypto.randomBytes(32).toString('base64url');
  const s = { tokenHash: sha(token), userUid: user.uid, createdAt: Date.now() };
  sessions.set(s.tokenHash, s);
  await db.insertSession(s);
  return token;
}

// Erros devolvidos como { error, code } para o index.js mandar ao cliente.
async function register(username, password) {
  if (!validUsername(username)) return { code: 'invalid', error: 'Usuário: 3 a 20 letras, números, ponto ou _ (sem acento nem espaço).' };
  if (!validPassword(password)) return { code: 'invalid', error: 'A senha precisa de pelo menos 8 caracteres.' };
  if (byName.has(username.toLowerCase())) return { code: 'taken', error: 'Esse nome de usuário já tem dono. Escolha outro.' };
  const user = {
    uid: 'a' + crypto.randomBytes(18).toString('base64url'),
    username,
    passHash: await hashPassword(password),
    avatar: null,
    createdAt: Date.now(),
    isDev: false,
  };
  if (byName.has(username.toLowerCase())) return { code: 'taken', error: 'Esse nome de usuário já tem dono. Escolha outro.' };
  add(user);
  try {
    await db.insertUser(user);
  } catch (e) {
    byUid.delete(user.uid);
    byName.delete(username.toLowerCase());
    throw e;
  }
  return { user, token: await newSession(user) };
}

async function login(username, password) {
  const user = typeof username === 'string' ? byName.get(username.toLowerCase()) : null;
  const ok = await checkPassword(String(password || ''), user ? user.passHash : dummyHash);
  if (!user || !ok) return { code: 'badlogin', error: 'Usuário ou senha incorretos.' };
  return { user, token: await newSession(user) };
}

// Senha esquecida (não há e-mail): o dono do servidor troca pelo comando src/nova-senha.js.
// Derruba as sessões abertas dessa conta: os PCs entram de novo com a senha nova.
async function resetPassword(username, password) {
  const user = typeof username === 'string' ? byName.get(username.toLowerCase()) : null;
  if (!user) return { code: 'notfound', error: 'Não existe conta com esse usuário.' };
  if (!validPassword(password)) return { code: 'invalid', error: 'A senha precisa de pelo menos 8 caracteres.' };
  const passHash = await hashPassword(password);
  await db.updateUserPassword(user.uid, passHash);
  await db.deleteUserSessions(user.uid);
  user.passHash = passHash;
  for (const [h, s] of sessions) if (s.userUid === user.uid) sessions.delete(h);
  return { user };
}

function userFromToken(token) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
  const s = sessions.get(sha(token));
  if (!s || Date.now() - s.createdAt > SESSION_MAX_MS) return null;
  return byUid.get(s.userUid) || null;
}

async function logout(token) {
  if (typeof token !== 'string') return;
  const h = sha(token);
  sessions.delete(h);
  await db.deleteSession(h);
}

// Algum convidado sem conta usando o nome de uma conta? Ganha "(convidado)" no fim.
function guestName(name) {
  const n = String(name || '').trim();
  return byName.has(n.toLowerCase()) ? `${n.slice(0, 28)} (convidado)` : n;
}

function imageType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ['image/jpeg', 'jpg'];
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return ['image/png', 'png'];
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return ['image/webp', 'webp'];
  return null;
}

// data = base64 da imagem já reduzida pela extensão; null apaga a foto.
async function setAvatar(user, data) {
  const old = user.avatar;
  if (data == null) {
    user.avatar = null;
  } else {
    if (typeof data !== 'string' || data.length > Math.ceil(AVATAR_MAX / 3) * 4 + 4) return { code: 'invalid', error: 'Foto grande demais.' };
    const buf = Buffer.from(data, 'base64');
    const type = imageType(buf);
    if (!type || buf.length > AVATAR_MAX) return { code: 'invalid', error: 'Use uma foto JPG, PNG ou WebP.' };
    const v = crypto.randomBytes(4).toString('hex');
    const key = `avatars/${user.uid}/${v}.${type[1]}`;
    await storage.put(key, buf, type[0]);
    user.avatar = { key, type: type[0], v };
  }
  await db.updateUserAvatar(user.uid, user.avatar);
  if (old && old.key) storage.remove(old.key).catch(() => {});
  return { user };
}

const publicUser = (u) => (u ? { uid: u.uid, username: u.username, av: u.avatar ? u.avatar.v : null, ...(u.isDev ? { dev: true } : {}) } : null);

// Relê do banco quem é conta de desenvolvimento. Devolve as contas que mudaram (para avisar quem está conectado).
async function refreshDevs() {
  const devs = await db.loadDevUids();
  if (!devs) return [];
  const changed = [];
  for (const u of byUid.values()) {
    const on = devs.has(u.uid);
    if (!!u.isDev !== on) {
      u.isDev = on;
      changed.push(u);
    }
  }
  return changed;
}
// Só para os testes (sem banco): marca uma conta como desenvolvimento.
function setDevForTest(uid, on) {
  const u = byUid.get(uid);
  if (u) u.isDev = !!on;
}
const byUidGet = (uid) => byUid.get(uid) || null;

module.exports = { init, register, login, logout, resetPassword, userFromToken, guestName, setAvatar, publicUser, byUid: byUidGet, validUsername, refreshDevs, setDevForTest };
