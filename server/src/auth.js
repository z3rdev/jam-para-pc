// Identidade sem conta: cada PC guarda uma chave secreta aleatória (só ele conhece) e o uid
// público é derivado dela. O servidor nunca aceita um uid escolhido pelo cliente: quem não tem
// a chave não consegue se passar por outra pessoa, mesmo vendo o uid dela na lista da Jam.
const crypto = require('crypto');

const KEY_RE = /^[A-Za-z0-9_-]{32,128}$/;
const UID_RE = /^[A-Za-z0-9_-]{8,64}$/; // uid antigo (antes da 1.7.0), só para migrar Jams salvas

function uidFromKey(key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) return null;
  return 'u' + crypto.createHash('sha256').update('jam-uid:' + key).digest('base64url').slice(0, 24);
}

const DERIVED_RE = /^u[A-Za-z0-9_-]{24}$/;

function legacyUid(v) {
  return typeof v === 'string' && UID_RE.test(v) && !DERIVED_RE.test(v) ? v : null;
}

module.exports = { uidFromKey, legacyUid };
