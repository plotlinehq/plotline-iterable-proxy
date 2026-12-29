import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handle } from '../src/proxy.mjs';
import {
  PHONE_PLACEHOLDER,
  containsEmail,
  keyIsDenied,
  parseConfig,
  sanitizeEvent,
  sanitizeUser,
  sanitizeWebhook,
  valueLooksPersonal,
} from '../src/sanitize.mjs';

const OPEN = parseConfig('');
const PROXY_KEY = 'proxy-key-for-tests';

const USER_ROW = {
  email: 'sana.k@example.com',
  userId: 'u_1001',
  profileUpdatedAt: '2026-12-01 10:00:00 +00:00',
  firstName: 'Sana',
  lastName: 'Khan',
  name: 'Sana Khan',
  phoneNumber: '+14155550123',
  plan_name: 'gold',
  balance_tier: 3,
  billing_email: 'billing@example.com',
  referrer: 'friend@example.com',
  support_phone: '(408) 555 6510',
  itblInternal: { emailDomain: 'example.com' },
  address: { street: '1 Main St', city: 'Leeds' },
  devices: [{ token: 'apns-secret-token', platform: 'APNS', endpointEnabled: true, deviceId: 'abc' }],
  unsubscribedChannelIds: [11],
  unsubscribedMessageTypeIds: [],
  subscribedMessageTypeIds: [42],
  emailListIds: [7, 8],
  pets: [{ name: 'Rex', vet_email: 'vet@example.com' }],
};

test('user: identifiers and contact details never survive', () => {
  const clean = sanitizeUser(USER_ROW, OPEN);
  const text = JSON.stringify(clean);
  assert.equal(containsEmail(text), false);
  for (const leaked of ['Sana', 'Khan', '4155550123', '555 6510', 'apns-secret-token', 'Main St', 'Leeds', 'abc']) {
    assert.equal(text.includes(leaked), false, `leaked ${leaked}`);
  }
});

test('user: non-PII attributes and reachability inputs are kept', () => {
  const clean = sanitizeUser(USER_ROW, OPEN);
  assert.equal(clean.userId, 'u_1001');
  assert.equal(clean.plan_name, 'gold');
  assert.equal(clean.balance_tier, 3);
  assert.deepEqual(clean.devices, [{ platform: 'APNS', endpointEnabled: true }]);
  assert.equal(clean.phoneNumber, PHONE_PLACEHOLDER);
  assert.deepEqual(clean.unsubscribedChannelIds, [11]);
  assert.deepEqual(clean.subscribedMessageTypeIds, [42]);
  assert.deepEqual(clean.pets, [{ name: 'Rex' }]);
});

test('user: no phone means no placeholder; missing devices become an empty list', () => {
  const clean = sanitizeUser({ userId: 'u_2', phoneNumber: '  ' }, OPEN);
  assert.equal('phoneNumber' in clean, false);
  assert.deepEqual(clean.devices, []);
});

test('user: allowlist returns only the listed fields plus system fields', () => {
  const config = parseConfig(JSON.stringify({ allowedUserFields: ['plan_name', 'firstName'] }));
  const clean = sanitizeUser(USER_ROW, config);
  assert.equal(clean.plan_name, 'gold');
  assert.equal('balance_tier' in clean, false);
  assert.equal('firstName' in clean, false, 'an allowlisted PII key is still denied');
  assert.equal(clean.userId, 'u_1001');
});

test('user: blockedFields adds customer-chosen keys', () => {
  const config = parseConfig(JSON.stringify({ blockedFields: ['balance_tier'] }));
  assert.equal('balance_tier' in sanitizeUser(USER_ROW, config), false);
});

test('keys: vendor variants are denied, opt-in flags are not', () => {
  for (const key of [
    'transactionalPhoneNumber',
    'shipping_email_address',
    'billingFirstName',
    'Date Of Birth',
    'iban',
  ]) {
    assert.equal(keyIsDenied(key, OPEN), true, key);
  }
  for (const key of ['email_opt_in', 'phone_model', 'is_mobile_user', 'plan_name', 'product.name']) {
    assert.equal(keyIsDenied(key, OPEN), false, key);
  }
});

test('values: phone and email shapes, not ids or dates', () => {
  for (const value of ['a@b.co', 'mail me at a@b.co', '+447911123456', '305-546-5291']) {
    assert.equal(valueLooksPersonal(value), true, value);
  }
  for (const value of ['2026-09-08', '1234567890123', 'gold', 42]) {
    assert.equal(valueLooksPersonal(value), false, String(value));
  }
});

