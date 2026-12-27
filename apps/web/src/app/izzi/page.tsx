'use client';

import { useEffect, useRef } from 'react';
import api from '@/lib/api';
import { useAppStore } from '@/stores/useAppStore';

interface Session {
  accessToken: string;
  user: { id: string; name: string; email: string };
  defaultWorkspace: { id: string };
}

/**
 * Landing page after the Izzi AI app opened Auto Post: swaps the one-minute handover cookie for a
 * session.
 */
export default function IzziHandoffPage() {
  const login = useAppStore((state) => state.login);
  const started = useRef(false);

  useEffect(() => {
    // The cookie works once, so a second run of this effect must not ask again.
    if (started.current) return;
    started.current = true;
    api
      .post<Session>('/auth/izzi-session')
      .then((session) => {
        login(session.user, session.accessToken, session.defaultWorkspace.id);
        window.location.replace('/dashboard');
      })
      .catch(() => window.location.replace('/login?izzi=expired'));
  }, [login]);

  return (
    <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }}>
      <p role="status">Đang mở Auto Post…</p>
    </main>
  );
}
