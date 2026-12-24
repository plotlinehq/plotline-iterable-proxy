// The Lambda entry point end to end, with AWS and Iterable replaced by fakes.
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { beforeEach, test } from 'node:test';
import { gunzipSync } from 'node:zlib';

const DYNAMODB = `
export class DynamoDBClient { send(command) { return globalThis.fakeTable(command); } }
class Command { constructor(input) { this.input = input; } }
export class GetItemCommand extends Command {}
export class UpdateItemCommand extends Command {}
export class BatchGetItemCommand extends Command {}
export class BatchWriteItemCommand extends Command {}`;
const SECRETS = `
export class SecretsManagerClient { async send(command) { return { SecretString: globalThis.fakeSecrets[command.input.SecretId] }; } }
export class GetSecretValueCommand { constructor(input) { this.input = input; } }`;
const HOOKS = `
const sources = ${JSON.stringify({ '@aws-sdk/client-dynamodb': DYNAMODB, '@aws-sdk/client-secrets-manager': SECRETS })};
export const resolve = (name, context, next) => sources[name]
  ? { url: 'data:text/javascript,' + encodeURIComponent(sources[name]), shortCircuit: true }
  : next(name, context);`;
register(`data:text/javascript,${encodeURIComponent(HOOKS)}`);

globalThis.awslambda = {
  streamifyResponse: (fn) => fn,
  HttpResponseStream: { from: (stream, meta) => Object.assign(stream, meta) },
};

const ENV = {
  ITERABLE_KEY_SECRET_ARN: 'iterable',
  PROXY_KEY_SECRET_ARN: 'proxy',
  ITERABLE_BASE_URL: 'https://api.iterable.com',
  IDENTITY_TABLE: 'table',
  READ_ONLY: 'false',
};
const OPTIONAL_ENV = ['WRITE_CONTROLS', 'MAX_ROWS_PER_DAY', 'MAX_EXPORT_HOURS', 'MAX_ROWS_PER_REQUEST', 'PLOTLINE_WEBHOOK_URL'];
let load = 0;
let calls;

beforeEach(() => {
  for (const name of OPTIONAL_ENV) delete process.env[name];
  Object.assign(process.env, ENV);
  calls = [];
  globalThis.fakeSecrets = { iterable: 'iterable-key', proxy: 'proxy-key' };
  globalThis.fakeTable = async () => ({});
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('{"code":"Success"}');
  };
});

// Every load is a cold start with its own settings.
const coldStart = async (env = {}) => {
  Object.assign(process.env, env);
  load += 1;
  return (await import(`../src/index.mjs?load=${load}`)).handler;
};
const responseStream = () => {
  const chunks = [];
  return {
    chunks,
    write: (chunk) => chunks.push(Buffer.from(chunk)) > 0,
    end() { this.ended = true; },
    destroy() { this.destroyed = true; },
    once() {},
  };
};
const event = (method, rawPath, body, extra = {}) => ({
  rawPath,
  requestContext: { http: { method } },
  headers: { 'Api-Key': 'proxy-key', 'Accept-Encoding': 'gzip' },
  body,
  ...extra,
});
const run = async (handler, request) => {
  const stream = responseStream();
  await handler(request, stream);
  return stream;
};
const sendBody = JSON.stringify({ campaignId: 111, recipientUserId: 'u_1' });

test('a send with no limits set reaches Iterable with the stored key and uses no counter', async () => {
  globalThis.fakeTable = async () => assert.fail('the table must not be used');
  const stream = await run(await coldStart(), event('POST', '/api/email/target', sendBody));
  assert.equal(stream.statusCode, 200);
  assert.equal(stream.ended, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.headers['Api-Key'], 'iterable-key');
});

test('a base64 body is decoded before the checks', async () => {
  const handler = await coldStart({ WRITE_CONTROLS: '{"allowedSendCampaigns":[222]}' });
  const encoded = event('POST', '/api/email/target', Buffer.from(sendBody).toString('base64'), { isBase64Encoded: true });
  assert.equal((await run(handler, encoded)).statusCode, 403);
  assert.equal(calls.length, 0);
});

test('a send limit counts in the configured table and refuses with 429', async () => {
  const updates = [];
  globalThis.fakeTable = async ({ input }) => {
    updates.push(input);
    if (updates.length > 1) throw Object.assign(new Error('full'), { name: 'ConditionalCheckFailedException' });
    return {};
  };
  const handler = await coldStart({ WRITE_CONTROLS: '{"maxSendsPerDay":1}' });
  assert.equal((await run(handler, event('POST', '/api/email/target', sendBody))).statusCode, 200);
  const refused = await run(handler, event('POST', '/api/email/target', sendBody));
  assert.equal(refused.statusCode, 429);
  assert.ok(Number(refused.headers['retry-after']) > 0);
  assert.equal(updates[0].TableName, 'table');
  assert.equal(calls.length, 1);
});

