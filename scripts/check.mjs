#!/usr/bin/env node
// Post-deploy check. Read-only: it sends three GET requests and never prints the key.
// Usage: PROXY_URL=... PROXY_KEY=... node scripts/check.mjs

const proxyUrl = (process.env.PROXY_URL || '').trim().replace(/\/$/, '');
const proxyKey = (process.env.PROXY_KEY || '').trim();

if (!proxyUrl || !proxyKey) {
  console.error('Set PROXY_URL and PROXY_KEY first (see "Check the deployment" in the README).');
  process.exit(2);
}

const EMAIL_SHAPE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9-]+/;

const HINTS = {
  502: 'the Lambda could not start a request: most often the Iterable key has not been stored yet',
  401: 'Iterable rejected the stored Iterable key, or the proxy key is wrong',
};

async function get(path, headers) {
  const response = await fetch(`${proxyUrl}${path}`, { headers });
  return { status: response.status, body: await response.text() };
}

const checks = [
  {
    name: 'A request without the proxy key is refused',
    expected: 401,
    run: () => get('/api/lists', {}),
  },
  {
    name: 'Looking a user up by email is blocked',
    expected: 403,
    run: () => get('/api/users/getByEmail?email=check%40example.com', { 'Api-Key': proxyKey }),
  },
  {
    name: 'Lists are read from Iterable through the proxy',
    expected: 200,
    run: () => get('/api/lists', { 'Api-Key': proxyKey }),
    also: (result) => (EMAIL_SHAPE.test(result.body) ? 'the response contains an email address' : ''),
  },
];

const results = [];
for (const check of checks) {
  try {
    const result = await check.run();
    const statusOk = result.status === check.expected;
    const extraProblem = statusOk && check.also ? check.also(result) : '';
    const hint = statusOk ? extraProblem : HINTS[result.status] || '';
    results.push({ name: check.name, ok: statusOk && !extraProblem, detail: `HTTP ${result.status}, expected ${check.expected}`, hint });
  } catch (error) {
    results.push({ name: check.name, ok: false, detail: `request failed: ${error.message}`, hint: 'check PROXY_URL' });
  }
}

for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name} (${result.detail})${result.hint ? ` - ${result.hint}` : ''}`);
}

const failed = results.filter((result) => !result.ok).length;
console.log(failed === 0 ? 'All checks passed. The proxy is ready to hand to Plotline.' : `${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
