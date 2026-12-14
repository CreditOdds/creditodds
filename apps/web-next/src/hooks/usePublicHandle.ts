'use client';

import { useEffect, useState } from 'react';
import { computePublicHandle } from '@/lib/publicHandle';

// The signed-in user's public handle (see lib/publicHandle.ts), or null while
// signed out or still hashing.
export function usePublicHandle(uid: string | null | undefined): string | null {
  const [handle, setHandle] = useState<{ uid: string; handle: string | null } | null>(null);

  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    computePublicHandle(uid)
      .then((h) => {
        if (!cancelled) setHandle({ uid, handle: h });
      })
      .catch(() => {
        if (!cancelled) setHandle({ uid, handle: null });
      });
    return () => {
      cancelled = true;
    };
  }, [uid]);

  return uid && handle?.uid === uid ? handle.handle : null;
}
