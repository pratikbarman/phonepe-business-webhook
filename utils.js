/**
 * Shared constants and helpers used across background, content, and popup scripts.
 */

export const ERROR_CODES = Object.freeze({
  INVALID_SELECTOR: 'INVALID_SELECTOR',
  NO_TABLE_FOUND: 'NO_TABLE_FOUND',
  INVALID_WEBHOOK_URL: 'INVALID_WEBHOOK_URL',
  NETWORK_ERROR: 'NETWORK_ERROR',
  TIMEOUT: 'TIMEOUT',
  HTTP_4XX: 'HTTP_4XX',
  HTTP_5XX: 'HTTP_5XX',
  JSON_PARSE_ERROR: 'JSON_PARSE_ERROR',
  CHROME_API_ERROR: 'CHROME_API_ERROR',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  SYNC_IN_PROGRESS: 'SYNC_IN_PROGRESS',
  SETTINGS_MISSING: 'SETTINGS_MISSING',
  UNKNOWN_ERROR: 'UNKNOWN_ERROR',
});

export const MESSAGE_TYPES = Object.freeze({
  GET_SETTINGS: 'GET_SETTINGS',
  SAVE_SETTINGS: 'SAVE_SETTINGS',
  START_SYNC: 'START_SYNC',
  CANCEL_SYNC: 'CANCEL_SYNC',
  GET_STATUS: 'GET_STATUS',
  GET_HISTORY: 'GET_HISTORY',
  READ_REQUEST: 'READ_REQUEST',
  TRANSACTIONS_DETECTED: 'TRANSACTIONS_DETECTED',
  SYNC_PROGRESS: 'SYNC_PROGRESS',
  SYNC_COMPLETE: 'SYNC_COMPLETE',
  SYNC_ERROR: 'SYNC_ERROR',
  HEARTBEAT: 'HEARTBEAT',
  WATCHDOG_STATUS: 'WATCHDOG_STATUS',
});

/**
 * Monitoring-liveness states reported by the background watchdog.
 * - active: a heartbeat arrived within the staleness threshold.
 * - stale: the target tab is open but has gone quiet (likely backgrounded/frozen by Chrome).
 * - no-tab: no matching PhonePe transactions tab is currently open.
 */
export const WATCHDOG_STATES = Object.freeze({
  UNKNOWN: 'unknown',
  ACTIVE: 'active',
  STALE: 'stale',
  NO_TAB: 'no-tab',
});

/**
 * Builds a classified error object used consistently across the extension.
 * @param {string} code - one of ERROR_CODES
 * @param {string} message
 * @param {any} [details]
 * @returns {{ code: string, message: string, details?: any }}
 */
export function makeError(code, message, details) {
  const error = { code: code || ERROR_CODES.UNKNOWN_ERROR, message: message || 'Unknown error' };
  if (details !== undefined) error.details = details;
  return error;
}

/** @param {{ code: string }} maybeError */
export function isClassifiedError(maybeError) {
  return Boolean(maybeError && typeof maybeError === 'object' && typeof maybeError.code === 'string');
}

/** @returns {{ ok: true, data: any }} */
export function okResult(data) {
  return { ok: true, data };
}

/** @returns {{ ok: false, error: { code: string, message: string, details?: any } }} */
export function errResult(error) {
  return { ok: false, error: isClassifiedError(error) ? error : makeError(ERROR_CODES.UNKNOWN_ERROR, String(error && error.message || error)) };
}

/** @param {number} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Splits an array into chunks of at most `size` items.
 * @template T
 * @param {T[]} array
 * @param {number} size
 * @returns {T[][]}
 */
export function chunkArray(array, size) {
  if (size <= 0) return [array];
  const chunks = [];
  for (let i = 0; i < array.length; i += size) {
    chunks.push(array.slice(i, i + size));
  }
  return chunks;
}

/**
 * Iterates an array in chunks, yielding to the event loop between chunks so
 * long-running work doesn't block the main/worker thread.
 * @template T
 * @param {T[]} array
 * @param {(item: T, index: number) => void} fn
 * @param {number} [chunkSize=500]
 */
export async function forEachChunked(array, fn, chunkSize = 500) {
  for (let i = 0; i < array.length; i++) {
    fn(array[i], i);
    if ((i + 1) % chunkSize === 0) {
      await sleep(0);
    }
  }
}

/** @returns {string} */
export function generateId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
