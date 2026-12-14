// Public, pseudonymous handle derived from a Firebase UID: "user_" + the first
// 8 hex chars of SHA-256(uid). Shown on comments instead of a username, and
// used as the default avatar seed for users who never picked one, so the
// navbar, profile and comments all show the same face without ever sending
// the raw UID to other visitors.
//
// Must match apps/api/src/lib/public-handle.js exactly.

const cache = new Map<string, string>();

export async function computePublicHandle(uid: string): Promise<string | null> {
  if (!uid) return null;
  const hit = cache.get(uid);
  if (hit) return hit;
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(uid));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const handle = `user_${hex.slice(0, 8)}`;
  cache.set(uid, handle);
  return handle;
}
