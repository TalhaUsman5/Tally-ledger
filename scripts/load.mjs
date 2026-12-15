/**
 * Runs a k6 script from load/ in Docker (no local k6 install), against the API
 * on this machine:
 *
 *   npm run load -- checkout.js
 *   RATE=40 DURATION=2m npm run load -- checkout.js
 *   npm run load -- withdrawals.js
 *
 * The API must run with the fake Paystack (the default outside production).
 * Point it at a scratch database, not one you care about: every run adds
 * vendors and orders. A JSON summary goes to load/results/<script>.json.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const script = process.argv[2];
if (!script) {
  console.error('usage: npm run load -- <script.js>   (see load/)');
  process.exit(2);
}

const dir = path.resolve(import.meta.dirname, '..', 'load');
mkdirSync(path.join(dir, 'results'), { recursive: true });
const pass = ['BASE_URL', 'API_KEY', 'RATE', 'DURATION', 'VENDORS', 'SLICES', 'VUS'].flatMap((k) => (process.env[k] ? ['-e', `${k}=${process.env[k]}`] : []));

const args = [
  'run', '--rm', '-i',
  '--add-host', 'host.docker.internal:host-gateway', // Linux; Docker Desktop has it already
  '-v', `${dir}:/load`,
  ...pass,
  'grafana/k6:2.4.0', 'run',
  '--summary-export', `/load/results/${path.basename(script, '.js')}.json`,
  `/load/${script}`,
];
const { status } = spawnSync('docker', args, { stdio: 'inherit' });
process.exit(status ?? 1);