const EVENT_ROW = {
  _id: 'evt1',
  email: 'sana.k@example.com',
  userId: 'u_1001',
  eventName: 'deposit_made',
  eventType: 'customEvent',
  createdAt: '2026-12-01 10:00:00 +00:00',
  deposit_made: { amount: 50, account_number: 'GB29NWBK', note: 'from sana.k@example.com' },
  'deposit_made.amount': 50,
  'deposit_made.account_number': 'GB29NWBK',
  ip: '10.0.0.1',
};

test('event: envelope kept, PII properties dropped in every copy', () => {
  const clean = sanitizeEvent(EVENT_ROW, OPEN);
  assert.equal(clean.userId, 'u_1001');
  assert.equal(clean.eventName, 'deposit_made');
  assert.deepEqual(clean.deposit_made, { amount: 50 });
  assert.equal(clean['deposit_made.amount'], 50);
  const text = JSON.stringify(clean);
  assert.equal(containsEmail(text), false);
  assert.equal(text.includes('GB29NWBK'), false);
  assert.equal(text.includes('10.0.0.1'), false);
});

test('event: event and property allowlists', () => {
  assert.equal(sanitizeEvent(EVENT_ROW, parseConfig(JSON.stringify({ allowedEvents: ['other'] }))), null);
  const clean = sanitizeEvent(
    { ...EVENT_ROW, 'deposit_made.channel': 'app', deposit_made: { amount: 50, channel: 'app' } },
    parseConfig(JSON.stringify({ allowedEventProperties: ['channel'] })),
  );
  assert.deepEqual(clean.deposit_made, { channel: 'app' });
  assert.equal('deposit_made.amount' in clean, false);
});

test('webhook: email removed, attribution fields kept', () => {
  const clean = sanitizeWebhook(
    {
      eventName: 'emailOpen',
      email: 'sana.k@example.com',
      userId: 'u_1001',
      dataFields: {
        messageId: 'm1',
        campaignId: 99,
        email: 'sana.k@example.com',
        ip: '10.0.0.1',
        userAgent: 'Mozilla',
        city: 'Leeds',
        transactionalData: { plotline_notification_id: 'n1' },
      },
    },
    OPEN,
  );
  assert.deepEqual(clean, {
    eventName: 'emailOpen',
    userId: 'u_1001',
    dataFields: { messageId: 'm1', campaignId: 99, transactionalData: { plotline_notification_id: 'n1' } },
  });
});

// --- routing -----------------------------------------------------------------

function bodyStream(text) {
  return (async function* chunks() {
    const bytes = new TextEncoder().encode(text);
    // Split mid-line on purpose: the proxy must reassemble rows across chunks.
    const middle = Math.floor(bytes.length / 2);
    yield bytes.slice(0, middle);
    yield bytes.slice(middle);
  })();
}

function fakeResponse(status, text, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    body: bodyStream(text),
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function depsWith(responder, extra = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      iterableBaseUrl: 'https://api.iterable.com',
      iterableApiKey: 'real-iterable-key',
      proxyKey: PROXY_KEY,
      config: OPEN,
      webhookForwardUrl: '',
      log: () => {},
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return responder(url, init);
      },
      ...extra,
    },
  };
}

const request = (method, path, overrides = {}) => ({
  method,
  path,
  query: '',
  headers: { 'api-key': PROXY_KEY, 'accept-encoding': 'gzip' },
  body: '',
  ...overrides,
});

async function drain(body) {
  if (typeof body === 'string') return body;
  let out = '';
  for await (const chunk of body) out += chunk;
  return out;
}

test('auth: wrong or missing key is refused before any upstream call', async () => {
  const { deps, calls } = depsWith(() => fakeResponse(200, '{}'));
  const wrong = await handle(request('GET', '/api/lists', { headers: { 'api-key': 'nope' } }), deps);
  const missing = await handle(request('GET', '/api/lists', { headers: {} }), deps);
  assert.equal(wrong.status, 401);
  assert.equal(missing.status, 401);
  assert.equal(calls.length, 0);
});

test('routes: anything not listed is blocked, including email lookups', async () => {
  const { deps, calls } = depsWith(() => fakeResponse(200, '{}'));
  for (const [method, path] of [
    ['GET', '/api/users/getByEmail'],
    ['GET', '/api/users/sana@example.com'],
    ['POST', '/api/export/start'],
    ['GET', '/api/export/123/files'],
    ['POST', '/api/users/update'],
    ['DELETE', '/api/users/byUserId/u_1'],
  ]) {
    const result = await handle(request(method, path), deps);
    assert.equal(result.status, 403, `${method} ${path}`);
  }
  assert.equal(calls.length, 0);
});

