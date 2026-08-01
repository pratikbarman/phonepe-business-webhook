/**
 * Statically injected (via manifest content_scripts) on both
 * https://business.phonepe.com/transactions/live and /transactions/history —
 * runs as a classic (non-module) script in the isolated world, so it uses
 * dynamic import() to load the real ES modules. Only interacts with the
 * webpage: bridges network responses captured by network-interceptor.js
 * (MAIN world) — the live page's transactions/recent poll and the history
 * page's transactions/list fetch. Never touches chrome.storage, never calls
 * fetch/webhooks directly, never shows alerts.
 */

(() => {
  if (globalThis.__gatewayContentInjected) return;
  globalThis.__gatewayContentInjected = true;

  initNetworkMonitor();

  // ===========================================================================
  // Network interception bridge (transactions/recent + transactions/list)
  // ===========================================================================

  function initNetworkMonitor() {
    /** Must match network-interceptor.js's MESSAGE_SOURCE constant. */
    const NETWORK_MESSAGE_SOURCE = '__phonepe_gateway_network__';
    /** Must match network-interceptor.js's TARGET_URL_SUBSTRINGS. */
    const TARGET_URL_SUBSTRINGS = ['/apis/mi-web/v1/transactions/recent', '/apis/mi-web/v3/transactions/list'];

    let modulesPromise = null;
    function loadModules() {
      if (!modulesPromise) {
        modulesPromise = Promise.all([
          import(chrome.runtime.getURL('network-monitor.js')),
          import(chrome.runtime.getURL('utils.js')),
        ]);
      }
      return modulesPromise;
    }

    /** IDs already handed off to the background pipeline this page-life; avoids re-messaging
     * background for transactions the polling endpoint re-returns on subsequent ticks. */
    const processedTransactionIds = new Set();

    /** Most recent full `transactions` array from a matched response, used to answer manual
     * "Force Rescan" (READ_REQUEST) without needing a fresh network event. */
    let lastCapturedTransactions = [];

    /**
     * @param {Array<object>} transactions
     * @param {boolean} trackProcessed - when true, skips (and then marks) already-processed IDs
     * @returns {Promise<Array<Record<string,string>>>}
     */
    async function buildRows(transactions, trackProcessed) {
      const [{ extractValidTransactions, normalizeTransaction }] = await loadModules();
      const valid = extractValidTransactions(transactions);
      const targets = trackProcessed ? valid.filter((t) => !processedTransactionIds.has(t.transactionId)) : valid;
      if (trackProcessed) {
        for (const t of targets) processedTransactionIds.add(t.transactionId);
      }
      return targets.map(normalizeTransaction);
    }

    /** @param {{ url?: string, body?: string }} payload */
    async function handleNetworkPayload(payload) {
      if (!payload || typeof payload.body !== 'string') return;
      if (typeof payload.url === 'string' && !TARGET_URL_SUBSTRINGS.some((s) => payload.url.includes(s))) return;

      const [{ parseTransactionsResponse }, { MESSAGE_TYPES }] = await loadModules();

      let transactions;
      try {
        transactions = parseTransactionsResponse(payload.body, payload.url);
      } catch (err) {
        // Malformed/unexpected response shape: log and keep listening.
        console.error('[PhonePe Business Webhook] Failed to parse transactions response:', err);
        return;
      }

      // Proves the page's own polling is still alive even when a tick has no
      // new transactions — this is what lets the background watchdog tell
      // "quiet because nothing new happened" apart from "quiet because the
      // tab was backgrounded/frozen and stopped polling entirely".
      chrome.runtime.sendMessage(
        { type: MESSAGE_TYPES.HEARTBEAT },
        () => void chrome.runtime.lastError, // swallow "no receiving end" if background is mid-restart
      );

      if (transactions.length === 0) return; // no transactions this tick; keep polling

      lastCapturedTransactions = transactions;

      const rows = await buildRows(transactions, true);
      if (rows.length === 0) return;

      chrome.runtime.sendMessage(
        { type: MESSAGE_TYPES.TRANSACTIONS_DETECTED, payload: { rows } },
        () => void chrome.runtime.lastError, // swallow "no receiving end" if background is mid-restart
      );
    }

    window.addEventListener('message', (event) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || data.source !== NETWORK_MESSAGE_SOURCE) return;

      handleNetworkPayload(data.payload).catch((err) => {
        // A single failed payload must never stop future monitoring.
        console.error('[PhonePe Business Webhook] network payload handling failed:', err);
      });
    });

    // Manual "Force Rescan" path used by the popup: re-validates/re-normalizes the most
    // recently captured network response rather than waiting for the next poll/fetch.
    // Background re-runs hash-based dedup on the result, so already-synced rows are filtered there.
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || message.type !== 'READ_REQUEST') return false;

      (async () => {
        try {
          const rows = await buildRows(lastCapturedTransactions, false);
          sendResponse({ ok: true, data: { rows, meta: { rowCount: rows.length } } });
        } catch (err) {
          sendResponse({
            ok: false,
            error: err && err.code ? err : { code: 'UNKNOWN_ERROR', message: String((err && err.message) || err) },
          });
        }
      })();

      return true; // keep the message channel open for the async sendResponse
    });
  }
})();