test('the table is down: 502, nothing reaches Iterable, and the answer does not carry the error', async () => {
  globalThis.fakeTable = async () => { throw new Error('internal detail'); };
  const stream = await run(await coldStart({ WRITE_CONTROLS: '{"maxSendsPerDay":1}' }), event('POST', '/api/email/target', sendBody));
  assert.equal(stream.statusCode, 502);
  assert.equal(Buffer.concat(stream.chunks).toString().includes('internal detail'), false);
  assert.equal(calls.length, 0);
});

test('settings that cannot work refuse every request', async () => {
  for (const env of [
    { WRITE_CONTROLS: '{"maxSendsPerDay":-1}' },
    { WRITE_CONTROLS: '{"maxSendsPerDay":1}', IDENTITY_TABLE: '' },
    { ITERABLE_BASE_URL: 'https://example.com' },
    { PROXY_KEY_SECRET_ARN: '' },
  ]) {
    Object.assign(process.env, ENV);
    delete process.env.WRITE_CONTROLS;
    const stream = await run(await coldStart(env), event('POST', '/api/email/target', sendBody));
    assert.equal(stream.statusCode, 502, JSON.stringify(env));
  }
  assert.equal(calls.length, 0);
});

test('an export streams compressed, and a broken row cuts the download instead of ending it', async () => {
  const handler = await coldStart();
  const exportEvent = event('GET', '/api/export/data.json', undefined, { rawQueryString: 'dataTypeName=customEvent' });
  globalThis.fetch = async () => new Response('{"userId":"u_1","eventName":"x"}\n');
  const good = await run(handler, exportEvent);
  assert.equal(good.statusCode, 200);
  assert.equal(good.ended, true);
  assert.match(gunzipSync(Buffer.concat(good.chunks)).toString(), /u_1/);
  globalThis.fetch = async () => new Response('{"userId":"u_1","eventName":"x"}\nnot json\n');
  const broken = await run(await coldStart(), exportEvent);
  assert.equal(broken.destroyed, true);
  assert.notEqual(broken.ended, true);
});

const identityStore = async (send) => (await import('../src/identity.mjs')).createIdentityStore('table', { send });
const EMAILS = Array.from({ length: 230 }, (_, i) => `person${i}@example.com`);

test('identity table: saves hashes only, in batches of 25, and retries what DynamoDB left over', async () => {
  const batches = [];
  const store = await identityStore(async ({ input }) => {
    const requests = input.RequestItems.table;
    batches.push(requests);
    return batches.length === 1 ? { UnprocessedItems: { table: requests.slice(0, 2) } } : {};
  });
  await store.save([...EMAILS.slice(0, 30).map((email, i) => ({ email, userId: i + 1 })), { email: '', userId: 'x' }, { email: 'a@b.co' }]);
  assert.deepEqual(batches.map((batch) => batch.length), [25, 2, 5]);
  assert.equal(JSON.stringify(batches).includes('@'), false);
});

test('identity table: a save that never completes fails instead of losing entries', async () => {
  const store = await identityStore(async ({ input }) => ({ UnprocessedItems: input.RequestItems }));
  await assert.rejects(store.save([{ email: 'a@b.co', userId: 'u' }]), /did not complete/);
});

test('identity table: looks up in batches of 100, retries leftovers, and leaves unknown emails out', async () => {
  const sizes = [];
  const store = await identityStore(async ({ input }) => {
    const keys = input.RequestItems.table.Keys;
    sizes.push(keys.length);
    const answered = sizes.length === 1 ? keys.slice(1) : keys;
    return {
      Responses: { table: answered.map((key) => ({ ...key, userId: { S: `u-${key.emailHash.S.slice(0, 6)}` } })) },
      UnprocessedKeys: sizes.length === 1 ? { table: { Keys: keys.slice(0, 1) } } : {},
    };
  });
  assert.equal((await store.lookup([...EMAILS, EMAILS[0]])).size, 230);
  assert.deepEqual(sizes, [100, 1, 100, 30]);
  const empty = await identityStore(async () => ({}));
  assert.equal((await empty.lookup(['a@b.co'])).size, 0);
});

test('a webhook whose body is not usable never breaks the proxy or reaches Plotline', async () => {
  const handler = await coldStart({ PLOTLINE_WEBHOOK_URL: 'https://plotline.example/hook' });
  for (const body of ['', '{', 'null']) {
    assert.equal((await run(handler, event('POST', '/webhook', body))).statusCode, 400, body);
  }
  assert.equal(calls.length, 0);
});
