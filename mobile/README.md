# Tally for vendors (Expo app)

The vendor app for the [idempotent ledger](../README.md): what you can withdraw,
what is still in the refund window and when it releases, every sale and payout,
withdrawals to your bank and currency conversion. Expo SDK 58, Expo Router,
TypeScript.

| | | |
|---|---|---|
| ![Sign in](../docs/screenshots/mobile/sign-in.png) | ![Home](../docs/screenshots/mobile/home.png) | ![Payouts](../docs/screenshots/mobile/payouts.png) |

## Try it on your phone (free)

You need the API running on your computer and the free **Expo Go** app on your
phone (App Store or Play Store). Phone and computer must be on the same Wi-Fi.

```bash
# project root: API with demo data
npm run db:up && npm run db:migrate && npm run db:seed-demo && npm run dev

# this folder
npm install
npx expo start          # scan the QR code: Camera app on iPhone, Expo Go on Android
```

Sign in with a demo store (one tap on the sign-in screen), or with
`adire-atelier@tally.demo` / `tally-demo-2026`.

The app finds the API at the same computer as the dev server, on port 3000.
If it can't connect:

- **Windows Firewall:** allow Node.js on private networks (Windows asks the first
  time the API starts; otherwise add an inbound rule for port 3000).
- **Wrong network adapter:** if `expo start` shows an address your phone can't
  reach (VPN adapters often win), set the right one:
  `EXPO_PUBLIC_API_URL=http://192.168.x.x:3000 npx expo start`.
- **Different networks:** `npx expo start --tunnel` tunnels the app bundle;
  the API then needs a tunnel of its own (for example `cloudflared tunnel --url
  http://localhost:3000`) passed in `EXPO_PUBLIC_API_URL`.

You can also open it in a browser with `npx expo start --web` (port 8081; the
API's CORS allows that origin in development).

## What works where

| Feature | Expo Go | Development build | Web preview |
|---|---|---|---|
| Everything money-related, sign-in, activity, payouts, convert | ✓ | ✓ | ✓ |
| Fingerprint / Face ID before withdrawing | Android fingerprint ✓, iOS Face ID ✗ | ✓ | ✗ |
| Push notifications | ✗ (needs a dev build) | ✓ after `eas init` | ✗ |
| OTA updates | n/a | ✓ (preview/production builds) | n/a |

The app says so on the Profile screen instead of failing silently.

## Development build, push notifications and OTA

These need a free Expo account (`npx eas-cli login`).

```bash
npx eas-cli init                      # links the project, writes the projectId push tokens need
npx eas-cli update:configure          # adds the updates URL to app.json
npx eas-cli build --profile development --platform android   # installable APK with the dev client
```

Install the APK on an Android phone, run `npx expo start --dev-client`, sign in,
and allow notifications. Sales settling, payouts releasing and withdrawals
landing then arrive as push notifications (set `PUSH_MODE=expo` on the API, the
default). Standalone iPhone builds need an Apple Developer account ($99/year);
Expo Go on an iPhone covers everything except Face ID and push.

`eas.json` has three profiles: `development` (dev client, internal APK),
`preview` (internal APK on the `preview` update channel) and `production`.
`runtimeVersion` follows the app version, so an OTA update only reaches binaries
built from the same native code; bump `version` in `app.json` when adding
native modules. CI publishes the `preview` channel on every push to `main` once
the `EXPO_TOKEN` secret is set ([workflow](../.github/workflows/mobile-update.yml)).

Preview and production builds block plain `http://`, so point them at an HTTPS
API with `EXPO_PUBLIC_API_URL` (set it in the build profile's `env`).

## How it's built

- **Sign-in:** `POST /v1/auth/login` returns a 15-minute access token and a refresh
  token. Both live in SecureStore (Keychain / Keystore, this device only).
  Requests refresh 30 seconds before expiry and share one in-flight refresh
  ([src/lib/api.ts](src/lib/api.ts)). Sign-out revokes the refresh token and the
  push token on the server.
- **Money moves once** ([src/lib/idempotency.ts](src/lib/idempotency.ts)): a withdrawal
  or conversion gets an `Idempotency-Key` on first submit and keeps it while the
  outcome is unknown (network error, 5xx, request still in progress, rate
  limited), so a retry on a bad connection can't pay out twice. A definite answer,
  or changing the amount, starts a new key.
- **Data:** TanStack Query; balances and activity are invalidated after every money
  movement, and withdrawals poll only while one is in flight.
- **Exact money:** amounts are integer minor units in `bigint`, formatted by
  [src/lib/money.ts](src/lib/money.ts) rather than `Intl` (Hermes' `Intl` varies by
  platform).
- **Design system:** [src/lib/theme.ts](src/lib/theme.ts) shares its colour tokens with
  the web dashboard; [src/ui](src/ui/index.tsx) has the components (44 pt touch
  targets, status shown as icon plus label, haptics on primary actions).

## Checks

```bash
npx expo lint
npx tsc --noEmit
npx expo-doctor
npx expo export --platform android   # proves the native bundle compiles
```
