// PII filter. Every Iterable response that carries user data passes through
// here before it leaves this Lambda. Nothing in this file talks to the network.

const DENIED_KEYS = new Set([
  'email',
  'emaildomain',
  'phonenumber',
  'phone',
  'phone_number',
  'first_name',
  'firstname',
  'last_name',
  'lastname',
  'full_name',
  'fullname',
  'ip',
  'ip_address',
  'address1',
  'address2',
  'street',
  'city',
  'zip',
  'zipcode',
  'zip_code',
  'postal_code',
  'postcode',
  'latitude',
  'longitude',
  'dob',
  'dateofbirth',
  'date_of_birth',
  'birthday',
  'birthdate',
  'token',
  'deviceid',
  'identifierforvendor',
  'ssn',
  'password',
  'idfa',
  'idfv',
  'gaid',
  'useragent',
  'user_agent',
  'browsertoken',
]);

// Matched against the key collapsed to [a-z0-9], so camelCase, snake_case and
// "Spaced Keys" all collapse to the same form.
const DENIED_FRAGMENTS = [
  'emailaddress',
  'emailid',
  'phonenumber',
  'phoneno',
  'mobilenumber',
  'mobileno',
  'cellphone',
  'telephone',
  'msisdn',
  'firstname',
  'lastname',
  'fullname',
  'middlename',
  'givenname',
  'familyname',
  'surname',
  'dateofbirth',
  'birthday',
  'birthdate',
  'ipaddress',
  'streetaddress',
  'homeaddress',
  'postaladdress',
  'mailingaddress',
  'zipcode',
  'postalcode',
  'postcode',
  'latitude',
  'longitude',
  'devicetoken',
  'pushtoken',
  'fcmtoken',
  'apnstoken',
  'appinstanceid',
  'advertisingid',
  'socialsecurity',
  'password',
  'passwd',
  'passportnumber',
  'nationalid',
  'iban',
  'accountnumber',
  'sortcode',
  'routingnumber',
  'cardnumber',
  'taxid',
];
const DENIED_SUFFIXES = ['email', 'phone', 'mobile', 'cell', 'ssn'];
const DENIED_PREFIXES = [
  'itblinternal',
  'address',
  'addresses',
  'default_address',
  'shipping_address',
  'billing_address',
  'browsertoken',
];