test('upstream key: the real Iterable key is sent upstream, the proxy key is not', async () => {
  const { deps, calls } = depsWith(() => fakeResponse(200, '{"lists":[]}'));
  await handle(request('GET', '/api/lists'), deps);
  assert.equal(calls[0].init.headers['Api-Key'], 'real-iterable-key');
  assert.equal(JSON.stringify(calls[0]).includes(PROXY_KEY), false);
});

test('metadata: staff emails are stripped', async () => {
  const { deps } = depsWith(() =>
    fakeResponse(
      200,
      JSON.stringify({ campaigns: [{ id: 1, name: 'Welcome', createdByUserId: 'marketer@brand.com' }] }),
    ),
  );
  const result = await handle(request('GET', '/api/campaigns'), deps);
  assert.deepEqual(JSON.parse(result.body), { campaigns: [{ id: 1, name: 'Welcome' }] });
});

test('metadata: emails inside free text are redacted, template bodies are left intact', async () => {
  const { deps } = depsWith(() =>
    fakeResponse(
      200,
      JSON.stringify({
        lists: [{ id: 1, name: 'Seed', description: 'sana.k@example.com, omar@example.com' }],
        html: '<a href="mailto:help@brand.com">help</a>',
      }),
    ),
  );
  const result = await handle(request('GET', '/api/lists'), deps);
  const body = JSON.parse(result.body);
  assert.equal(body.lists[0].description, '[redacted], [redacted]');
  assert.equal(body.html, '<a href="mailto:help@brand.com">help</a>');
});

test('list members: email-only members are dropped, preferUserId is forced', async () => {
  const { deps, calls } = depsWith(() => fakeResponse(200, 'u_1\nsana.k@example.com\nu_2\n\nu_3'));
  const result = await handle(request('GET', '/api/lists/getUsers', { query: 'listId=7&preferUserId=false' }), deps);
  assert.equal(await drain(result.body), 'u_1\nu_2\nu_3\n');
  assert.match(calls[0].url, /preferUserId=true/);
});

test('export: rows are sanitized across chunk boundaries', async () => {
  const { deps } = depsWith(() => fakeResponse(200, `${JSON.stringify(USER_ROW)}\n${JSON.stringify(USER_ROW)}\n`));
  const result = await handle(
    request('GET', '/api/export/data.json', { query: 'dataTypeName=user&startDateTime=a&endDateTime=b' }),
    deps,
  );
  const out = await drain(result.body);
  const rows = out
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].userId, 'u_1001');
  assert.equal(containsEmail(out), false);
});

test('export: unknown data types are blocked without an upstream call', async () => {
  const { deps, calls } = depsWith(() => fakeResponse(200, ''));
  const result = await handle(request('GET', '/api/export/data.json', { query: 'dataTypeName=emailSend' }), deps);
  assert.equal(result.status, 403);
  assert.equal(calls.length, 0);
});

test('export: a malformed row cuts the stream instead of passing through raw', async () => {
  const { deps } = depsWith(() => fakeResponse(200, '{"userId":"u_1"}\n{"email":"sana.k@example.com", broken\n'));
  const result = await handle(request('GET', '/api/export/data.json', { query: 'dataTypeName=user' }), deps);
  await assert.rejects(drain(result.body));
});

test('user lookup: email dropped, dataFields sanitized', async () => {
  const { deps } = depsWith(() =>
    fakeResponse(
      200,
      JSON.stringify({ user: { email: 'sana.k@example.com', userId: 'u_1001', dataFields: USER_ROW } }),
    ),
  );
  const result = await handle(request('GET', '/api/users/byUserId/u_1001'), deps);
  assert.equal(containsEmail(result.body), false);
  assert.equal(JSON.parse(result.body).user.userId, 'u_1001');
});

test('sends: userId only', async () => {
  const { deps, calls } = depsWith(() => fakeResponse(200, '{"msg":"ok","code":"Success"}'));
  const byEmail = await handle(
    request('POST', '/api/email/target', { body: JSON.stringify({ campaignId: 1, recipientEmail: 'a@b.co' }) }),
    deps,
  );
  assert.equal(byEmail.status, 403);
  assert.equal(calls.length, 0);
  const byUser = await handle(
    request('POST', '/api/email/target', { body: JSON.stringify({ campaignId: 1, recipientUserId: 'u_1' }) }),
    deps,
  );
  assert.equal(byUser.status, 200);
  assert.equal(calls.length, 1);
});

