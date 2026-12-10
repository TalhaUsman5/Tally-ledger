import { useQueryClient } from '@tanstack/react-query';
import * as Device from 'expo-device';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Platform } from 'react-native';
import { api, session } from './api';
import { currentPushToken, unregisterPush } from './notifications';

type Status = 'loading' | 'signedOut' | 'signedIn';

interface AuthValue {
  status: Status;
  signIn(email: string, password: string): Promise<void>;
  signOut(): Promise<void>;
  /** Set when the server ended the session (e.g. refresh token reuse). */
  notice: string | null;
}

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [notice, setNotice] = useState<string | null>(null);
  const queryClient = useQueryClient();

  useEffect(() => {
    session.load().then((has) => setStatus(has ? 'signedIn' : 'signedOut'));
    session.onEnded(() => {
      queryClient.clear();
      setNotice('Your session ended. Please sign in again.');
      setStatus('signedOut');
    });
    return () => session.onEnded(null);
  }, [queryClient]);

  const signIn = useCallback(async (email: string, password: string) => {
    const device = [Device.modelName ?? Platform.OS, Device.osName, Device.osVersion].filter(Boolean).join(' · ');
    const tokens = await api.login(email, password, device);
    await session.save(tokens);
    setNotice(null);
    setStatus('signedIn');
  }, []);

  const signOut = useCallback(async () => {
    const refreshToken = session.refreshToken;
    const pushToken = currentPushToken();
    // Best effort: the local sign-out happens even if the server is unreachable.
    await Promise.allSettled([refreshToken ? api.logout(refreshToken, pushToken ?? undefined) : null, unregisterPush()]);
    await session.clear();
    queryClient.clear();
    setStatus('signedOut');
  }, [queryClient]);

  const value = useMemo(() => ({ status, signIn, signOut, notice }), [status, signIn, signOut, notice]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}
