// Shared-secret checks. Each optional secret is null when switched off, and '' when it is
// required but the customer has not stored a value yet: that refuses requests, never lets them in.

import { timingSafeEqual } from 'node:crypto';

export const ORIGIN_SECRET_HEADER = 'x-proxy-origin-secret';
export const WEBHOOK_SECRET_HEADER = 'x-plotline-webhook-secret';

export const OFF = 'off';
export const OK = 'ok';
export const NOT_STORED = 'not-stored';
export const WRONG = 'wrong';

export function secretsMatch(candidate, expected) {
  const a = Buffer.from(String(candidate || ''));
  const b = Buffer.from(String(expected || ''));
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function check(candidates, expected) {
  if (expected === null || expected === undefined) return OFF;
  if (expected === '') return NOT_STORED;
  return candidates.some((candidate) => secretsMatch(candidate, expected)) ? OK : WRONG;
}

// Plotline accepts the secret as the Basic password or, with no password, as the user.
function basicCandidates(authorization) {
  const match = /^basic\s+(\S+)$/i.exec(authorization || '');
  if (!match) return [];
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon < 0 ? [decoded] : [decoded.slice(colon + 1), decoded.slice(0, colon)];
}

export const checkOrigin = (headers, expected) => check([headers[ORIGIN_SECRET_HEADER]], expected);

export const checkWebhookSecret = (headers, expected) =>
  check([headers[WEBHOOK_SECRET_HEADER], ...basicCandidates(headers.authorization)], expected);
