import { Platform } from 'react-native';

/** Same tokens as the web dashboard (web/src/app/globals.css): one design system. */
export const colors = {
  brand950: '#052619',
  brand900: '#0a3a27',
  brand800: '#0e5436',
  brand700: '#0f7a4c',
  brand600: '#15905a',
  brand500: '#23a86c',
  brand300: '#8fd4b0',
  brand200: '#c3ead5',
  brand100: '#e2f5ea',
  brand50: '#f2faf6',
  ink: '#13201a',
  muted: '#586a62',
  subtle: '#84948d',
  line: '#e5ece8',
  canvas: '#f3f8f5',
  white: '#ffffff',
  good: '#0aac23',
  goodInk: '#006c10',
  warning: '#fbb315',
  warningInk: '#8a5a00',
  critical: '#dc3c3d',
  criticalInk: '#b42324',
  blue: '#257de0',
  blueSoft: '#e8f1fc',
  orange: '#f47230',
  orangeSoft: '#fdeee6',
  graySoft: '#eef2f0',
  grid: '#e7e7e7',
  axis: '#c2c2c2',
} as const;

export const font = {
  regular: 'PlusJakartaSans_400Regular',
  medium: 'PlusJakartaSans_500Medium',
  semibold: 'PlusJakartaSans_600SemiBold',
  bold: 'PlusJakartaSans_700Bold',
  extrabold: 'PlusJakartaSans_800ExtraBold',
} as const;

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 28 } as const;
export const radius = { sm: 10, md: 16, lg: 24, pill: 999 } as const;

/** Minimum touch target (Apple HIG 44pt; Material 48dp). */
export const TOUCH = 44;

export const shadow = Platform.select({
  ios: { shadowColor: '#0a281c', shadowOpacity: 0.08, shadowRadius: 16, shadowOffset: { width: 0, height: 8 } },
  android: { elevation: 2 },
  default: { boxShadow: '0 1px 2px rgba(10,40,28,0.04), 0 10px 30px -16px rgba(10,40,28,0.18)' },
}) as object;

export const floatShadow = Platform.select({
  ios: { shadowColor: '#0a281c', shadowOpacity: 0.3, shadowRadius: 24, shadowOffset: { width: 0, height: 12 } },
  android: { elevation: 8 },
  default: { boxShadow: '0 12px 40px -12px rgba(10,40,28,0.35)' },
}) as object;
