import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications';
import { router } from 'expo-router';
import { Platform } from 'react-native';
import { api } from './api';
import { EAS_PROJECT_ID } from './config';

let pushToken: string | null = null;
export const currentPushToken = () => pushToken;

// Show money notifications even while the app is open.
Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: true }),
});

export type PushSetup =
  | { ok: true }
  | { ok: false; reason: 'web' | 'simulator' | 'denied' | 'no_project' | 'error'; message: string };

/**
 * Asks permission, gets this install's Expo push token and registers it with
 * the API. Every failure is explained, never thrown: notifications are a
 * nice-to-have, and the in-app feed works without them.
 */
export async function registerForPush(): Promise<PushSetup> {
  if (Platform.OS === 'web') return { ok: false, reason: 'web', message: 'Push notifications need the phone app.' };
  if (!Device.isDevice) return { ok: false, reason: 'simulator', message: 'Push notifications need a real device.' };
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('money', {
      name: 'Money movements',
      importance: AndroidImportance.HIGH,
      lightColor: '#0f7a4c',
    });
  }
  let { status } = await Notifications.getPermissionsAsync();
  if (status !== 'granted') status = (await Notifications.requestPermissionsAsync()).status;
  if (status !== 'granted') return { ok: false, reason: 'denied', message: 'Notifications are off. You can turn them on in Settings.' };
  if (!EAS_PROJECT_ID) {
    return { ok: false, reason: 'no_project', message: 'Run "npx eas-cli init" once to link an Expo project, then restart the app.' };
  }
  try {
    const { data } = await Notifications.getExpoPushTokenAsync({ projectId: EAS_PROJECT_ID });
    pushToken = data;
    await api.post('/v1/me/devices', { token: data, platform: Platform.OS === 'ios' ? 'ios' : 'android' });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: 'error', message: (err as Error).message };
  }
}

export async function unregisterPush(): Promise<void> {
  if (!pushToken) return;
  const token = pushToken;
  pushToken = null;
  await api.del('/v1/me/devices', { token, platform: Platform.OS === 'ios' ? 'ios' : 'android' }).catch(() => undefined);
}

const SCREENS: Record<string, string> = { home: '/', payouts: '/payouts', activity: '/activity', withdrawals: '/withdrawals' };

/** Tapping a notification opens the screen it is about. */
export function listenForNotificationTaps(): () => void {
  if (Platform.OS === 'web') return () => undefined;
  const sub = Notifications.addNotificationResponseReceivedListener((response) => {
    const screen = (response.notification.request.content.data as { screen?: string } | undefined)?.screen;
    if (screen && SCREENS[screen]) router.push(SCREENS[screen] as never);
  });
  return () => sub.remove();
}
