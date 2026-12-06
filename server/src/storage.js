// Fotos de perfil: MinIO/S3 quando S3_* está no .env; sem isso, em memória (testes, desenvolvimento).
const Minio = require('minio');

let client = null;
let bucket = '';
const mem = new Map(); // key -> { buf, type }

function init() {
  const ep = (process.env.S3_ENDPOINT || '').trim();
  if (!ep || !process.env.S3_ACCESS_KEY || !process.env.S3_SECRET_KEY) {
    console.warn('[fotos] S3_* vazio: fotos de perfil só em memória.');
    return false;
  }
  const u = new URL(ep);
  client = new Minio.Client({
    endPoint: u.hostname,
    port: u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80,
    useSSL: u.protocol === 'https:',
    accessKey: process.env.S3_ACCESS_KEY,
    secretKey: process.env.S3_SECRET_KEY,
    pathStyle: true,
  });
  bucket = (process.env.S3_BUCKET || 'spotify-jam').trim();
  console.log(`[fotos] MinIO em ${u.hostname}/${bucket}`);
  return true;
}

async function put(key, buf, type) {
  if (!client) return void mem.set(key, { buf, type });
  await client.putObject(bucket, key, buf, buf.length, { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000' });
}

// Devolve um stream legível (ou um Buffer, em memória), ou null se não existir.
async function get(key) {
  if (!client) return mem.has(key) ? mem.get(key).buf : null;
  try {
    return await client.getObject(bucket, key);
  } catch (e) {
    if (e && (e.code === 'NoSuchKey' || e.code === 'NotFound')) return null;
    throw e;
  }
}

async function remove(key) {
  if (!client) return void mem.delete(key);
  await client.removeObject(bucket, key).catch(() => {});
}

module.exports = { init, put, get, remove };
