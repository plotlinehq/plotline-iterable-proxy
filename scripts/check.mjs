#!/usr/bin/env node
// Post-deploy check. Read-only: it sends four GET requests and never prints the key.
// Usage: PROXY_URL=... PROXY_KEY=... node scripts/check.mjs

const proxyUrl = (process.env.PROXY_URL || '').trim().replace(/\/$/, '');
const proxyKey = (process.env.PROXY_KEY || '').trim();

if (!proxyUrl || !proxyKey) {
  console.error('Set PROXY_URL and PROXY_KEY first (see "Check the deployment" in the README).');
  process.exit(2);
}

const EMAIL_SHAPE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9-]+/;
const withKey = { 'Api-Key': proxyKey };

async function get(path, headers) {
  const response = await fetch(`${proxyUrl}${path}`, { headers });
  return { status: response.status, body: await response.text() };
}

const line = (ok, name, detail) => ({ ok, text: `${ok ? 'PASS' : 'FAIL'}  ${name} (${detail})` });

async function expectStatus(name, expected, path, headers, hint = '') {
  const result = await get(path, headers);
  const ok = result.status === expected;
  return [line(ok, name, `HTTP ${result.status}, expected ${expected}${ok || !hint ? '' : `: ${hint}`}`)];
}

// One line per part the proxy reports on, then its settings.
async function healthLines() {
  const result = await get('/health', withKey);
  let report;
  try {
    report = JSON.parse(result.body);
  } catch {
    report = null;
  }
  if (!report?.checks) {
    const hint = result.status === 401 ? 'PROXY_KEY is wrong' : 'the proxy did not return a health report';
    return [line(false, 'Health report', `HTTP ${result.status}: ${hint}`)];
  }
  const settings = report.settings || {};
  return [
    ...Object.entries(report.checks).map(([name, check]) => line(check.ok === true, `Health: ${name}`, check.detail)),
    {
      ok: true,
      text: `INFO  read-only: ${settings.readOnly}, webhook forwarding: ${settings.webhookForwarding}, Iterable region: ${settings.iterableRegion}`,
    },
  ];
}

async function filteredRead() {
  const result = await get('/api/lists', withKey);
  if (result.status !== 200) return [line(false, 'Lists are read from Iterable through the proxy', `HTTP ${result.status}, expected 200`)];
  const leaked = EMAIL_SHAPE.test(result.body);
  return [line(!leaked, 'Lists are read from Iterable through the proxy', leaked ? 'the response contains an email address' : 'HTTP 200, no email address')];
}

const steps = [
  () => expectStatus('A request without the proxy key is refused', 401, '/api/lists', {}),
  () => expectStatus('Looking a user up by email is blocked', 403, '/api/users/getByEmail?email=check%40example.com', withKey, '401 means PROXY_KEY is wrong, 503 means the Iterable key is not stored'),
  healthLines,
  filteredRead,
];

const lines = [];
for (const step of steps) {
  try {
    lines.push(...(await step()));
  } catch (error) {
    lines.push(line(false, 'Request to the proxy', `failed: ${error.message}. Check PROXY_URL`));
  }
}

for (const entry of lines) console.log(entry.text);
const failed = lines.filter((entry) => !entry.ok).length;
console.log(failed === 0 ? 'All checks passed. The proxy is ready to hand to Plotline.' : `${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
