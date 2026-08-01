/**
 * Background service worker — the controller. Receives automatic
 * transaction reports pushed by content.js (MutationObserver-driven) and
 * manual rescan requests from the popup, hashes/dedups rows, sends webhook
 * requests, and owns all synchronization state (lastStatus/history/statistics).
 */

import { ERROR_CODES, MESSAGE_TYPES, makeError, okResult, errResult, generateId, chunkArray } from './utils.js';
import {
  getSettings,
  saveSettings,
  getSentHashes,
  addSentHashes,
  getHistory,
  appendHistoryEntry,
  getLastStatus,
  setLastStatus,
  setLastHeartbeat,
  setWatchdogState,
  getStatistics,
  updateStatistics,
} from './storage.js';
import { hashRows } from './hash.js';
import { validateWebhookUrl, sendWithRetry } from './webhook.js';

/** URL opened automatically on browser startup so monitoring begins without manual navigation. */
const AUTO_OPEN_URL = 'https://business.phonepe.com/transactions/live';
const TARGET_URL_MATCH_PATTERNS = [
  'https://business.phonepe.com/transactions/live*',
  'https://business.phonepe.com/transactions/history*',
];

/**
 * Opens the PhonePe transactions page, unless a matching tab is already open.
 * Opened inactive (background) so it doesn't yank focus away from whatever
 * tab the user is currently on — this can now fire mid-session (watchdog
 * self-heal), not just at browser startup.
 */
async function openAutoTabIfNeeded() {
  const existingTabs = await chrome.tabs.query({ url: TARGET_URL_MATCH_PATTERNS });
  if (existingTabs.length === 0) {
    chrome.tabs.create({ url: AUTO_OPEN_URL, active: false, pinned: true });
  }
}

/**
 * chrome.runtime.onStartup only fires when Chrome's process cold-starts; it
 * silently never fires if Chrome was already running in the background
 * (e.g. Windows "continue running background apps" left enabled) or if the
 * service worker isn't woken in time. Kept as a best-effort first signal.
 */
chrome.runtime.onStartup.addListener(() => {
  openAutoTabIfNeeded();
});

/**
 * Fallback/primary signal: the first browser window created in a session.
 * chrome.storage.session lives only in memory and is cleared when the
 * browser fully closes, so this flag naturally resets once per real
 * session and guards against firing again on every later window open.
 */
chrome.windows.onCreated.addListener(async () => {
  const { autoOpenedThisSession } = await chrome.storage.session.get('autoOpenedThisSession');
  if (autoOpenedThisSession) return;
  await chrome.storage.session.set({ autoOpenedThisSession: true });
  await openAutoTabIfNeeded();
});

/** @type {Set<string> | null} */
let sentHashesCache = null;
/** Guards against overlapping pipeline runs (auto-detected + manual rescan). */
let isProcessing = false;
/** Most recent auto-detected snapshot received while a cycle was already running; coalesced (not queued as a list) since each snapshot is a full table read, not a delta. */
let queuedAutoRows = null;
/** @type {Map<string, AbortController>} */
const cancelControllers = new Map();

// ===========================================================================
// Watchdog — detects a backgrounded/minimized target tab going quiet
// ===========================================================================
//
// Chrome throttles (and, after several minutes hidden, can fully freeze) a
// tab's timers once it's no longer visible — whether because another tab is
// focused or the whole window is minimized. When that happens the PhonePe
// page's own polling stops, so no more network payloads reach content.js and
// detection silently stalls. The content script sends a HEARTBEAT on every
// matched network response (even ones with zero new transactions), and this
// watchdog compares that against wall-clock time on a recurring alarm —
// chrome.alarms (unlike setInterval) keeps firing even if this service
// worker gets torn down and restarted between ticks.

const WATCHDOG_ALARM_NAME = 'watchdog-check';
const WATCHDOG_STALE_THRESHOLD_MS = 2 * 60 * 1000; // no heartbeat for 2 min => flag stale
const HEARTBEAT_PERSIST_THROTTLE_MS = 10 * 1000; // avoid a storage write on every single heartbeat

/** @type {number | null} epoch ms of the most recent heartbeat this worker instance has seen */
let lastHeartbeatAtMs = null;
let lastHeartbeatPersistedAtMs = 0;

chrome.alarms.create(WATCHDOG_ALARM_NAME, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== WATCHDOG_ALARM_NAME) return;
  runWatchdogCheck().catch((err) => console.error('[PhonePe Business Webhook] watchdog check failed:', err));
});