test('read-only mode: sends and profile writes are refused without an upstream call, reads still work', async () => {
  const { deps, calls } = depsWith(() => fakeResponse(200, '{"lists":[]}'), { readOnly: true });
  const send = await handle(
    request('POST', '/api/push/target', { body: JSON.stringify({ campaignId: 1, recipientUserId: 'u_1' }) }),
    deps,
  );
  const write = await handle(
    request('POST', '/api/users/bulkUpdate', { body: JSON.stringify({ users: [{ userId: 'u_1', dataFields: { a: 1 } }] }) }),
    deps,
  );
  assert.equal(send.status, 403);
  assert.equal(write.status, 403);
  assert.equal(JSON.parse(send.body).code, 'PiiProxyReadOnly');
  assert.equal(calls.length, 0);
  const read = await handle(request('GET', '/api/lists'), deps);
  assert.equal(read.status, 200);
  assert.equal(calls.length, 1);
});

test('upstream errors: status and Retry-After pass through, emails in messages are redacted', async () => {
  const { deps } = depsWith(() =>
    fakeResponse(429, '{"msg":"Rate limit for sana.k@example.com","code":"RateLimit"}', { 'retry-after': '30' }),
  );
  const result = await handle(request('GET', '/api/lists'), deps);
  assert.equal(result.status, 429);
  assert.equal(result.headers['retry-after'], '30');
  assert.equal(containsEmail(result.body), false);
});

test('webhook: forwarded without the email, auth headers carried over', async () => {
  const { deps, calls } = depsWith(() => fakeResponse(200, '{"ok":true}'), {
    webhookForwardUrl: 'https://plotline.example/callbacks/v1/iterable/p1',
  });
  const result = await handle(
    {
      method: 'POST',
      path: '/webhook',
      query: '',
      headers: { 'x-plotline-webhook-secret': 's3cret' },
      body: JSON.stringify({
        eventName: 'emailOpen',
        email: 'sana.k@example.com',
        userId: 'u_1',
        dataFields: { messageId: 'm1' },
      }),
    },
    deps,
  );
  assert.equal(result.status, 200);
  assert.equal(calls[0].init.headers['x-plotline-webhook-secret'], 's3cret');
  assert.equal(containsEmail(calls[0].init.body), false);
  assert.equal(JSON.parse(calls[0].init.body).userId, 'u_1');
});

// --- email -> userId table -----------------------------------------------------

function fakeStore(initial = {}) {
  const table = new Map(Object.entries(initial));
  return {
    table,
    lookup: async (emails) => new Map(emails.filter((e) => table.has(e)).map((e) => [e, table.get(e)])),
    save: async (pairs) => pairs.forEach(({ email, userId }) => table.set(email, String(userId))),
  };
}

test('list members: emails become user IDs from the table, then from Iterable, and are remembered', async () => {
  const store = fakeStore({ 'known@example.com': 'u_known' });
  const { deps, calls } = depsWith(
    (url) => {
      if (url.includes('/api/lists/getUsers')) {
        return fakeResponse(200, 'u_direct\nknown@example.com\nnew@example.com\nghost@example.com\n');
      }
      if (url.includes('email=new%40example.com'))
        return fakeResponse(200, '{"user":{"userId":"u_new","email":"new@example.com"}}');
      return fakeResponse(200, '{}'); // Iterable has no user for ghost@
    },
    { identityStore: store },
  );
  const out = await drain((await handle(request('GET', '/api/lists/getUsers', { query: 'listId=7' }), deps)).body);
  assert.deepEqual(out.trim().split('\n').sort(), ['u_direct', 'u_known', 'u_new']);
  assert.equal(containsEmail(out), false);
  assert.equal(store.table.get('new@example.com'), 'u_new');
  const lookups = calls.filter((call) => call.url.includes('/api/users/getByEmail'));
  assert.equal(lookups.length, 2, 'the known member needed no Iterable call');
});

test('export: user rows teach the table, and the email still never leaves', async () => {
  const store = fakeStore();
  const { deps } = depsWith(() => fakeResponse(200, `${JSON.stringify(USER_ROW)}\n`), { identityStore: store });
  const result = await handle(request('GET', '/api/export/data.json', { query: 'dataTypeName=user' }), deps);
  const out = await drain(result.body);
  assert.equal(store.table.get('sana.k@example.com'), 'u_1001');
  assert.equal(containsEmail(out), false);
});

