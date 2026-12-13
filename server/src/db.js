// Persistência simples e neutra de engine (MySQL/MariaDB ou PostgreSQL) via knex.
// O estado em tempo real fica em memória; o banco guarda um snapshot de cada sala
// (para sobreviver a reinícios) e um histórico das músicas tocadas.
const knexLib = require('knex');

let knex = null;

async function init() {
  const client = (process.env.DB_CLIENT || '').trim();
  if (!client) {
    console.warn('[db] DB_CLIENT vazio: rodando só em memória (salas somem ao reiniciar).');
    return false;
  }
  const ssl = String(process.env.DB_SSL || 'false') === 'true' ? { rejectUnauthorized: false } : undefined;
  knex = knexLib({
    client,
    connection: {
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT) || (client === 'pg' ? 5432 : 3306),
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      ssl,
    },
    pool: { min: 0, max: 5 },
  });

  if (!(await knex.schema.hasTable('jam_rooms'))) {
    await knex.schema.createTable('jam_rooms', (t) => {
      t.string('code', 12).primary();
      t.string('host_uid', 64).notNullable();
      t.text('state', 'longtext').notNullable();
      t.bigInteger('updated_at').notNullable();
    });
    console.log('[db] tabela jam_rooms criada');
  }
  if (!(await knex.schema.hasTable('jam_plays'))) {
    await knex.schema.createTable('jam_plays', (t) => {
      t.increments('id').primary();
      t.string('room_code', 12).notNullable().index();
      t.string('uri', 128).notNullable();
      t.string('name', 512);
      t.string('artists', 512);
      t.string('added_by', 128);
      t.bigInteger('played_at').notNullable();
    });
    console.log('[db] tabela jam_plays criada');
  }
  if (!(await knex.schema.hasTable('jam_messages'))) {
    await knex.schema.createTable('jam_messages', (t) => {
      t.increments('id').primary();
      t.string('room_code', 12).notNullable().index();
      t.string('msg_id', 24).notNullable();
      t.string('uid', 64).notNullable();
      t.string('name', 64);
      t.text('text').notNullable();
      t.bigInteger('created_at').notNullable();
    });
    console.log('[db] tabela jam_messages criada');
  }
  if (!(await knex.schema.hasTable('jam_users'))) {
    await knex.schema.createTable('jam_users', (t) => {
      t.string('uid', 32).primary();
      t.string('username', 32).notNullable();
      t.string('username_lc', 32).notNullable().unique();
      t.string('pass_hash', 255).notNullable();
      t.text('avatar'); // JSON { key, type, v } ou null
      t.bigInteger('created_at').notNullable();
    });
    console.log('[db] tabela jam_users criada');
  }
  if (!(await knex.schema.hasTable('jam_sessions'))) {
    await knex.schema.createTable('jam_sessions', (t) => {
      t.string('token_hash', 64).primary(); // sha256 do token: o token em si nunca fica no banco
      t.string('user_uid', 32).notNullable().index();
      t.bigInteger('created_at').notNullable();
    });
    console.log('[db] tabela jam_sessions criada');
  }
  if (!(await knex.schema.hasTable('jam_artist_cache'))) {
    await knex.schema.createTable('jam_artist_cache', (t) => {
      t.string('name_key', 160).primary(); // nome do artista normalizado
      t.text('data').notNullable(); // JSON { genres, similar, at }
      t.bigInteger('fetched_at').notNullable();
    });
    console.log('[db] tabela jam_artist_cache criada');
  }
  // Conta de desenvolvimento (vê o Jam Sync Lab). Liga direto no banco: UPDATE jam_users SET is_dev = true WHERE username_lc = '...'
  if (!(await knex.schema.hasColumn('jam_users', 'is_dev'))) {
    await knex.schema.alterTable('jam_users', (t) => t.boolean('is_dev').notNullable().defaultTo(false));
    console.log('[db] coluna jam_users.is_dev criada');
  }
  console.log(`[db] conectado (${client}) em ${process.env.DB_HOST}/${process.env.DB_NAME}`);
  return true;
}

async function saveRoom(code, hostUid, state) {
  if (!knex) return;
  const row = { code, host_uid: hostUid, state: JSON.stringify(state), updated_at: Date.now() };
  const exists = await knex('jam_rooms').where({ code }).first('code');
  if (exists) await knex('jam_rooms').where({ code }).update(row);
  else await knex('jam_rooms').insert(row);
}

// Jams salvas voltam sempre; as comuns só se mexeram nas últimas `maxAgeMs`.
async function loadRooms(maxAgeMs) {
  if (!knex) return [];
  const rows = await knex('jam_rooms');
  const out = [];
  for (const r of rows) {
    let state = null;
    try {
      state = JSON.parse(r.state);
    } catch {}
    const saved = state && state.saved && state.saved.ownerUid;
    if (saved || Number(r.updated_at) > Date.now() - maxAgeMs) out.push({ code: r.code, hostUid: r.host_uid, state });
  }
  return out;
}

