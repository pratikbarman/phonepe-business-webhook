/**
 * Thin, defensive wrapper around chrome.storage.local for the extension's
 * five top-level keys. Never use localStorage.
 */

import { ERROR_CODES, makeError, generateId } from './utils.js';

const KEYS = Object.freeze({
  SETTINGS: 'settings',
  SENT_HASHES: 'sentHashes',
  HISTORY: 'history',
  LAST_STATUS: 'lastStatus',
  STATISTICS: 'statistics',
});

const HISTORY_LIMIT = 200;

const DEFAULTS = Object.freeze({
  settings: null,
  sentHashes: [],
  history: [],
  lastStatus: {
    state: 'idle',
    message: '',
    currentSyncId: null,
    updatedAt: null,
    lastHeartbeatAt: null,
    watchdog: { state: 'unknown', checkedAt: null, message: '' },
  },
  statistics: {
    totalRead: 0,
    totalSent: 0,
    totalDuplicatesSkipped: 0,
    totalFailed: 0,
    lastSyncAt: null,
    lastSuccessAt: null,
  },
});

/**
 * @param {string} key
 * @returns {Promise<any>}
 */
function storageGet(key) {
  return new Promise((resolve, reject) => {
    try {
      chrome.storage.local.get(key, (result) => {
        if (chrome.runtime.lastError) {
          reject(makeError(ERROR_CODES.CHROME_API_ERROR, chrome.runtime.lastError.message));
          return;
        }
        resolve(result ? result[key] : undefined);
      });
    } catch (err) {
      reject(makeError(ERROR_CODES.CHROME_API_ERROR, err && err.message));
    }
  });
}

/**
 * @param {string} key
 * @param {any} value
 * @returns {Promise<void>}
 */
function storageSet(key, value) {
  return new Promise((resolve, reject) => {
    try {
      chrome.storage.local.set({ [key]: value }, () => {
        if (chrome.runtime.lastError) {
          reject(makeError(ERROR_CODES.CHROME_API_ERROR, chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    } catch (err) {
      reject(makeError(ERROR_CODES.CHROME_API_ERROR, err && err.message));
    }
  });
}

export async function getSettings() {
  const value = await storageGet(KEYS.SETTINGS);
  return value == null ? DEFAULTS.settings : value;
}

/** @param {object} settings */
export async function saveSettings(settings) {
  const now = new Date().toISOString();
  const existing = await getSettings();
  const merged = {
    ...settings,
    createdAt: (existing && existing.createdAt) || now,
    updatedAt: now,
  };
  await storageSet(KEYS.SETTINGS, merged);
  return merged;
}

/** @returns {Promise<string[]>} */
export async function getSentHashes() {
  const value = await storageGet(KEYS.SENT_HASHES);
  return Array.isArray(value) ? value : DEFAULTS.sentHashes.slice();
}

/**
 * Merges new hashes into the persisted set (de-duplicated) and persists the result.
 * @param {string[]} newHashes
 * @returns {Promise<string[]>}
 */
export async function addSentHashes(newHashes) {
  if (!newHashes || newHashes.length === 0) return getSentHashes();
  const existing = await getSentHashes();
  const merged = Array.from(new Set([...existing, ...newHashes]));
  await storageSet(KEYS.SENT_HASHES, merged);
  return merged;
}

/**
 * @param {number} [limit=50]
 * @returns {Promise<object[]>} most-recent-first
 */
export async function getHistory(limit = 50) {
  const value = await storageGet(KEYS.HISTORY);
  const history = Array.isArray(value) ? value : DEFAULTS.history.slice();
  return history.slice(0, limit);
}

/**
 * Prepends a new history entry (most-recent-first) and caps total stored entries.
 * @param {object} entryPartial
 * @returns {Promise<object>} the entry actually stored (with a generated id if missing)
 */
export async function appendHistoryEntry(entryPartial) {
  const value = await storageGet(KEYS.HISTORY);
  const history = Array.isArray(value) ? value : DEFAULTS.history.slice();
  const entry = { id: entryPartial.id || generateId(), ...entryPartial };
  const updated = [entry, ...history].slice(0, HISTORY_LIMIT);
  await storageSet(KEYS.HISTORY, updated);
  return entry;
}

export async function getLastStatus() {
  const value = await storageGet(KEYS.LAST_STATUS);
  return value == null ? { ...DEFAULTS.lastStatus } : { ...DEFAULTS.lastStatus, ...value };
}

/** @param {Partial<{state:string, message:string, currentSyncId:string|null}>} partial */
export async function setLastStatus(partial) {
  const current = await getLastStatus();
  const updated = { ...current, ...partial, updatedAt: new Date().toISOString() };
  await storageSet(KEYS.LAST_STATUS, updated);
  return updated;
}

/**
 * Records the most recent confirmed-alive signal from the content script's
 * network monitor. Kept separate from setLastStatus's `updatedAt` semantics
 * (sync state changes) so frequent heartbeats don't get conflated with them.
 * @param {string} timestampIso
 */
export async function setLastHeartbeat(timestampIso) {
  const current = await getLastStatus();
  const updated = { ...current, lastHeartbeatAt: timestampIso };
  await storageSet(KEYS.LAST_STATUS, updated);
  return updated;
}

/**
 * Persists the background watchdog's most recent liveness check so the popup
 * can render it immediately on open, without waiting for a live broadcast.
 * @param {Partial<{state:string, checkedAt:string, message:string}>} partial
 */
export async function setWatchdogState(partial) {
  const current = await getLastStatus();
  const updated = { ...current, watchdog: { ...current.watchdog, ...partial } };
  await storageSet(KEYS.LAST_STATUS, updated);
  return updated;
}

export async function getStatistics() {
  const value = await storageGet(KEYS.STATISTICS);
  return value == null ? { ...DEFAULTS.statistics } : { ...DEFAULTS.statistics, ...value };
}

/**
 * @param {Partial<object> | ((current: object) => Partial<object>)} partialOrUpdaterFn
 */
export async function updateStatistics(partialOrUpdaterFn) {
  const current = await getStatistics();
  const partial = typeof partialOrUpdaterFn === 'function' ? partialOrUpdaterFn(current) : partialOrUpdaterFn;
  const updated = { ...current, ...partial };
  await storageSet(KEYS.STATISTICS, updated);
  return updated;
}

export const STORAGE_KEYS = KEYS;
export const STORAGE_DEFAULTS = DEFAULTS;