test('userId that is an email: the row, event, member and webhook are dropped, never emitted', async () => {
  assert.equal(sanitizeUser({ userId: 'ann@example.com', plan: 'pro' }, OPEN), null);
  assert.equal(sanitizeEvent({ userId: 'ann@example.com', eventName: 'x', eventType: 'customEvent' }, OPEN), null);
  assert.equal(sanitizeWebhook({ eventName: 'emailOpen', userId: 'ann@example.com', email: 'ann@example.com' }, OPEN), null);

  const exportBody = [
    JSON.stringify({ userId: 'ann@example.com', email: 'ann@example.com', plan: 'pro' }),
    JSON.stringify({ userId: 'u_2', email: 'bob@example.com', plan: 'free' }),
  ].join('\n');
  const store = fakeStore();
  const exported = depsWith(() => fakeResponse(200, exportBody), { identityStore: store });
  const out = await drain(
    (await handle(request('GET', '/api/export/data.json', { query: 'dataTypeName=user' }), exported.deps)).body,
  );
  assert.equal(out.includes('@'), false);
  assert.equal(out.trim().split('\n').length, 1);

  const members = depsWith(() => fakeResponse(200, 'ann@example.com\nu_9\n'), {
    identityStore: fakeStore({ 'ann@example.com': 'ann@example.com' }),
  });
  const listed = await drain((await handle(request('GET', '/api/lists/getUsers', { query: 'listId=1' }), members.deps)).body);
  assert.equal(listed, 'u_9\n');

  const lookup = depsWith(() => fakeResponse(200, JSON.stringify({ user: { userId: 'ann@example.com', dataFields: { plan: 'pro' } } })));
  const profile = await handle(request('GET', '/api/users/byUserId/u_1'), lookup.deps);
  assert.equal(profile.body.includes('@'), false);
});

test('compression: streamed bodies are gzipped only when the caller accepts it, and a failure still cuts the stream', async () => {
  const { compressIfAccepted } = await import('../src/lambda.mjs');
  const { gunzipSync } = await import('node:zlib');
  async function* rows() {
    for (let i = 0; i < 2000; i += 1) yield `${JSON.stringify({ userId: `u_${i}`, plan: 'pro', country: 'GB' })}\n`;
  }
  const collect = async (body) => {
    const parts = [];
    for await (const chunk of body) parts.push(Buffer.from(chunk));
    return Buffer.concat(parts);
  };
  const plain = (await collect(rows())).toString();

  const zipped = compressIfAccepted({ 'accept-encoding': 'gzip, deflate' }, { status: 200, headers: { a: 'b' }, body: rows() });
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.equal(zipped.headers.a, 'b');
  const bytes = await collect(zipped.body);
  assert.equal(gunzipSync(bytes).toString(), plain);
  assert.ok(bytes.length < plain.length / 5);

  const untouched = compressIfAccepted({}, { status: 200, headers: {}, body: rows() });
  assert.equal(untouched.headers['content-encoding'], undefined);
  const text = compressIfAccepted({ 'accept-encoding': 'gzip' }, { status: 200, headers: {}, body: '{"a":1}' });
  assert.equal(text.body, '{"a":1}');

  async function* broken() {
    yield 'row\n';
    throw new Error('malformed row');
  }
  const failing = compressIfAccepted({ 'accept-encoding': 'gzip' }, { status: 200, headers: {}, body: broken() });
  await assert.rejects(collect(failing.body), /malformed row/);
});

const healthyResponder = () => fakeResponse(200, '{"channels":[{"id":1,"name":"Marketing by sana.k@example.com"}]}');

