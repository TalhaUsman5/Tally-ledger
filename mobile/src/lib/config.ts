import Constants from 'expo-constants';
import { Platform } from 'react-native';

/**
 * Where the ledger API lives. EXPO_PUBLIC_API_URL wins. Otherwise, in
 * development, use the machine running the Expo dev server: the phone already
 * reaches it over Wi-Fi, and the API runs beside it on port 3000.
 */
function resolveApiUrl(): string {
  const explicit = process.env.EXPO_PUBLIC_API_URL;
  if (explicit) return explicit.replace(/\/$/, '');
  if (Platform.OS === 'web' && typeof window !== 'undefined') return `${window.location.protocol}//${window.location.hostname}:3000`;
  const host = Constants.expoConfig?.hostUri?.split(':')[0];
  return `http://${host ?? 'localhost'}:3000`;
}

export const API_URL = resolveApiUrl();

/** EAS project id, needed for Expo push tokens (set by `eas init`). */
export const EAS_PROJECT_ID: string | undefined =
  (Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined)?.eas?.projectId ?? Constants.easConfig?.projectId;
