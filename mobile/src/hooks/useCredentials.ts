import {useCallback, useEffect, useState} from 'react';
import {loadCredentials} from '../services/storage';
import type {Credentials} from '../types';

export interface CredentialsState {
  credentials: Credentials | null;
  loading: boolean;
  refresh: () => Promise<void>;
  setCredentials: (credentials: Credentials | null) => void;
}

/** Loads this device's registration (deviceId + token) from the keychain. */
export function useCredentials(): CredentialsState {
  const [credentials, setCredentials] = useState<Credentials | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setCredentials(await loadCredentials());
    } catch {
      /* storage failure must not crash startup */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return {credentials, loading, refresh, setCredentials};
}
