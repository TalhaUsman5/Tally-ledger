import * as LocalAuthentication from 'expo-local-authentication';
import { Platform } from 'react-native';
import { secureStorage } from './secure-storage';

const PREF = 'tally.biometricForWithdrawals';

export const biometricPref = {
  async get(): Promise<boolean> {
    return (await secureStorage.get(PREF)) !== 'off';
  },
  async set(on: boolean): Promise<void> {
    await secureStorage.set(PREF, on ? 'on' : 'off');
  },
};

export async function biometricsAvailable(): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  return (await LocalAuthentication.hasHardwareAsync()) && (await LocalAuthentication.isEnrolledAsync());
}

/**
 * Asks for Face ID / fingerprint (falling back to the device passcode) before
 * money leaves. A stolen unlocked phone with a signed-in app still can't
 * withdraw. Returns true when the user confirmed or the check doesn't apply.
 */
export async function confirmWithBiometrics(promptMessage: string): Promise<boolean> {
  if (!(await biometricPref.get()) || !(await biometricsAvailable())) return true;
  const result = await LocalAuthentication.authenticateAsync({ promptMessage, cancelLabel: 'Cancel' });
  return result.success;
}
