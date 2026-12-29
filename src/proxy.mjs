// Request routing. Only the routes listed here reach Iterable; everything else
// is refused. No route returns an email address, phone number or device token.

import { checkHealth } from './health.mjs';
import { NO_LIMITS, dailyLimitReached, limitExportWindow, limitRows } from './limits.mjs';
import { NOT_STORED, WRONG, checkOrigin, checkWebhookSecret, secretsMatch } from './secrets.mjs';
import { sanitizeEvent, sanitizeUser, sanitizeWebhook, userIdIsPersonal } from './sanitize.mjs';
import {
  NO_WRITE_CONTROLS,
  campaignAllowed,
  fieldsAllowed,
  reserveProfileWrites,
  reserveSend,
  scheduledSendRefused,
} from './writeControls.mjs';

const JSON_HEADERS = { 'content-type': 'application/json' };
const NDJSON_HEADERS = { 'content-type': 'application/x-ndjson' };
const TEXT_HEADERS = { 'content-type': 'text/plain' };

const EMAIL_VALUE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const EMAIL_IN_TEXT = /[^@\s"'<>,;]+@[^@\s"'<>,;]+\.[A-Za-z]{2,}/g;

// Project metadata: no end-user data. Staff emails (createdByUserId and the
// like) are still stripped by scrubMetadata.
const METADATA_ROUTES = [
  /^\/api\/lists$/,
  /^\/api\/campaigns$/,
  /^\/api\/campaigns\/\d+$/,
  /^\/api\/templates$/,
  /^\/api\/templates\/(email|sms|push|inapp)\/get$/,
  /^\/api\/messageTypes$/,
  /^\/api\/channels$/,
];
const SEND_ROUTES = new Set(['/api/email/target', '/api/sms/target', '/api/push/target']);
const BULK_UPDATE_ROUTE = '/api/users/bulkUpdate';
const LIST_USERS_ROUTE = '/api/lists/getUsers';
const EXPORT_ROUTE = '/api/export/data.json';
const USER_ROUTE = /^\/api\/users\/byUserId\/[^/]+$/;
const WEBHOOK_ROUTE = '/webhook';
const HEALTH_ROUTE = '/health';
// Called by this function only; Plotline cannot reach it (see the route list in handle).
const EMAIL_LOOKUP_ROUTE = '/api/users/getByEmail';
const MEMBER_BATCH = 100;
const LOOKUP_CONCURRENCY = 4;
const LOOKUP_MAX_ATTEMPTS = 5;
const LOOKUP_RETRY_MS = 1000;
const IDENTITY_SAVE_BATCH = 500;

const USER_EXPORT_TYPE = 'user';
const EVENT_EXPORT_TYPES = new Set(['customEvent', 'purchase', 'emailSubscribe', 'emailUnSubscribe']);

const json = (status, body, extraHeaders = {}) => ({
  status,
  headers: { ...JSON_HEADERS, ...extraHeaders },
  body: JSON.stringify(body),
});
export const acceptsGzip = (headers) => /\bgzip\b/i.test(headers['accept-encoding'] || '');

// AWS ends a cut stream like a finished one. Only the missing end of a gzip body shows the caller
// that rows are missing, so row downloads are never sent uncompressed.
const gzipRefusal = (request) =>
  acceptsGzip(request.headers)
    ? null
    : json(406, { msg: 'Row downloads need the header Accept-Encoding: gzip', code: 'PiiProxyGzipRequired' });
const blocked = (reason, code = 'PiiProxyBlocked') => json(403, { msg: reason, code });

const notConfigured = (what) => json(503, { msg: `${what} is not stored in the PII proxy yet`, code: 'PiiProxyNotConfigured' });

// Refuses a request that did not come through the customer's own front door (such as Cloudflare).
function originRefusal(request, deps) {
  const result = checkOrigin(request.headers, deps.originSecret);
  if (result === NOT_STORED) return notConfigured('The origin secret');
  if (result !== WRONG) return null;
  deps.log({ refused: 'origin-secret', method: request.method });
  return json(403, { msg: 'Requests must come through the configured front door', code: 'PiiProxyOrigin' });
}

function webhookRefusal(request, deps) {
  const result = checkWebhookSecret(request.headers, deps.webhookSecret);
  if (result === NOT_STORED) return notConfigured('The webhook secret');
  if (result !== WRONG) return null;
  deps.log({ route: WEBHOOK_ROUTE, refused: 'webhook-secret' });
  return json(401, { msg: 'Invalid webhook secret', code: 'BadWebhookSecret' });
}

// Template bodies are the brand's own content (footers carry support addresses),
// and Plotline needs them intact, so they are the one place text is left as is.
const TEMPLATE_BODY_KEYS = new Set(['html', 'plainText']);

function scrubMetadata(value, key = '') {
  if (Array.isArray(value)) return value.map((item) => scrubMetadata(item, key)).filter((v) => v !== undefined);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .map(([k, v]) => [k, scrubMetadata(v, k)])
        .filter(([, v]) => v !== undefined),
    );
  }
  if (typeof value !== 'string' || TEMPLATE_BODY_KEYS.has(key)) return value;
  if (EMAIL_VALUE.test(value.trim())) return undefined;
  return value.replace(EMAIL_IN_TEXT, '[redacted]');
}

