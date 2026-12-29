// Limits on sends and profile writes. All are off unless configured.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handle } from '../src/proxy.mjs';
import { parseConfig } from '../src/sanitize.mjs';
import { createUsageStore } from '../src/usage.mjs';
import { NO_WRITE_CONTROLS, needsCounter, parseWriteControls } from '../src/writeControls.mjs';

const PROXY_KEY = 'proxy-key-for-tests';
const NOW = new Date('2026-12-23T23:58:40Z');
const SEND_PATHS = ['/api/email/target', '/api/sms/target', '/api/push/target'];
const controls = (settings) => parseWriteControls(JSON.stringify(settings));

// Same contract as the DynamoDB store: adds only when the result stays within the limit.
function fakeStore() {
  const used = new Map();
  return {
    used,
    reserve: async (key, amount, limit) => {
      const next = (used.get(key) || 0) + amount;
      if (next > limit) return false;
      used.set(key, next);
      return true;
    },
    release: async (key, amount) => {
      used.set(key, used.get(key) - amount);
    },
  };
}

function setup(settings, extra = {}) {
  const calls = [];
  const logs = [];
  const usageStore = fakeStore();
  const deps = {
    iterableBaseUrl: 'https://api.iterable.com',
    iterableApiKey: 'iterable-key',
    proxyKey: PROXY_KEY,
    config: parseConfig(''),
    readOnly: false,
    log: (entry) => logs.push(entry),
    now: () => NOW,
    usageStore,
    writeControls: controls(settings),
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response('{"code":"Success"}', { status: 200 });
    },
    ...extra,
  };
  return { deps, calls, logs, usageStore };
}

const post = (path, body) => ({ method: 'POST', path, query: '', headers: { 'api-key': PROXY_KEY }, body: JSON.stringify(body) });
const send = (campaignId, path = SEND_PATHS[0]) => post(path, { campaignId, recipientUserId: 'u_1', dataFields: { plotline_html: 'x' } });
const write = (count, dataFields = { plotline_bucket: 7 }, entry = {}) =>
  post('/api/users/bulkUpdate', {
    users: Array.from({ length: count }, (_, i) => ({ userId: `u_${i}`, dataFields, mergeNestedObjects: true, ...entry })),
    createNewFields: true,
  });
const codeOf = (result) => JSON.parse(result.body).code;

test('off by default: any campaign, any field and any volume pass, and nothing is counted', async () => {
  const { deps, calls, usageStore } = setup({});
  assert.deepEqual(parseWriteControls(''), NO_WRITE_CONTROLS);
  assert.deepEqual(parseWriteControls(undefined), NO_WRITE_CONTROLS);
  assert.equal((await handle(send(999), deps)).status, 200);
  assert.equal((await handle(write(1000, { anything: 1 }), deps)).status, 200);
  assert.equal((await handle(send(1), { ...deps, writeControls: undefined, usageStore: null })).status, 200);
  assert.equal(calls.length, 3);
  assert.equal(usageStore.used.size, 0);
});

test('approved campaigns: a listed one is sent on every channel, any other never reaches Iterable', async () => {
  for (const path of SEND_PATHS) {
    const { deps, calls } = setup({ allowedSendCampaigns: [111, 222] });
    assert.equal((await handle(send(222, path), deps)).status, 200);
    assert.equal(calls.length, 1);
    for (const campaignId of [333, '222', [222], null, undefined, 222.5]) {
      const refused = await handle(send(campaignId, path), deps);
      assert.equal(refused.status, 403, String(campaignId));
      assert.equal(codeOf(refused), 'PiiProxyCampaignNotAllowed');
    }
    assert.equal(calls.length, 1);
  }
});

test('approved campaigns: a refused send does not use up the send limit', async () => {
  const { deps, usageStore } = setup({ allowedSendCampaigns: [111], maxSendsPerDay: 5 });
  await handle(send(333), deps);
  assert.equal(usageStore.used.size, 0);
});

test('approved fields: only listed profile fields can be written', async () => {
  const { deps, calls } = setup({ allowedWriteFields: ['plotline_bucket'] });
  assert.equal((await handle(write(3), deps)).status, 200);
  for (const fields of [{ email: 'a@b.co' }, { plotline_bucket: 1, plan: 'x' }, { 'plotline_bucket.x': 1 }, { Plotline_Bucket: 1 }]) {
    const refused = await handle(write(2, fields), deps);
    assert.equal(refused.status, 403, JSON.stringify(fields));
    assert.equal(codeOf(refused), 'PiiProxyFieldNotAllowed');
  }
  assert.equal(calls.length, 1);
});

test('approved fields: one bad user refuses the batch, and nothing can be written outside dataFields', async () => {
  const { deps, calls } = setup({ allowedWriteFields: ['plotline_bucket'] });
  const mixed = JSON.parse(write(3).body);
  mixed.users[2].dataFields = { plan: 'x' };
  assert.equal((await handle(post('/api/users/bulkUpdate', mixed), deps)).status, 403);
  assert.equal((await handle(write(1, { plotline_bucket: 1 }, { phoneNumber: '1' }), deps)).status, 403);
  for (const dataFields of [['plan'], 'plan', null]) assert.equal((await handle(write(1, dataFields), deps)).status, 403);
  assert.equal(calls.length, 0);
});

