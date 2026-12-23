// Origin secret, webhook secret and export limits. All are off unless configured.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseLimits } from '../src/limits.mjs';
import { handle } from '../src/proxy.mjs';
import { parseConfig } from '../src/sanitize.mjs';
import { createUsageStore } from '../src/usage.mjs';

const PROXY_KEY = 'proxy-key-for-tests';
const NOW = new Date('2026-12-23T12:00:00Z');
const WINDOW = 'startDateTime=2026-12-23 00:00:00&endDateTime=2026-12-23 06:00:00';

function setup(extra = {}, text = '') {
  const calls = [];
  const logs = [];
  const deps = {
    iterableBaseUrl: 'https://api.iterable.com',
    iterableApiKey: 'iterable-key',
    proxyKey: PROXY_KEY,
    config: parseConfig(''),
    webhookForwardUrl: 'https://plotline.example/hook',
    readOnly: false,
    log: (entry) => logs.push(entry),
    now: () => NOW,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(text, { status: 200 });
    },
    ...extra,
  };
  return { deps, calls, logs };
}
const get = (path, query = '', headers = {}) => ({ method: 'GET', path, query, body: '', headers: { 'api-key': PROXY_KEY, 'accept-encoding': 'gzip', ...headers } });
const hook = (headers = {}) => ({ method: 'POST', path: '/webhook', query: '', headers, body: '{"eventName":"emailOpen","userId":"u_1"}' });
const basic = (value) => `Basic ${Buffer.from(value).toString('base64')}`;
const exportOf = (query) => get('/api/export/data.json', `dataTypeName=customEvent&${query}`);
const events = (n) => Array.from({ length: n }, (_, i) => JSON.stringify({ userId: `u_${i}`, eventName: 'e' })).join('\n');
async function drain(body) {
  const out = [];
  for await (const chunk of body) out.push(chunk);
  return out.join('').split('\n').filter(Boolean);
}
function fakeUsage(start = 0) {
  let rows = start;
  return { add: async (n) => (rows += n), today: async () => rows };
}

test('origin secret: every route refuses a request without it, before any upstream call', async () => {
  for (const headers of [{}, { 'x-proxy-origin-secret': 'wrong' }]) {
    const { deps, calls } = setup({ originSecret: 'from-cloudflare' });
    for (const req of [get('/health', '', headers), get('/api/lists', '', headers), hook(headers)]) {
      assert.equal((await handle(req, deps)).status, 403);
    }
    assert.equal(calls.length, 0);
  }
});

test('origin secret: the right one passes, but does not replace the proxy key', async () => {
  const { deps } = setup({ originSecret: 'from-cloudflare' }, '{}');
  const headers = { 'x-proxy-origin-secret': 'from-cloudflare' };
  assert.equal((await handle(get('/api/lists', '', headers), deps)).status, 200);
  assert.equal((await handle(get('/api/lists', '', { ...headers, 'api-key': 'no' }), deps)).status, 401);
});

test('origin and webhook secrets: required but not stored refuses, off changes nothing', async () => {
  assert.equal((await handle(get('/api/lists'), setup({ originSecret: '' }).deps)).status, 503);
  assert.equal((await handle(hook(), setup({ webhookSecret: '' }).deps)).status, 503);
  assert.equal((await handle(get('/api/lists'), setup({}, '{}').deps)).status, 200);
  assert.equal((await handle(hook(), setup().deps)).status, 200);
});

test('webhook secret: a wrong or missing one is never forwarded', async () => {
  for (const headers of [{}, { 'x-plotline-webhook-secret': 'no' }, { authorization: basic('user:no') }, { authorization: 'Bearer s3cret' }]) {
    const { deps, calls } = setup({ webhookSecret: 's3cret' });
    assert.equal((await handle(hook(headers), deps)).status, 401);
    assert.equal(calls.length, 0);
  }
});

test('webhook secret: accepted in the header or as Basic auth, like Plotline accepts it', async () => {
  for (const headers of [{ 'x-plotline-webhook-secret': 's3cret' }, { authorization: basic('any:s3cret') }, { authorization: basic('s3cret:') }]) {
    const { deps, calls } = setup({ webhookSecret: 's3cret' });
    assert.equal((await handle(hook(headers), deps)).status, 200);
    assert.equal(calls.length, 1);
  }
});

test('export window: longer, open-ended or unreadable ranges are refused without an upstream call', async () => {
  const limits = parseLimits({ MAX_EXPORT_HOURS: '6' });
  for (const query of [
    'startDateTime=2026-12-22 23:59:59&endDateTime=2026-12-23 06:00:00',
    'startDateTime=2026-12-01 00:00:00',
    'endDateTime=2026-12-23 06:00:00',
    'range=All',
    `${WINDOW}&range=All`,
    'startDateTime=yesterday&endDateTime=today',
    'startDateTime=2026-12-23 06:00:00&endDateTime=2026-12-23 00:00:00',
  ]) {
    const { deps, calls } = setup({ limits });
    const result = await handle(exportOf(query), deps);
    assert.equal(result.status, 400, query);
    assert.equal(JSON.parse(result.body).code, 'PiiProxyExportWindow');
    assert.equal(calls.length, 0);
  }
});

