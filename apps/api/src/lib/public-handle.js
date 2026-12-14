// Public, pseudonymous handle for a user, derived from their Firebase UID.
//
// The raw UID is never shown publicly (it keys data points, referrals and the
// admin allowlist). Instead we show the first 8 hex chars of SHA-256(uid),
// e.g. "user_3f9a2c1b". It is stable for the life of the account and cannot
// be reversed to the UID.
//
// The same handle seeds the default avatar for users who never picked one, so
// comments, navbar and profile all show the same face. The web app computes
// it identically in apps/web-next/src/lib/publicHandle.ts: keep them in sync.
const crypto = require('crypto');

function publicHandle(uid) {
  if (!uid) return null;
  const hex = crypto.createHash('sha256').update(String(uid)).digest('hex');
  return `user_${hex.slice(0, 8)}`;
}

module.exports = { publicHandle };
