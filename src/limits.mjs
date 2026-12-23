// Export limits. 0 means no limit. A limit is never applied by quietly shortening a response:
// the request is refused, or the download breaks so the caller knows it is incomplete.

const HOUR_MS = 60 * 60 * 1000;
const ROW_BATCH = 100;
const ITERABLE_TIME = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/;

export const NO_LIMITS = Object.freeze({ maxExportHours: 0, maxRowsPerRequest: 0, maxRowsPerDay: 0 });

function wholeNumber(env, name) {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return 0;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number, 0 or more`);
  return Number(raw);
}

export const parseLimits = (env) =>
  Object.freeze({
    maxExportHours: wholeNumber(env, 'MAX_EXPORT_HOURS'),
    maxRowsPerRequest: wholeNumber(env, 'MAX_ROWS_PER_REQUEST'),
    maxRowsPerDay: wholeNumber(env, 'MAX_ROWS_PER_DAY'),
  });

function parseTime(value) {
  const match = ITERABLE_TIME.exec(value || '');
  return match ? Date.parse(`${match[1]}T${match[2]}Z`) : NaN;
}

// Returns { params } to send on, or { error }. Both ends are required, so the range is always known.
export function limitExportWindow(params, maxHours) {
  if (maxHours === 0) return { params };
  if (params.has('range')) return { error: 'Use startDateTime and endDateTime, not range' };
  const [start, end] = ['startDateTime', 'endDateTime'].map((name) => params.get(name));
  const length = parseTime(end) - parseTime(start);
  if (!(length >= 0)) return { error: 'startDateTime and endDateTime are required as "YYYY-MM-DD HH:MM:SS", in order' };
  if (length > maxHours * HOUR_MS) return { error: `An export can cover at most ${maxHours} hours` };
  // set() also drops repeated parameters, so Iterable sees exactly the range checked here.
  const checked = new URLSearchParams(params);
  checked.set('startDateTime', start);
  checked.set('endDateTime', end);
  return { params: checked };
}

export async function dailyLimitReached(limits, usageStore) {
  if (limits.maxRowsPerDay === 0) return false;
  return (await usageStore.today()) >= limits.maxRowsPerDay;
}

// Passes rows through, counting each batch before it is released. Throws when a limit is crossed,
// which cuts the stream.
export async function* limitRows(rows, limits, usageStore, log) {
  if (limits.maxRowsPerRequest === 0 && limits.maxRowsPerDay === 0) {
    yield* rows;
    return;
  }
  const stop = (limit) => {
    log({ refused: limit });
    throw new Error(`The ${limit} was reached (row limit)`);
  };
  let released = 0;
  let batch = [];
  const release = async () => {
    released += batch.length;
    if (limits.maxRowsPerRequest > 0 && released > limits.maxRowsPerRequest) stop('request-row-limit');
    if (limits.maxRowsPerDay > 0 && batch.length > 0 && (await usageStore.add(batch.length)) > limits.maxRowsPerDay) {
      stop('daily-row-limit');
    }
    const out = batch;
    batch = [];
    return out;
  };
  for await (const row of rows) {
    batch.push(row);
    if (batch.length >= ROW_BATCH) yield* await release();
  }
  yield* await release();
}
