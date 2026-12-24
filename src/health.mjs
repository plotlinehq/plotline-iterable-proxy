// GET /health: says which parts of the proxy work. Returns statuses only, never Iterable data.

import { NO_LIMITS } from './limits.mjs';
import { NO_WRITE_CONTROLS } from './writeControls.mjs';

const ITERABLE_PROBE_PATH = '/api/channels';
const ITERABLE_PROBE_TIMEOUT_MS = 10000;
// Any well-formed address works: the check only needs the table to answer.
const TABLE_PROBE_EMAIL = 'health-check@pii-proxy.invalid';

const passed = (detail) => ({ ok: true, detail });
const failed = (detail) => ({ ok: false, detail });

async function checkIterableApi(deps) {
  if (!deps.iterableApiKey) return failed('skipped: the Iterable key is not stored');
  try {
    const response = await deps.fetchImpl(`${deps.iterableBaseUrl}${ITERABLE_PROBE_PATH}`, {
      headers: { 'Api-Key': deps.iterableApiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(ITERABLE_PROBE_TIMEOUT_MS),
    });
    if (response.ok) return passed('Iterable accepted the key');
    if (response.status === 401) return failed('Iterable rejected the stored key (HTTP 401)');
    return failed(`Iterable answered HTTP ${response.status}`);
  } catch (error) {
    return failed(`Iterable could not be reached (${error.name})`);
  }
}

async function checkIdentityTable(deps) {
  if (!deps.identityStore) return passed('not configured: list members reported by email are left out');
  try {
    await deps.identityStore.lookup([TABLE_PROBE_EMAIL]);
    return passed('the email to user ID table answered');
  } catch (error) {
    return failed(`the email to user ID table could not be read (${error.name})`);
  }
}

export async function checkHealth(deps) {
  const [iterableApi, identityTable] = await Promise.all([checkIterableApi(deps), checkIdentityTable(deps)]);
  const checks = {
    iterableKey: deps.iterableApiKey ? passed('stored') : failed('the Iterable key is not stored in Secrets Manager'),
    iterableApi,
    identityTable,
  };
  const ok = Object.values(checks).every((check) => check.ok);
  return {
    status: ok ? 200 : 503,
    body: {
      ok,
      checks,
      settings: {
        readOnly: deps.readOnly === true,
        webhookForwarding: Boolean(deps.webhookForwardUrl),
        originSecretRequired: typeof deps.originSecret === 'string',
        webhookSecretChecked: typeof deps.webhookSecret === 'string',
        limits: deps.limits || NO_LIMITS,
        writeControls: deps.writeControls || NO_WRITE_CONTROLS,
        iterableRegion: deps.iterableBaseUrl.includes('.eu.') ? 'EU' : 'US',
      },
    },
  };
}
