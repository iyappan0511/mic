import {useEffect, useState} from 'react';
import {loadAuthSession} from '../services/storage';
import type {AuthSession} from '../types';

export interface AuthSessionState {
  session: AuthSession | null;
  loading: boolean;
  setSession: (session: AuthSession | null) => void;
  refresh: () => Promise<void>;
}

/** Receiver app: loads the stored Super Admin / Sub Receiver session. */
export function useAuthSession(): AuthSessionState {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    setLoading(true);
    try {
      setSession(await loadAuthSession());
    } catch {
      /* storage failure must not crash startup */
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {session, loading, setSession, refresh};
}
