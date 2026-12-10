# Tally: vendor dashboard

Next.js 16 front end for the [Idempotent Ledger](../README.md). Vendors see what they can withdraw, what is still in the refund window, where each sale went and where each withdrawal is.

```bash
cp .env.example .env.local   # LEDGER_API_URL, LEDGER_API_KEY, LEDGER_DEV_TOOLS, LEDGER_DEMO_PASSWORD
npm install
npm run dev                  # http://localhost:3001, needs the API on :3000
```

Sign in with a demo store (one tap on the sign-in page) or `adire-atelier@tally.demo` / `tally-demo-2026`. The users come from `npm run db:seed-demo` in the project root. If you upgrade an older `.env.local`, add `LEDGER_DEMO_PASSWORD` or rely on its default.

### Test on a phone

1. Connect the phone to the same Wi-Fi as the PC.
2. Open `http://<PC's Wi-Fi IP>:3001`. On Windows, `ipconfig` lists it under the Wi-Fi adapter. The "Network" address `next dev` prints can belong to a VPN adapter instead.
3. If the page doesn't load, allow Node.js on private networks in the Windows firewall prompt, or add an inbound rule for TCP 3001.

Only the dashboard needs to be reachable. It calls the API server-side, so the API can stay on `localhost`. `allowedDevOrigins` in `next.config.ts` already allows private-network addresses, so hot reload works on the phone.

| Path | |
|---|---|
| `src/lib/api.ts` | Typed, server-only client: `me.*` calls `/v1/me` as the signed-in vendor; `asMarketplace` (API key, server only) for the demo checkout and platform health |
| `src/lib/tokens.ts`, `src/proxy.ts` | Session cookies (httpOnly) and the proxy that refreshes the access token before it expires |
| `src/components/sign-in-form.tsx` | Email/password sign-in and one-tap demo stores (the demo password is filled in server-side) |
| `src/lib/money.ts` | Exact minor-unit formatting and parsing (`bigint`, no floats) |
| `src/app/actions.ts` | Server actions: withdraw, quote, convert, and the demo controls |
| `src/components/use-idempotent-action.ts` | One `Idempotency-Key` per user intent, reused on retry |
| `src/components/charts.tsx` | Earnings columns and the part-to-whole bar, with tooltips and a table view |
| `src/app/(app)/*` | Home, Analytics, Activity, Payouts, Withdraw, Wallets, Profile |

Design notes are in [docs/DESIGN.md §13](../docs/DESIGN.md#13-vendor-dashboard-web).