const EMAIL_VALUE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const EMAIL_ANYWHERE = /[^@\s"'<>,;]+@[^@\s"'<>,;]+\.[A-Za-z]{2,}/;
const PHONE_VALUE = /^\+?\(?[0-9][0-9 .()-]{5,20}[0-9]$/;

// Fields Plotline needs to identify a row and derive reachability. None of
// them identifies a person on their own: ids, timestamps and numeric
// subscription-list ids.
const SYSTEM_USER_FIELDS = new Set([
  'userId',
  'profileUpdatedAt',
  'emailListIds',
  'subscribedMessageTypeIds',
  'unsubscribedMessageTypeIds',
  'unsubscribedChannelIds',
]);
const EVENT_ENVELOPE_FIELDS = new Set([
  '_id',
  'id',
  'userId',
  'eventName',
  'eventType',
  'createdAt',
  'eventUpdatedAt',
  'purchaseDate',
  'campaignId',
  'templateId',
  'messageId',
  'channelId',
  'channelIds',
  'messageTypeId',
  'messageTypeIds',
  'unsubSource',
  'total',
  'contentId',
]);
const DEVICE_SAFE_FIELDS = ['platform', 'endpointEnabled', 'applicationName', 'notificationsEnabled'];

export const PHONE_PLACEHOLDER = 'REDACTED';

export function parseConfig(raw) {
  const parsed = raw ? JSON.parse(raw) : {};
  const list = (value) => (Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean) : []);
  return Object.freeze({
    // Non-empty: ONLY these user profile fields are returned (plus the system fields).
    allowedUserFields: Object.freeze(list(parsed.allowedUserFields)),
    // Non-empty: ONLY these custom event names are returned.
    allowedEvents: Object.freeze(list(parsed.allowedEvents)),
    // Non-empty: ONLY these event property names are returned.
    allowedEventProperties: Object.freeze(list(parsed.allowedEventProperties)),
    // Extra keys to drop everywhere, on top of the built-in list.
    blockedFields: Object.freeze(list(parsed.blockedFields).map((v) => v.toLowerCase())),
  });
}

export function keyIsDenied(key, config) {
  const lower = String(key).toLowerCase();
  const last = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : lower;
  if (DENIED_KEYS.has(lower) || DENIED_KEYS.has(last)) return true;
  if (config.blockedFields.includes(lower) || config.blockedFields.includes(last)) return true;
  if (DENIED_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}.`))) return true;
  const normalized = lower.replace(/[^a-z0-9]+/g, '');
  if (!normalized) return false;
  return (
    DENIED_FRAGMENTS.some((fragment) => normalized.includes(fragment)) ||
    DENIED_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  );
}

export function valueLooksPersonal(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (EMAIL_VALUE.test(text) || EMAIL_ANYWHERE.test(text)) return true;
  if (!PHONE_VALUE.test(text)) return false;
  const digits = (text.match(/[0-9]/g) || []).length;
  if (digits > 15) return false;
  if (text.startsWith('+')) return digits >= 7;
  return digits >= 10 && /[ .()-]/.test(text);
}

// Returns a cleaned copy; `undefined` means "drop this value entirely".
// Unlike a flat key filter this walks into nested objects AND arrays.
export function scrub(value, config, path = '') {
  if (value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.map((item) => scrub(item, config, path)).filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      if (keyIsDenied(childPath, config)) continue;
      const cleaned = scrub(item, config, childPath);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return valueLooksPersonal(value) ? undefined : value;
}

function sanitizeDevices(devices) {
  if (!Array.isArray(devices)) return [];
  return devices
    .filter((device) => device && typeof device === 'object')
    .map((device) => Object.fromEntries(DEVICE_SAFE_FIELDS.filter((f) => f in device).map((f) => [f, device[f]])));
}

// Some projects use the email address as the userId. Such a user cannot be
// named without leaking the address, so every row about them is dropped.
export function userIdIsPersonal(userId) {
  return typeof userId === 'string' && EMAIL_ANYWHERE.test(userId);
}

// One user profile (an export `user` row, or the dataFields of users/byUserId).
// Returns null when the userId itself is an email address.
export function sanitizeUser(row, config) {
  if (!row || typeof row !== 'object') return {};
  if (userIdIsPersonal(row.userId)) return null;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (SYSTEM_USER_FIELDS.has(key)) {
      out[key] = value;
      continue;
    }
    if (key === 'devices' || key === 'phoneNumber') continue; // replaced below
    if (key.toLowerCase() === 'name') continue; // a profile's own "name" is the person's name
    if (config.allowedUserFields.length > 0 && !config.allowedUserFields.includes(key)) continue;
    if (keyIsDenied(key, config)) continue;
    const cleaned = scrub(value, config, key);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  // Stand-ins that keep "can this user be pushed / texted" derivable without
  // the device token or the number ever leaving this function.
  out.devices = sanitizeDevices(row.devices);
  if (typeof row.phoneNumber === 'string' && row.phoneNumber.trim() !== '') {
    out.phoneNumber = PHONE_PLACEHOLDER;
  }
  return out;
}

function sanitizeProperties(properties, config) {
  if (!properties || typeof properties !== 'object') return undefined;
  const out = {};
  for (const [key, value] of Object.entries(properties)) {
    if (config.allowedEventProperties.length > 0 && !config.allowedEventProperties.includes(key)) continue;
    if (keyIsDenied(key, config)) continue;
    const cleaned = scrub(value, config, key);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

// One export event row (customEvent, purchase, emailSubscribe, emailUnSubscribe)
// or one webhook body's dataFields. Returns null when the event is not allowed.
export function sanitizeEvent(row, config) {
  if (!row || typeof row !== 'object') return null;
  if (userIdIsPersonal(row.userId)) return null;
  const eventName = typeof row.eventName === 'string' ? row.eventName.trim() : '';
  const isCustom = row.eventType === 'customEvent' || (eventName !== '' && row.eventType === undefined);
  if (isCustom && config.allowedEvents.length > 0 && !config.allowedEvents.includes(eventName)) return null;

  const out = {};
  const prefix = eventName ? `${eventName}.` : null;
  for (const [key, value] of Object.entries(row)) {
    if (EVENT_ENVELOPE_FIELDS.has(key)) {
      out[key] = value;
      continue;
    }
    // customEvent rows carry properties nested under the event name, under
    // dataFields, and again flattened as "<eventName>.<prop>".
    if (key === eventName || key === 'dataFields') {
      const cleaned = sanitizeProperties(value, config);
      if (cleaned !== undefined) out[key] = cleaned;
      continue;
    }
    const property = prefix && key.startsWith(prefix) ? key.slice(prefix.length) : key;
    if (config.allowedEventProperties.length > 0 && !config.allowedEventProperties.includes(property)) continue;
    if (keyIsDenied(property, config)) continue;
    const cleaned = scrub(value, config, property);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}

// Iterable system-webhook body: {eventName, email, userId, dataFields}.
// Returns null when the userId itself is an email address.
export function sanitizeWebhook(body, config) {
  if (!body || typeof body !== 'object') return {};
  if (userIdIsPersonal(body.userId)) return null;
  const out = {};
  if (body.eventName !== undefined) out.eventName = body.eventName;
  if (body.userId !== undefined) out.userId = body.userId;
  if (body.dataFields && typeof body.dataFields === 'object') {
    const fields = {};
    for (const [key, value] of Object.entries(body.dataFields)) {
      // transactionalData is the payload Plotline itself attached to the send,
      // echoed back by Iterable. It holds nothing Plotline did not already send.
      if (key === 'transactionalData') {
        fields[key] = value;
        continue;
      }
      if (keyIsDenied(key, config)) continue;
      const cleaned = scrub(value, config, key);
      if (cleaned !== undefined) fields[key] = cleaned;
    }
    out.dataFields = fields;
  }
  return out;
}

// Last line of defence, used by tests and by the proxy's self-check logging.
export function containsEmail(text) {
  return EMAIL_ANYWHERE.test(String(text));
}