test('send limit per minute: shared by all channels, then 429 with the seconds left', async () => {
  const { deps, calls, logs } = setup({ maxSendsPerMinute: 3 });
  for (const path of SEND_PATHS) assert.equal((await handle(send(1, path), deps)).status, 200);
  const refused = await handle(send(1), deps);
  assert.equal(refused.status, 429);
  assert.equal(codeOf(refused), 'PiiProxySendLimit');
  assert.equal(refused.headers['retry-after'], '20');
  assert.equal(calls.length, 3);
  assert.ok(logs.some((entry) => entry.refused === 'sends-per-minute'));
  const nextMinute = { ...deps, now: () => new Date('2026-12-23T23:59:00Z') };
  assert.equal((await handle(send(1), nextMinute)).status, 200);
});

test('send limit per day: holds across minutes and resets at the next UTC day', async () => {
  const { deps } = setup({ maxSendsPerDay: 1 });
  assert.equal((await handle(send(1), deps)).status, 200);
  const later = { ...deps, now: () => new Date('2026-12-23T23:59:30Z') };
  const refused = await handle(send(1), later);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers['retry-after'], '30');
  assert.equal((await handle(send(1), { ...deps, now: () => new Date('2026-12-24T00:00:00Z') })).status, 200);
});

test('a send stopped by the minute limit does not use up the day', async () => {
  const { deps, usageStore } = setup({ maxSendsPerMinute: 1, maxSendsPerDay: 10 });
  for (let i = 0; i < 4; i += 1) await handle(send(1), deps);
  assert.equal(usageStore.used.get('sends#2026-12-23'), 1);
});

test('scheduled sends: refused while a send limit is on, because they would be delivered in another window', async () => {
  const later = (sendAt) => post(SEND_PATHS[0], { campaignId: 1, recipientUserId: 'u_1', sendAt });
  for (const settings of [{ maxSendsPerMinute: 5 }, { maxSendsPerDay: 5 }]) {
    const { deps, calls, usageStore } = setup(settings);
    for (const sendAt of ['2027-01-01 09:00:00', null, '']) {
      const refused = await handle(later(sendAt), deps);
      assert.equal(refused.status, 403);
      assert.equal(codeOf(refused), 'PiiProxyScheduledSend');
    }
    assert.equal(calls.length, 0);
    assert.equal(usageStore.used.size, 0);
  }
  assert.equal((await handle(later('2027-01-01 09:00:00'), setup({}).deps)).status, 200);
});

test('profile write limits: counted per user, a batch passes whole or not at all', async () => {
  const { deps, calls } = setup({ maxProfileWritesPerDay: 1500 });
  assert.equal((await handle(write(1000), deps)).status, 200);
  const refused = await handle(write(501), deps);
  assert.equal(refused.status, 429);
  assert.equal(codeOf(refused), 'PiiProxyProfileWriteLimit');
  assert.equal((await handle(write(500), deps)).status, 200);
  assert.deepEqual(calls.map((call) => call.body.users.length), [1000, 500]);
});

test('sends and profile writes are counted apart', async () => {
  const { deps } = setup({ maxSendsPerMinute: 1, maxProfileWritesPerMinute: 1 });
  assert.equal((await handle(send(1), deps)).status, 200);
  assert.equal((await handle(write(1), deps)).status, 200);
});

test('fails closed: no send and no write when the counter cannot be read', async () => {
  const usageStore = { reserve: async () => { throw new Error('table down'); } };
  const { deps, calls } = setup({ maxSendsPerDay: 5, maxProfileWritesPerDay: 5 }, { usageStore });
  await assert.rejects(handle(send(1), deps), /table down/);
  await assert.rejects(handle(write(1), deps), /table down/);
  assert.equal(calls.length, 0);
});

test('read-only still refuses an approved campaign', async () => {
  const { deps, calls } = setup({ allowedSendCampaigns: [111] }, { readOnly: true });
  assert.equal(codeOf(await handle(send(111), deps)), 'PiiProxyReadOnly');
  assert.equal(calls.length, 0);
});

test('settings: a bad value stops the proxy instead of removing the limit', () => {
  for (const bad of [
    'not json', '[]', 'null',
    '{"maxSendsPerDay":-1}', '{"maxSendsPerDay":"5"}', '{"maxSendsPerMinute":1.5}', '{"maxSendsPerDay":null}',
    '{"allowedSendCampaigns":["111"]}', '{"allowedSendCampaigns":111}', '{"allowedWriteFields":[""]}',
    '{"maxSendPerDay":5}',
  ]) assert.throws(() => parseWriteControls(bad), /WRITE_CONTROLS/, bad);
});

