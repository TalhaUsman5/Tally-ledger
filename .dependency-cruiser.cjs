/**
 * Module boundaries, checked in CI (`npm run lint:arch`).
 *
 * The ledger is the core: it knows nothing about marketplaces, payments, auth
 * or HTTP, so its invariants can be reasoned about (and, if ever needed, the
 * module extracted) on its own. Everything else depends inward on it.
 *
 *   api (HTTP edge) ──▶ jobs, webhooks ──▶ marketplace ──▶ ledger ──▶ db ──▶ common, config
 *                                         │  ├──▶ payments, notifications, recon (sinks)
 *   auth ──▶ demo ──▶ ledger              └──▶ …
 */
const allowed = (from, ...to) => ({
  name: `${from}-boundary`,
  severity: 'error',
  comment: `src/${from} may only import from: ${to.join(', ')} (and itself).`,
  from: { path: `^src/${from}/` },
  to: { path: '^src/', pathNot: [`^src/${from}/`, ...to.map((m) => (m === 'config' ? '^src/config\\.ts$' : `^src/${m}/`))] },
});

module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', comment: 'Import cycles hide the real dependency direction.', from: {}, to: { circular: true } },
    {
      name: 'nothing-imports-the-http-edge',
      severity: 'error',
      comment: 'Controllers and DTOs are the outermost layer; domain code must not depend on them.',
      from: { path: '^src/', pathNot: ['^src/api/', '^src/app\\.module\\.ts$'] },
      to: { path: '^src/api/' },
    },
    {
      name: 'common-and-config-are-leaves',
      severity: 'error',
      comment: 'Shared helpers and config import nothing else from src.',
      from: { path: ['^src/common/', '^src/config\\.ts$'] },
      to: { path: '^src/', pathNot: ['^src/common/'] },
    },
    allowed('db', 'common', 'config'),
    allowed('ledger', 'common', 'db', 'config'),
    allowed('audit', 'common', 'db', 'config'),
    allowed('payments', 'common', 'config'),
    allowed('idempotency', 'common', 'db', 'config'),
    allowed('recon', 'common', 'db', 'config', 'ledger', 'audit'),
    allowed('notifications', 'common', 'db', 'config', 'ledger'),
    allowed('demo', 'common', 'db', 'config', 'ledger'),
    allowed('auth', 'common', 'db', 'config', 'demo', 'audit'),
    allowed('marketplace', 'common', 'db', 'config', 'ledger', 'payments', 'recon', 'notifications', 'audit'),
    allowed('webhooks', 'common', 'db', 'config', 'ledger', 'payments', 'marketplace', 'recon', 'audit'),
    allowed('jobs', 'common', 'db', 'config', 'ledger', 'payments', 'marketplace', 'notifications', 'webhooks', 'recon', 'audit'),
    {
      name: 'no-test-or-script-code-in-src',
      severity: 'error',
      from: { path: '^src/' },
      to: { path: '^(test|scripts)/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    exclude: { path: ['^dist/', '^web/', '^mobile/'] },
  },
};