// Returns null for anything that is not a JSON object.
function parseObject(raw) {
  try {
    const value = JSON.parse(raw || '');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// One ID, never a list, so one counted send or write is one user.
const isUserId = (value) => (typeof value === 'string' || typeof value === 'number') && Boolean(value);

const redactText = (text) => String(text).replace(EMAIL_IN_TEXT, '[redacted]');

function retryHeaders(response) {
  const retryAfter = response.headers.get('retry-after');
  return retryAfter ? { 'retry-after': retryAfter } : {};
}

async function upstreamError(response) {
  const text = await response.text();
  return {
    status: response.status,
    headers: { ...JSON_HEADERS, ...retryHeaders(response) },
    body: redactText(text),
  };
}

// Yields complete lines from a byte stream without holding the whole body.
async function* lines(byteStream) {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of byteStream) {
    pending += decoder.decode(chunk, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      yield pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending !== '') yield pending;
}

function createRoutes(deps) {
  const { iterableBaseUrl, iterableApiKey, config, fetchImpl, log, identityStore, limits = NO_LIMITS, usageStore } = deps;
  const { writeControls = NO_WRITE_CONTROLS, now = () => new Date() } = deps;

  const callIterable = (path, query, init = {}) =>
    fetchImpl(`${iterableBaseUrl}${path}${query ? `?${query}` : ''}`, {
      ...init,
      headers: { 'Api-Key': iterableApiKey, accept: 'application/json', ...(init.headers || {}) },
    });

  const metadata = async (request) => {
    const response = await callIterable(request.path, request.query);
    if (!response.ok) return upstreamError(response);
    return json(200, scrubMetadata(await response.json()));
  };

  const overLimit = ({ refused, secondsLeft }, what, code) => {
    log({ refused });
    return json(429, { msg: `The limit on ${what} of this PII proxy is reached`, code }, { 'retry-after': String(secondsLeft) });
  };

  const send = async (request) => {
    const body = parseObject(request.body);
    if (!body) return json(400, { msg: 'Body is not a JSON object', code: 'BadJsonBody' });
    if (!isUserId(body.recipientUserId) || body.recipientEmail !== undefined) {
      return blocked('Sends must be addressed by recipientUserId only');
    }
    if (!campaignAllowed(body, writeControls)) {
      log({ refused: 'campaign-not-allowed', route: request.path });
      return blocked('This campaign is not on the approved list of the PII proxy', 'PiiProxyCampaignNotAllowed');
    }
    if (scheduledSendRefused(body, writeControls)) {
      log({ refused: 'scheduled-send', route: request.path });
      return blocked('Scheduled sends (sendAt) are refused while a send limit is on', 'PiiProxyScheduledSend');
    }
    const reached = await reserveSend(writeControls, usageStore, now());
    if (reached) return overLimit(reached, 'sends', 'PiiProxySendLimit');
    const response = await callIterable(request.path, '', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    if (!response.ok) return upstreamError(response);
    return { status: response.status, headers: JSON_HEADERS, body: redactText(await response.text()) };
  };

  const bulkUpdate = async (request) => {
    const body = parseObject(request.body);
    if (!body) return json(400, { msg: 'Body is not a JSON object', code: 'BadJsonBody' });
    const users = Array.isArray(body.users) ? body.users : null;
    if (!users || users.some((user) => !user || !isUserId(user.userId) || user.email !== undefined)) {
      return blocked('bulkUpdate users must be addressed by userId only');
    }
    if (!fieldsAllowed(users, writeControls)) {
      log({ refused: 'field-not-allowed', route: request.path });
      return blocked('The write holds a profile field that is not on the approved list of the PII proxy', 'PiiProxyFieldNotAllowed');
    }
    const reached = await reserveProfileWrites(users.length, writeControls, usageStore, now());
    if (reached) return overLimit(reached, 'profile writes', 'PiiProxyProfileWriteLimit');
    const response = await callIterable(request.path, '', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    if (!response.ok) return upstreamError(response);
    return { status: response.status, headers: JSON_HEADERS, body: redactText(await response.text()) };
  };

  // Asks Iterable which user an email belongs to. Runs only inside this function.
  const resolveByEmail = async (email) => {
    for (let attempt = 0; attempt < LOOKUP_MAX_ATTEMPTS; attempt += 1) {
      const response = await callIterable(EMAIL_LOOKUP_ROUTE, new URLSearchParams({ email }).toString());
      if (response.status === 429) {
        await new Promise((resolve) => setTimeout(resolve, LOOKUP_RETRY_MS * (attempt + 1)));
        continue;
      }
      if (!response.ok) return '';
      const decoded = await response.json();
      return decoded?.user?.userId ? String(decoded.user.userId) : '';
    }
    return '';
  };

  // Turns a batch of member emails into user IDs: table first, Iterable for the rest.
  const resolveMembers = async (emails, counts) => {
    if (!identityStore) {
      counts.dropped += emails.length;
      return [];
    }
    const known = await identityStore.lookup(emails);
    const missing = emails.filter((email) => !known.has(email));
    const learned = [];
    for (let i = 0; i < missing.length; i += LOOKUP_CONCURRENCY) {
      const slice = missing.slice(i, i + LOOKUP_CONCURRENCY);
      const userIds = await Promise.all(slice.map(resolveByEmail));
      slice.forEach((email, index) => {
        if (userIds[index]) learned.push({ email, userId: userIds[index] });
      });
    }
    if (learned.length > 0) await identityStore.save(learned);
    counts.fromTable += known.size;
    counts.fromIterable += learned.length;
    counts.dropped += missing.length - learned.length;
    const resolved = [...known.values(), ...learned.map((pair) => pair.userId)];
    const safe = resolved.filter((userId) => !userIdIsPersonal(userId));
    counts.dropped += resolved.length - safe.length;
    return safe;
  };

  const limited = (rows) => limitRows(rows, limits, usageStore, log);
  const dailyRefusal = async () => {
    if (!(await dailyLimitReached(limits, usageStore))) return null;
    log({ refused: 'daily-row-limit' });
    return json(429, { msg: 'The daily row limit of this PII proxy is reached', code: 'PiiProxyDailyLimit' });
  };

  const listUsers = async (request) => {
    const refusal = await dailyRefusal();
    if (refusal) return refusal;
    const params = new URLSearchParams(request.query);
    params.set('preferUserId', 'true');
    const response = await callIterable(request.path, params.toString());
    if (!response.ok) return upstreamError(response);
    async function* members() {
      const counts = { userIds: 0, fromTable: 0, fromIterable: 0, dropped: 0 };
      let emails = [];
      for await (const line of lines(response.body)) {
        const member = line.trim();
        if (member === '') continue;
        // A member Iterable reports by email is never forwarded as an email.
        if (!member.includes('@')) {
          counts.userIds += 1;
          yield `${member}\n`;
          continue;
        }
        emails.push(member);
        if (emails.length >= MEMBER_BATCH) {
          for (const userId of await resolveMembers(emails, counts)) yield `${userId}\n`;
          emails = [];
        }
      }
      for (const userId of await resolveMembers(emails, counts)) yield `${userId}\n`;
      log({ route: LIST_USERS_ROUTE, ...counts });
    }
    return { status: 200, headers: TEXT_HEADERS, body: limited(members()) };
  };

  const user = async (request) => {
    const response = await callIterable(request.path, '');
    if (!response.ok) return upstreamError(response);
    const decoded = await response.json();
    if (!decoded || !decoded.user || userIdIsPersonal(decoded.user.userId)) return json(200, {});
    return json(200, {
      user: { userId: decoded.user.userId, dataFields: sanitizeUser(decoded.user.dataFields, config) },
    });
  };

  const exportData = async (request) => {
    const params = new URLSearchParams(request.query);
    const dataType = params.get('dataTypeName') || '';
    const isUser = dataType === USER_EXPORT_TYPE;
    if (!isUser && !EVENT_EXPORT_TYPES.has(dataType)) {
      return blocked(`Export of dataTypeName "${dataType}" is not allowed`);
    }
    const window = limitExportWindow(params, limits.maxExportHours);
    if (window.error) return json(400, { msg: window.error, code: 'PiiProxyExportWindow' });
    const refusal = await dailyRefusal();
    if (refusal) return refusal;
    const response = await callIterable(request.path, window.params.toString());
    if (!response.ok) return upstreamError(response);
    async function* rows() {
      let kept = 0;
      let dropped = 0;
      let pairs = [];
      for await (const line of lines(response.body)) {
        if (line.trim() === '') continue;
        // An unparseable row throws here, which cuts the stream: it is never
        // passed through raw, and the caller sees a broken download.
        const row = JSON.parse(line);
        const clean = isUser ? sanitizeUser(row, config) : sanitizeEvent(row, config);
        if (isUser && identityStore && row.email && row.userId && clean !== null) {
          pairs.push({ email: row.email, userId: row.userId });
          if (pairs.length >= IDENTITY_SAVE_BATCH) {
            await identityStore.save(pairs);
            pairs = [];
          }
        }
        if (clean === null) {
          dropped += 1;
          continue;
        }
        kept += 1;
        yield `${JSON.stringify(clean)}\n`;
      }
      if (pairs.length > 0) await identityStore.save(pairs);
      log({ route: EXPORT_ROUTE, dataType, kept, dropped });
    }
    return { status: 200, headers: NDJSON_HEADERS, body: limited(rows()) };
  };

  return { metadata, send, bulkUpdate, listUsers, user, exportData };
}

// Iterable -> this Lambda -> Plotline. The email is removed before forwarding.
async function forwardWebhook(request, deps) {
  if (!deps.webhookForwardUrl) return json(404, { msg: 'Webhook forwarding is not configured' });
  const body = parseObject(request.body);
  if (!body) return json(400, { msg: 'Body is not a JSON object', code: 'BadJsonBody' });
  const headers = { ...JSON_HEADERS };
  for (const name of ['authorization', 'x-plotline-webhook-secret']) {
    if (request.headers[name]) headers[name] = request.headers[name];
  }
  const clean = sanitizeWebhook(body, deps.config);
  if (clean === null) {
    deps.log({ route: WEBHOOK_ROUTE, dropped: 'userId is an email address' });
    return json(202, { msg: 'Dropped: the userId is an email address' });
  }
  const response = await deps.fetchImpl(deps.webhookForwardUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(clean),
  });
  // Event name and Plotline's status only, so a delivery can be confirmed from the logs.
  deps.log({ route: WEBHOOK_ROUTE, event: String(body.eventName || ''), forwardedStatus: response.status });
  return { status: response.status, headers: JSON_HEADERS, body: await response.text() };
}

// request: { method, path, query, headers (lower-cased names), body }
// returns: { status, headers, body } where body is a string or an async iterable of strings.
export async function handle(request, deps) {
  const { method, path } = request;
  const refusal = originRefusal(request, deps);
  if (refusal) return refusal;
  if (method === 'POST' && path === WEBHOOK_ROUTE) {
    return webhookRefusal(request, deps) || forwardWebhook(request, deps);
  }

  if (!secretsMatch(request.headers['api-key'], deps.proxyKey)) {
    return json(401, { msg: 'Invalid API key', code: 'BadApiKey' });
  }
  if (method === 'GET' && path === HEALTH_ROUTE) {
    const health = await checkHealth(deps);
    return json(health.status, health.body);
  }
  if (!deps.iterableApiKey) {
    return json(503, { msg: 'The Iterable key is not stored in the PII proxy yet', code: 'PiiProxyNotConfigured' });
  }
  const routes = createRoutes(deps);
  if (method === 'GET') {
    if (METADATA_ROUTES.some((route) => route.test(path))) return routes.metadata(request);
    if (path === LIST_USERS_ROUTE) return gzipRefusal(request) || routes.listUsers(request);
    if (path === EXPORT_ROUTE) return gzipRefusal(request) || routes.exportData(request);
    if (USER_ROUTE.test(path)) return routes.user(request);
  }
  if (method === 'POST') {
    if (deps.readOnly && (SEND_ROUTES.has(path) || path === BULK_UPDATE_ROUTE)) {
      deps.log({ refused: 'read-only', method, route: path });
      return json(403, { msg: 'The PII proxy is in read-only mode', code: 'PiiProxyReadOnly' });
    }
    if (SEND_ROUTES.has(path)) return routes.send(request);
    if (path === BULK_UPDATE_ROUTE) return routes.bulkUpdate(request);
  }
  // Path only: an email lookup carries the address in the query string.
  deps.log({ refused: 'not-allowed', method, route: path.replace(/\/byUserId\/.*/, '/byUserId/{id}') });
  return blocked(`${method} ${path} is not allowed through the PII proxy`);
}