async function saveMessage(code, m) {
  if (!knex) return;
  await knex('jam_messages').insert({ room_code: code, msg_id: m.id, uid: m.uid, name: m.name, text: m.text, created_at: m.at });
}

async function loadMessages(code, limit = 100) {
  if (!knex) return [];
  const rows = await knex('jam_messages').where({ room_code: code }).orderBy('id', 'desc').limit(limit);
  return rows.reverse().map((r) => ({ id: r.msg_id, uid: r.uid, name: r.name, text: r.text, at: Number(r.created_at) }));
}

async function deleteMessages(code) {
  if (!knex) return;
  await knex('jam_messages').where({ room_code: code }).del();
}

async function deleteRoom(code) {
  if (!knex) return;
  await knex('jam_rooms').where({ code }).del();
}

async function logPlay(code, item) {
  if (!knex || !item) return;
  await knex('jam_plays').insert({
    room_code: code,
    uri: item.uri,
    name: (item.name || '').slice(0, 500),
    artists: (item.artists || '').slice(0, 500),
    added_by: (item.addedBy || '').slice(0, 120),
    played_at: Date.now(),
  });
}

// ---------- contas ----------
async function loadUsers() {
  if (!knex) return [];
  const rows = await knex('jam_users');
  return rows.map((r) => {
    let avatar = null;
    try {
      avatar = r.avatar ? JSON.parse(r.avatar) : null;
    } catch {}
    return { uid: r.uid, username: r.username, passHash: r.pass_hash, avatar, createdAt: Number(r.created_at), isDev: !!r.is_dev };
  });
}

async function insertUser(u) {
  if (!knex) return;
  await knex('jam_users').insert({
    uid: u.uid,
    username: u.username,
    username_lc: u.username.toLowerCase(),
    pass_hash: u.passHash,
    avatar: u.avatar ? JSON.stringify(u.avatar) : null,
    created_at: u.createdAt,
  });
}

async function updateUserPassword(uid, passHash) {
  if (!knex) return;
  await knex('jam_users').where({ uid }).update({ pass_hash: passHash });
}

async function deleteUserSessions(uid) {
  if (!knex) return;
  await knex('jam_sessions').where({ user_uid: uid }).del();
}

async function updateUserAvatar(uid, avatar) {
  if (!knex) return;
  await knex('jam_users').where({ uid }).update({ avatar: avatar ? JSON.stringify(avatar) : null });
}

// ---------- cache de gêneros e artistas parecidos (Jam Match) ----------
async function loadArtistInfo() {
  if (!knex) return [];
  const rows = await knex('jam_artist_cache');
  const out = [];
  for (const r of rows) {
    try {
      out.push({ key: r.name_key, data: JSON.parse(r.data) });
    } catch {}
  }
  return out;
}

async function saveArtistInfo(key, data) {
  if (!knex) return;
  const row = { name_key: key.slice(0, 160), data: JSON.stringify(data), fetched_at: Date.now() };
  const exists = await knex('jam_artist_cache').where({ name_key: row.name_key }).first('name_key');
  if (exists) await knex('jam_artist_cache').where({ name_key: row.name_key }).update(row);
  else await knex('jam_artist_cache').insert(row);
}

// Só os uids marcados como desenvolvimento (relido a cada minuto: mudar no banco vale sem deploy).
async function loadDevUids() {
  if (!knex) return null;
  const rows = await knex('jam_users').where({ is_dev: true }).select('uid');
  return new Set(rows.map((r) => r.uid));
}

async function loadSessions(maxAgeMs) {
  if (!knex) return [];
  await knex('jam_sessions').where('created_at', '<', Date.now() - maxAgeMs).del();
  const rows = await knex('jam_sessions');
  return rows.map((r) => ({ tokenHash: r.token_hash, userUid: r.user_uid, createdAt: Number(r.created_at) }));
}

async function insertSession(s) {
  if (!knex) return;
  await knex('jam_sessions').insert({ token_hash: s.tokenHash, user_uid: s.userUid, created_at: s.createdAt });
}

async function deleteSession(tokenHash) {
  if (!knex) return;
  await knex('jam_sessions').where({ token_hash: tokenHash }).del();
}

module.exports = {
  init,
  saveRoom,
  loadRooms,
  deleteRoom,
  logPlay,
  saveMessage,
  loadMessages,
  deleteMessages,
  loadUsers,
  insertUser,
  updateUserPassword,
  deleteUserSessions,
  updateUserAvatar,
  loadSessions,
  loadDevUids,
  loadArtistInfo,
  saveArtistInfo,
  insertSession,
  deleteSession,
};
