// Limits on what Plotline can send and write through the proxy. Everything is off by default:
// an empty list allows all, and 0 means no limit. A refused request never reaches Iterable.

const MINUTE_S = 60;
const DAY_S = 24 * 60 * 60;
// How long a counter outlives its window before DynamoDB removes it.
const COUNTER_KEEP_S = DAY_S;
const USER_ENTRY_KEYS = new Set(['userId', 'dataFields', 'mergeNestedObjects', 'preferUserId']);

export const NO_WRITE_CONTROLS = Object.freeze({
  allowedSendCampaigns: Object.freeze([]),
  allowedWriteFields: Object.freeze([]),
  maxSendsPerMinute: 0,
  maxSendsPerDay: 0,
  maxProfileWritesPerMinute: 0,
  maxProfileWritesPerDay: 0,
});

const isLimit = (value) => Number.isSafeInteger(value) && value >= 0;
const isListOf = (check) => (value) => Array.isArray(value) && value.every(check);
const VALID = {
  allowedSendCampaigns: isListOf((id) => Number.isSafeInteger(id) && id > 0),
  allowedWriteFields: isListOf((name) => typeof name === 'string' && name.trim() !== ''),
  maxSendsPerMinute: isLimit,
  maxSendsPerDay: isLimit,
  maxProfileWritesPerMinute: isLimit,
  maxProfileWritesPerDay: isLimit,
};

// A setting that cannot be read stops the proxy: it must never turn into "no limit".
export function parseWriteControls(raw) {
  if (!raw) return NO_WRITE_CONTROLS;
  let settings;
  try {
    settings = JSON.parse(raw);
  } catch {
    throw new Error('WRITE_CONTROLS is not valid JSON');
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('WRITE_CONTROLS must be an object');
  for (const [name, value] of Object.entries(settings)) {
    if (!Object.hasOwn(VALID, name) || !VALID[name](value)) throw new Error(`WRITE_CONTROLS has a bad value for ${name}`);
  }
  return Object.freeze({ ...NO_WRITE_CONTROLS, ...settings });
}

export const needsCounter = (controls) =>
  [controls.maxSendsPerMinute, controls.maxSendsPerDay, controls.maxProfileWritesPerMinute, controls.maxProfileWritesPerDay].some(
    (limit) => limit > 0,
  );

export const campaignAllowed = (body, controls) =>
  controls.allowedSendCampaigns.length === 0 || controls.allowedSendCampaigns.includes(body.campaignId);

// Sends count when they are requested, so one scheduled for later would be delivered outside the window it counted in.
export const scheduledSendRefused = (body, controls) =>
  body.sendAt !== undefined && (controls.maxSendsPerMinute > 0 || controls.maxSendsPerDay > 0);

// With a field list set, a user entry may hold only those fields and the keys that address the user.
export function fieldsAllowed(users, controls) {
  if (controls.allowedWriteFields.length === 0) return true;
  const allowed = new Set(controls.allowedWriteFields);
  return users.every(
    ({ dataFields = {}, ...entry }) =>
      dataFields !== null &&
      typeof dataFields === 'object' &&
      !Array.isArray(dataFields) &&
      Object.keys(entry).every((key) => USER_ENTRY_KEYS.has(key)) &&
      Object.keys(dataFields).every((name) => allowed.has(name)),
  );
}

async function reserve(kind, amount, perMinute, perDay, store, now) {
  const seconds = Math.floor(now.getTime() / 1000);
  const iso = now.toISOString();
  // The minute goes first, so a request it stops does not use up the day.
  const windows = [
    { name: 'per-minute', limit: perMinute, length: MINUTE_S, key: `${kind}#${iso.slice(0, 16)}` },
    { name: 'per-day', limit: perDay, length: DAY_S, key: `${kind}#${iso.slice(0, 10)}` },
  ].filter((window) => window.limit > 0);
  for (const window of windows) {
    const secondsLeft = window.length - (seconds % window.length);
    const expiresAt = seconds + secondsLeft + COUNTER_KEEP_S;
    if (!(await store.reserve(window.key, amount, window.limit, expiresAt))) {
      // Nothing is sent, so the minute this request already counted in gets its amount back.
      for (const earlier of windows.slice(0, windows.indexOf(window))) await store.release(earlier.key, amount);
      return { refused: `${kind}-${window.name}`, secondsLeft };
    }
  }
  return null;
}

// Both count before the call to Iterable. They return null, or which limit was reached.
export const reserveSend = (controls, store, now) =>
  reserve('sends', 1, controls.maxSendsPerMinute, controls.maxSendsPerDay, store, now);

export const reserveProfileWrites = (users, controls, store, now) =>
  users === 0
    ? null
    : reserve('profile-writes', users, controls.maxProfileWritesPerMinute, controls.maxProfileWritesPerDay, store, now);