test('health: all parts working gives 200 and reports settings, with no Iterable data in the body', async () => {
  const { deps, calls } = depsWith(healthyResponder, {
    identityStore: fakeStore(),
    readOnly: true,
    webhookForwardUrl: 'https://plotline.example/v1/iterable/p1',
    iterableBaseUrl: 'https://api.eu.iterable.com',
  });
  const result = await handle(request('GET', '/health'), deps);
  const body = JSON.parse(result.body);
  assert.equal(result.status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(
    Object.fromEntries(Object.entries(body.checks).map(([name, check]) => [name, check.ok])),
    { iterableKey: true, iterableApi: true, identityTable: true },
  );
  assert.deepEqual(body.settings, { readOnly: true, webhookForwarding: true, originSecretRequired: false, webhookSecretChecked: false, limits: { maxExportHours: 0, maxRowsPerRequest: 0, maxRowsPerDay: 0 }, writeControls: { allowedSendCampaigns: [], allowedWriteFields: [], maxSendsPerMinute: 0, maxSendsPerDay: 0, maxProfileWritesPerMinute: 0, maxProfileWritesPerDay: 0 }, iterableRegion: 'EU' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.eu.iterable.com/api/channels');
  assert.equal(calls[0].init.headers['Api-Key'], 'real-iterable-key');
  for (const leaked of ['Marketing', 'sana', 'plotline.example', 'real-iterable-key', PROXY_KEY]) {
    assert.equal(result.body.includes(leaked), false, `leaked ${leaked}`);
  }
});

test('health: needs the proxy key', async () => {
  const { deps, calls } = depsWith(healthyResponder);
  const result = await handle(request('GET', '/health', { headers: {} }), deps);
  assert.equal(result.status, 401);
  assert.equal(calls.length, 0);
});

test('health: Iterable key not stored is reported without calling Iterable, and other routes say so too', async () => {
  const { deps, calls } = depsWith(healthyResponder, { iterableApiKey: '', identityStore: fakeStore() });
  const health = await handle(request('GET', '/health'), deps);
  const body = JSON.parse(health.body);
  assert.equal(health.status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.checks.iterableKey.ok, false);
  assert.equal(body.checks.iterableApi.ok, false);
  assert.equal(body.checks.identityTable.ok, true);
  const read = await handle(request('GET', '/api/lists'), deps);
  assert.equal(read.status, 503);
  assert.equal(JSON.parse(read.body).code, 'PiiProxyNotConfigured');
  assert.equal(calls.length, 0);
});

test('health: a key Iterable rejects, or an unreachable Iterable, fails the check instead of crashing', async () => {
  const rejected = depsWith(() => fakeResponse(401, '{"msg":"Invalid API key"}'), { identityStore: fakeStore() });
  const rejectedBody = JSON.parse((await handle(request('GET', '/health'), rejected.deps)).body);
  assert.equal(rejectedBody.ok, false);
  assert.equal(rejectedBody.checks.iterableKey.ok, true);
  assert.equal(rejectedBody.checks.iterableApi.ok, false);
  assert.match(rejectedBody.checks.iterableApi.detail, /401/);

  const down = depsWith(() => {
    throw new Error('connect ETIMEDOUT 10.0.0.1');
  });
  const downResult = await handle(request('GET', '/health'), down.deps);
  assert.equal(downResult.status, 503);
  assert.equal(JSON.parse(downResult.body).checks.iterableApi.ok, false);
});

test('health: an unreachable table fails the check; no table is reported as switched off', async () => {
  const brokenStore = {
    lookup: async () => {
      throw new Error('AccessDeniedException: not authorized');
    },
    save: async () => {},
  };
  const broken = depsWith(healthyResponder, { identityStore: brokenStore });
  const brokenResult = await handle(request('GET', '/health'), broken.deps);
  const brokenBody = JSON.parse(brokenResult.body);
  assert.equal(brokenResult.status, 503);
  assert.equal(brokenBody.checks.identityTable.ok, false);
  assert.equal(brokenBody.checks.iterableApi.ok, true);

  const none = depsWith(healthyResponder, { identityStore: null });
  const noneBody = JSON.parse((await handle(request('GET', '/health'), none.deps)).body);
  assert.equal(noneBody.ok, true);
  assert.equal(noneBody.checks.identityTable.ok, true);
  assert.match(noneBody.checks.identityTable.detail, /not configured/);
});

test('webhook: a forwarded event is logged by name and status only', async () => {
  const entries = [];
  const { deps } = depsWith(() => fakeResponse(200, '{"success":true}'), {
    webhookForwardUrl: 'https://plotline.example/v1/iterable/p1',
    log: (entry) => entries.push(entry),
  });
  const body = JSON.stringify({ eventName: 'emailOpen', email: 'sana.k@example.com', userId: 'u_1001', dataFields: { messageId: 'm1' } });
  const result = await handle(request('POST', '/webhook', { headers: {}, body }), deps);
  assert.equal(result.status, 200);
  assert.deepEqual(entries, [{ route: '/webhook', event: 'emailOpen', forwardedStatus: 200 }]);
});