test('export window: the limit itself is allowed, and a repeated parameter cannot smuggle a longer one', async () => {
  const { deps, calls } = setup({ limits: parseLimits({ MAX_EXPORT_HOURS: '6' }) }, events(2));
  const result = await handle(exportOf(`${WINDOW}&startDateTime=2020-01-01 00:00:00`), deps);
  assert.equal((await drain(result.body)).length, 2);
  assert.deepEqual(new URL(calls[0].url).searchParams.getAll('startDateTime'), ['2026-12-23 00:00:00']);
});

test('row limit per request: a full response passes, one row more breaks the download', async () => {
  const limits = parseLimits({ MAX_ROWS_PER_REQUEST: '250' });
  const ok = await handle(exportOf(WINDOW), setup({ limits }, events(250)).deps);
  assert.equal((await drain(ok.body)).length, 250);
  const over = await handle(exportOf(WINDOW), setup({ limits }, events(251)).deps);
  await assert.rejects(drain(over.body), /row limit/);
  const list = await handle(get('/api/lists/getUsers', 'listId=1'), setup({ limits }, 'u_1\n'.repeat(251)).deps);
  await assert.rejects(drain(list.body), /row limit/);
});

test('row limit per day: counts across requests, cuts at the limit, then refuses before calling Iterable', async () => {
  const usageStore = fakeUsage(100);
  const { deps, calls, logs } = setup({ limits: parseLimits({ MAX_ROWS_PER_DAY: '300' }), usageStore }, events(150));
  assert.equal((await drain((await handle(exportOf(WINDOW), deps)).body)).length, 150);
  await assert.rejects(drain((await handle(exportOf(WINDOW), deps)).body), /row limit/);
  const before = calls.length;
  for (const req of [exportOf(WINDOW), get('/api/lists/getUsers', 'listId=1')]) {
    const refused = await handle(req, deps);
    assert.equal(refused.status, 429);
    assert.equal(JSON.parse(refused.body).code, 'PiiProxyDailyLimit');
  }
  assert.equal(calls.length, before);
  assert.ok(logs.some((entry) => entry.refused === 'daily-row-limit'));
});

test('limits: unset means none; a bad value stops the proxy instead of removing the limit', () => {
  assert.deepEqual(parseLimits({}), { maxExportHours: 0, maxRowsPerRequest: 0, maxRowsPerDay: 0 });
  for (const bad of ['-1', 'ten', '1.5']) assert.throws(() => parseLimits({ MAX_ROWS_PER_DAY: bad }), /MAX_ROWS_PER_DAY/);
});

test('usage store: one atomic counter per UTC day', async () => {
  const sent = [];
  const client = { send: async (command) => { sent.push(command.input); return { Attributes: { rowCount: { N: '42' } }, Item: undefined }; } };
  class Command { constructor(input) { this.input = input; } }
  const store = createUsageStore('table', client, { UpdateItemCommand: Command, GetItemCommand: Command }, () => NOW);
  assert.equal(await store.add(5), 42);
  assert.equal(await store.today(), 0);
  assert.deepEqual(sent[0].Key, { emailHash: { S: 'usage#2026-12-23' } });
  assert.match(sent[0].UpdateExpression, /^ADD rowCount/);
});

test('row downloads need gzip: without it a cut download looks complete, so it is refused before Iterable is called', async () => {
  for (const path of ['/api/export/data.json', '/api/lists/getUsers']) {
    const { deps, calls } = setup({}, events(2));
    const query = path.includes('export') ? `dataTypeName=customEvent&${WINDOW}` : 'listId=1';
    const result = await handle(get(path, query, { 'accept-encoding': 'identity' }), deps);
    assert.equal(result.status, 406);
    assert.equal(JSON.parse(result.body).code, 'PiiProxyGzipRequired');
    assert.equal(calls.length, 0);
  }
});

test('compression: a slow download keeps sending what it has instead of staying silent to the end', async () => {
  globalThis.awslambda ??= { streamifyResponse: (fn) => fn };
  const { compressIfAccepted } = await import('../src/lambda.mjs');
  let finished = false;
  async function* slow() {
    yield 'row-1\n';
    await new Promise((resolve) => setTimeout(resolve, 200));
    finished = true;
    yield 'row-2\n';
  }
  const { body } = compressIfAccepted({ 'accept-encoding': 'gzip' }, { status: 200, headers: {}, body: slow() }, 20);
  let early = 0;
  const parts = [];
  for await (const chunk of body) {
    if (!finished) early += chunk.length;
    parts.push(chunk);
  }
  assert.ok(early > 10, `only ${early} bytes (the gzip header) were sent before the end`);
  const { gunzipSync } = await import('node:zlib');
  const rows = gunzipSync(Buffer.concat(parts)).toString().split('\n').filter(Boolean);
  assert.deepEqual(rows, ['row-1', 'row-2']);
});

test('compression: while no rows are ready, blank lines keep the connection busy', async () => {
  const { compressIfAccepted } = await import('../src/lambda.mjs');
  const { gunzipSync } = await import('node:zlib');
  async function* silent() {
    await new Promise((resolve) => setTimeout(resolve, 200));
    yield 'row-1\n';
  }
  const { body } = compressIfAccepted({ 'accept-encoding': 'gzip' }, { status: 200, headers: {}, body: silent() }, 20);
  const parts = [];
  for await (const chunk of body) parts.push(chunk);
  assert.ok(parts.length > 4, `only ${parts.length} chunks were sent`);
  assert.match(gunzipSync(Buffer.concat(parts)).toString(), /^\n{3,}row-1\n$/);
});
