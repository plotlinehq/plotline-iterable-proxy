// AWS Lambda entry point (Function URL, response streaming).
// The Iterable API key is read from Secrets Manager and never leaves this function.

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

import { createIdentityStore } from './identity.mjs';
import { createHandler } from './lambda.mjs';
import { parseConfig } from './sanitize.mjs';

const REQUIRED_ENV = ['ITERABLE_KEY_SECRET_ARN', 'PROXY_KEY_SECRET_ARN', 'ITERABLE_BASE_URL'];
const ALLOWED_ITERABLE_HOSTS = new Set(['https://api.iterable.com', 'https://api.eu.iterable.com']);

let cachedDeps = null;

async function loadDeps() {
  if (cachedDeps) return cachedDeps;
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (missing.length > 0) throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  if (!ALLOWED_ITERABLE_HOSTS.has(process.env.ITERABLE_BASE_URL)) {
    throw new Error('ITERABLE_BASE_URL must be an Iterable API host');
  }
  const secrets = new SecretsManagerClient({});
  const readSecret = async (arn) =>
    ((await secrets.send(new GetSecretValueCommand({ SecretId: arn }))).SecretString || '').trim();
  const [iterableApiKey, proxyKey] = await Promise.all([
    readSecret(process.env.ITERABLE_KEY_SECRET_ARN),
    readSecret(process.env.PROXY_KEY_SECRET_ARN),
  ]);
  if (!iterableApiKey || !proxyKey)
    throw new Error('Both the Iterable key and the proxy key secrets must have a value');

  cachedDeps = Object.freeze({
    iterableBaseUrl: process.env.ITERABLE_BASE_URL,
    iterableApiKey,
    proxyKey,
    config: parseConfig(process.env.FILTER_CONFIG),
    webhookForwardUrl: process.env.PLOTLINE_WEBHOOK_URL || '',
    readOnly: process.env.READ_ONLY === 'true',
    // Optional email -> userId table; without it, email-only list members are left out.
    identityStore: process.env.IDENTITY_TABLE ? createIdentityStore(process.env.IDENTITY_TABLE) : null,
    fetchImpl: fetch,
    // Counts only. Row contents are never logged.
    log: (entry) => console.log(JSON.stringify(entry)),
  });
  return cachedDeps;
}

export const handler = createHandler(loadDeps);