/**
 * @param {'unknown'|'active'|'stale'|'no-tab'} state
 */
function updateBadge(state) {
  if (state === 'stale') {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#d63a3a' });
  } else if (state === 'no-tab') {
    chrome.action.setBadgeText({ text: '–' }); // en dash: "nothing to monitor", not an error
    chrome.action.setBadgeBackgroundColor({ color: '#9aa0ab' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

/**
 * Compares last-known heartbeat time against wall clock and whether the
 * target tab still exists, updates the toolbar badge, persists the result
 * (so a freshly opened popup sees it immediately), and broadcasts it to any
 * open popup. Never throws — a failed check just leaves the previous state.
 */
async function runWatchdogCheck() {
  const existingTabs = await chrome.tabs.query({ url: TARGET_URL_MATCH_PATTERNS });
  const now = Date.now();

  let state;
  let message;
  if (existingTabs.length === 0) {
    state = 'no-tab';
    message = 'No PhonePe transactions tab was open — reopened automatically.';
    // Self-heals a closed/crashed/discarded tab instead of just reporting the
    // gap; openAutoTabIfNeeded re-queries before creating, so this is safe to
    // call every minute without piling up duplicate tabs.
    openAutoTabIfNeeded().catch((err) => console.error('[PhonePe Business Webhook] auto-reopen failed:', err));
  } else if (lastHeartbeatAtMs && now - lastHeartbeatAtMs <= WATCHDOG_STALE_THRESHOLD_MS) {
    state = 'active';
    message = 'Monitoring is active.';
  } else {
    state = 'stale';
    const minutes = lastHeartbeatAtMs ? Math.round((now - lastHeartbeatAtMs) / 60000) : null;
    message = minutes == null
      ? 'No activity detected yet since the tab was opened.'
      : `No activity for ${minutes} minute${minutes === 1 ? '' : 's'} — the tab may be backgrounded or frozen. Switch to it or un-minimize Chrome.`;
  }

  updateBadge(state);
  const checkedAt = new Date(now).toISOString();
  await setWatchdogState({ state, checkedAt, message });
  broadcast({
    type: MESSAGE_TYPES.WATCHDOG_STATUS,
    payload: { state, message, checkedAt, lastHeartbeatAt: lastHeartbeatAtMs ? new Date(lastHeartbeatAtMs).toISOString() : null },
  });
}

async function getSentHashesCache() {
  if (!sentHashesCache) {
    sentHashesCache = new Set(await getSentHashes());
  }
  return sentHashesCache;
}

/**
 * Sends a push message to the popup. Ignores "no receiving end" errors,
 * which are expected whenever the popup is closed.
 * @param {object} message
 */
function broadcast(message) {
  try {
    chrome.runtime.sendMessage(message, () => {
      void chrome.runtime.lastError; // swallow "no receiving end" when popup is closed
    });
  } catch {
    // Extension context may be mid-teardown; nothing to do.
  }
}

function originOf(urlString) {
  try {
    return new URL(urlString).origin + '/*';
  } catch {
    return null;
  }
}

/**
 * The transaction-page origin is granted permanently via manifest
 * host_permissions now that the target site is fixed, so only the
 * (still user-configured) webhook origin needs a runtime permission check.
 * @param {string} webhookUrl
 * @returns {Promise<boolean>}
 */
async function hasWebhookPermission(webhookUrl) {
  const origin = originOf(webhookUrl);
  if (!origin) return false;
  return new Promise((resolve, reject) => {
    chrome.permissions.contains({ origins: [origin] }, (result) => {
      if (chrome.runtime.lastError) reject(makeError(ERROR_CODES.CHROME_API_ERROR, chrome.runtime.lastError.message));
      else resolve(result);
    });
  });
}

/**
 * Core sync pipeline shared by both the automatic (MutationObserver-pushed)
 * and manual (popup "Force Rescan") triggers. Assumes the caller has already
 * confirmed no other cycle is running. Never throws — all failures are
 * captured into lastStatus/history/statistics and broadcast as SYNC_ERROR.
 * @param {{ rows: Array<Record<string,string>>, trigger: 'auto'|'manual', tabUrl?: string }} args
 */
async function runSyncPipeline({ rows, trigger, tabUrl }) {
  isProcessing = true;
  const syncId = generateId();
  const abortController = new AbortController();
  cancelControllers.set(syncId, abortController);

  const summary = {
    id: generateId(),
    syncId,
    trigger,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'failed',
    rowsRead: rows.length,
    rowsNew: 0,
    rowsDuplicate: 0,
    rowsSent: 0,
    rowsFailed: 0,
    error: null,
    tabUrl: tabUrl || '',
  };

  await setLastStatus({
    state: 'running',
    currentSyncId: syncId,
    message: trigger === 'auto' ? 'New transactions detected — syncing…' : 'Manual rescan in progress…',
  });

  const finalize = async (status, error) => {
    summary.finishedAt = new Date().toISOString();
    summary.status = status;
    summary.error = error || null;
    await appendHistoryEntry(summary);
    await updateStatistics((stats) => ({
      totalRead: stats.totalRead + rows.length,
      lastSyncAt: summary.finishedAt,
      lastSuccessAt: status === 'success' ? summary.finishedAt : stats.lastSuccessAt,
    }));
    await setLastStatus({ state: 'idle', currentSyncId: null, message: error ? error.message : 'Sync finished.' });
    if (error) {
      broadcast({ type: MESSAGE_TYPES.SYNC_ERROR, payload: { syncId, error } });
    } else {
      broadcast({ type: MESSAGE_TYPES.SYNC_COMPLETE, payload: { syncId, summary } });
    }
    cancelControllers.delete(syncId);
    isProcessing = false;

    if (queuedAutoRows) {
      const nextRows = queuedAutoRows;
      queuedAutoRows = null;
      runSyncPipeline({ rows: nextRows, trigger: 'auto' });
    }
  };

  try {
    const settings = await getSettings();
    if (!settings) {
      await finalize('failed', makeError(ERROR_CODES.SETTINGS_MISSING, 'Webhook is not configured yet.'));
      return syncId;
    }

    validateWebhookUrl(settings.webhook);

    const permitted = await hasWebhookPermission(settings.webhook.url);
    if (!permitted) {
      await finalize('failed', makeError(ERROR_CODES.PERMISSION_DENIED, 'Webhook host permission has not been granted.'));
      return syncId;
    }

    broadcast({ type: MESSAGE_TYPES.SYNC_PROGRESS, payload: { syncId, stage: 'read', rowCount: rows.length } });

    const hashed = await hashRows(rows);
    const sentHashes = await getSentHashesCache();
    const newEntries = hashed.filter((entry) => !sentHashes.has(entry.hash));

    summary.rowsNew = newEntries.length;
    summary.rowsDuplicate = rows.length - newEntries.length;
    await updateStatistics((stats) => ({ totalDuplicatesSkipped: stats.totalDuplicatesSkipped + summary.rowsDuplicate }));
    broadcast({
      type: MESSAGE_TYPES.SYNC_PROGRESS,
      payload: { syncId, stage: 'deduped', newCount: summary.rowsNew, duplicateCount: summary.rowsDuplicate },
    });

    if (newEntries.length === 0) {
      // Zero new rows: skip the webhook request entirely and keep monitoring.
      await finalize('success', null);
      return syncId;
    }

    const batchSize = (settings.sync && settings.sync.batchSize) || 200;
    const batches = chunkArray(newEntries, batchSize);
    let anyFailed = false;
    let anySucceeded = false;

    for (let i = 0; i < batches.length; i++) {
      if (abortController.signal.aborted) {
        await finalize('cancelled', null);
        return syncId;
      }

      const batch = batches[i];
      try {
        await sendWithRetry(settings.webhook, { data: batch.map((e) => e.row) });
        await addSentHashes(batch.map((e) => e.hash));
        batch.forEach((e) => sentHashes.add(e.hash));
        summary.rowsSent += batch.length;
        anySucceeded = true;
        await updateStatistics((stats) => ({ totalSent: stats.totalSent + batch.length }));
      } catch {
        // Hashes for this batch are intentionally left unsaved so the rows
        // remain "new" and are retried on the next sync cycle.
        summary.rowsFailed += batch.length;
        anyFailed = true;
        await updateStatistics((stats) => ({ totalFailed: stats.totalFailed + batch.length }));
      }

      broadcast({
        type: MESSAGE_TYPES.SYNC_PROGRESS,
        payload: { syncId, stage: 'sending', batchIndex: i + 1, batchCount: batches.length },
      });
    }

    const finalStatus = anyFailed ? (anySucceeded ? 'partial' : 'failed') : 'success';
    await finalize(finalStatus, anyFailed && !anySucceeded ? makeError(ERROR_CODES.HTTP_5XX, 'All batches failed to deliver.') : null);
  } catch (err) {
    const error = err && err.code ? err : makeError(ERROR_CODES.UNKNOWN_ERROR, String((err && err.message) || err));
    await finalize('failed', error);
  }

  return syncId;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  (async () => {
    switch (message.type) {
      case MESSAGE_TYPES.GET_SETTINGS: {
        sendResponse(okResult(await getSettings()));
        break;
      }
      case MESSAGE_TYPES.SAVE_SETTINGS: {
        const saved = await saveSettings(message.payload);
        sendResponse(okResult(saved));
        break;
      }
      case MESSAGE_TYPES.TRANSACTIONS_DETECTED: {
        const rows = (message.payload && message.payload.rows) || [];
        if (rows.length === 0) {
          sendResponse(okResult({ accepted: false }));
          break;
        }
        if (isProcessing) {
          queuedAutoRows = rows; // coalesce: only the latest full snapshot matters
          sendResponse(okResult({ accepted: true, queued: true }));
          break;
        }
        sendResponse(okResult({ accepted: true }));
        runSyncPipeline({ rows, trigger: 'auto', tabUrl: sender.tab && sender.tab.url });
        break;
      }
      case MESSAGE_TYPES.START_SYNC: {
        if (isProcessing) {
          sendResponse(errResult(makeError(ERROR_CODES.SYNC_IN_PROGRESS, 'A sync is already running.')));
          break;
        }
        const tabId = message.payload && message.payload.tabId;
        const readResponse = await new Promise((resolve) => {
          chrome.tabs.sendMessage(tabId, { type: MESSAGE_TYPES.READ_REQUEST }, (response) => {
            if (chrome.runtime.lastError) {
              resolve(errResult(makeError(ERROR_CODES.CHROME_API_ERROR, chrome.runtime.lastError.message)));
              return;
            }
            resolve(response);
          });
        });
        if (!readResponse || readResponse.ok === false) {
          sendResponse(errResult((readResponse && readResponse.error) || makeError(ERROR_CODES.UNKNOWN_ERROR, 'Content script returned no response.')));
          break;
        }
        const tab = await new Promise((resolve) => chrome.tabs.get(tabId, (t) => resolve(t)));
        sendResponse(okResult({ syncId: 'pending' }));
        runSyncPipeline({ rows: readResponse.data.rows, trigger: 'manual', tabUrl: tab && tab.url });
        break;
      }
      case MESSAGE_TYPES.CANCEL_SYNC: {
        // Cancels whichever cycle is currently running (there is at most one).
        let cancelled = false;
        for (const controller of cancelControllers.values()) {
          controller.abort();
          cancelled = true;
        }
        sendResponse(okResult({ cancelled }));
        break;
      }
      case MESSAGE_TYPES.HEARTBEAT: {
        lastHeartbeatAtMs = Date.now();
        updateBadge('active'); // reflect immediately; the periodic check will re-flag 'no-tab' if the tab that sent this later closes
        if (lastHeartbeatAtMs - lastHeartbeatPersistedAtMs > HEARTBEAT_PERSIST_THROTTLE_MS) {
          lastHeartbeatPersistedAtMs = lastHeartbeatAtMs;
          await setLastHeartbeat(new Date(lastHeartbeatAtMs).toISOString());
        }
        sendResponse(okResult({ received: true }));
        break;
      }
      case MESSAGE_TYPES.GET_STATUS: {
        // Run an immediate check rather than waiting for the next alarm tick,
        // so opening the popup always shows current liveness.
        await runWatchdogCheck();
        sendResponse(okResult({ lastStatus: await getLastStatus(), statistics: await getStatistics() }));
        break;
      }
      case MESSAGE_TYPES.GET_HISTORY: {
        const limit = (message.payload && message.payload.limit) || 50;
        sendResponse(okResult(await getHistory(limit)));
        break;
      }
      default:
        sendResponse(errResult(makeError(ERROR_CODES.UNKNOWN_ERROR, `Unrecognized message type: ${message.type}`)));
    }
  })().catch((err) => {
    sendResponse(errResult(err));
  });

  return true; // all handlers respond asynchronously
});
