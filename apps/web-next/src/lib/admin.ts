'use client';

import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';

// Master admin Firebase UID(s). Keep in sync with FALLBACK_ADMIN_IDS in
// apps/api/src/lib/admin-auth.js. This only decides what UI to show; every
// admin action is re-checked server-side.
export const ADMIN_USER_IDS = ['zXOyHmGl7HStyAqEdLsgXLA5inS2'];

// True when the signed-in user is on the allowlist or carries the Firebase
// `admin` custom claim (the same two checks the API makes).
export function useIsAdmin(user: User | null | undefined): boolean {
  const uid = user?.uid ?? null;
  const listed = Boolean(uid && ADMIN_USER_IDS.includes(uid));
  const [claim, setClaim] = useState<{ uid: string; admin: boolean } | null>(null);

  useEffect(() => {
    if (!user || listed) return;
    let cancelled = false;
    user
      .getIdTokenResult()
      .then((r) => {
        if (!cancelled) setClaim({ uid: user.uid, admin: r.claims.admin === true });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user, listed]);

  if (listed) return true;
  return Boolean(uid && claim?.uid === uid && claim.admin);
}