test('settings: a counter is needed only when a volume limit is on', () => {
  assert.equal(needsCounter(controls({ allowedSendCampaigns: [1], allowedWriteFields: ['a'] })), false);
  for (const name of ['maxSendsPerMinute', 'maxSendsPerDay', 'maxProfileWritesPerMinute', 'maxProfileWritesPerDay']) {
    assert.equal(needsCounter(controls({ [name]: 1 })), true, name);
  }
});

test('health reports the write controls', async () => {
  const { deps } = setup({ allowedSendCampaigns: [111], maxSendsPerDay: 5 });
  const result = await handle({ method: 'GET', path: '/health', query: '', headers: { 'api-key': PROXY_KEY }, body: '' }, { ...deps, fetchImpl: async () => new Response('{}') });
  assert.deepEqual(JSON.parse(result.body).settings.writeControls, { ...NO_WRITE_CONTROLS, allowedSendCampaigns: [111], maxSendsPerDay: 5 });
});

test('usage store: reserve is one conditional update, so parallel requests cannot pass the limit together', async () => {
  const sent = [];
  let failure = null;
  const client = { send: async (command) => { sent.push(command.input); if (failure) throw failure; return {}; } };
  class Command { constructor(input) { this.input = input; } }
  const store = createUsageStore('table', client, { UpdateItemCommand: Command, GetItemCommand: Command }, () => NOW);
  assert.equal(await store.reserve('sends#2026-12-23', 10, 100, 1798156800), true);
  assert.deepEqual(sent[0].Key, { emailHash: { S: 'usage#sends#2026-12-23' } });
  assert.match(sent[0].ConditionExpression, /attribute_not_exists\(rowCount\) OR rowCount <= :room/);
  assert.equal(sent[0].ExpressionAttributeValues[':room'].N, '90');
  assert.equal(sent[0].ExpressionAttributeValues[':expiresAt'].N, '1798156800');
  // Larger than the whole limit: "no item yet" must not let it through.
  assert.equal(await store.reserve('sends#2026-12-23', 101, 100, 1798156800), false);
  assert.equal(sent.length, 1);
  failure = Object.assign(new Error('full'), { name: 'ConditionalCheckFailedException' });
  assert.equal(await store.reserve('sends#2026-12-23', 1, 100, 1798156800), false);
  failure = new Error('throttled');
  await assert.rejects(store.reserve('sends#2026-12-23', 1, 100, 1798156800), /throttled/);
});

test('a write stopped by the day limit gives the minute back, so a smaller one still passes', async () => {
  const { deps, calls } = setup({ maxProfileWritesPerMinute: 1000, maxProfileWritesPerDay: 1500 });
  assert.equal((await handle(write(1000), { ...deps, now: () => new Date('2026-12-23T10:00:00Z') })).status, 200);
  const next = { ...deps, now: () => new Date('2026-12-23T10:01:00Z') };
  const refused = await handle(write(1000), next);
  assert.equal(refused.status, 429);
  assert.equal(refused.headers['retry-after'], String(14 * 3600 - 60));
  assert.equal((await handle(write(500), next)).status, 200);
  assert.equal((await handle(write(1), next)).status, 429);
  assert.equal(calls.length, 2);
});

test('usage store: release takes the amount off the counter', async () => {
  const sent = [];
  class Command { constructor(input) { this.input = input; } }
  const store = createUsageStore('t', { send: async (c) => sent.push(c.input) }, { UpdateItemCommand: Command, GetItemCommand: Command });
  await store.release('sends#x', 3);
  assert.deepEqual(sent[0].Key, { emailHash: { S: 'usage#sends#x' } });
  assert.equal(sent[0].UpdateExpression, 'ADD rowCount :amount');
  assert.deepEqual(sent[0].ExpressionAttributeValues, { ':amount': { N: '-3' } });
});

test('one send reaches one user: a list or object as the user ID is refused', async () => {
  const { deps, calls, usageStore } = setup({ maxSendsPerDay: 5, maxProfileWritesPerDay: 5 });
  for (const id of [['a', 'b'], { a: 1 }, true, '', null]) {
    assert.equal((await handle(post(SEND_PATHS[0], { campaignId: 1, recipientUserId: id }), deps)).status, 403, JSON.stringify(id));
    assert.equal((await handle(post('/api/users/bulkUpdate', { users: [{ userId: id, dataFields: {} }] }), deps)).status, 403, JSON.stringify(id));
  }
  assert.equal(calls.length, 0);
  assert.equal(usageStore.used.size, 0);
  assert.equal((await handle(post(SEND_PATHS[0], { campaignId: 1, recipientUserId: 42 }), deps)).status, 200);
});

test('a body that is not a JSON object is a 400, with or without limits', async () => {
  const { deps, calls } = setup({});
  for (const path of [...SEND_PATHS, '/api/users/bulkUpdate']) {
    for (const raw of ['null', '5', '"x"', '[]', '', '{']) {
      const refused = await handle({ ...post(path, {}), body: raw }, deps);
      assert.equal(refused.status, 400, `${path} ${raw}`);
      assert.equal(codeOf(refused), 'BadJsonBody');
    }
  }
  assert.equal(calls.length, 0);
});
