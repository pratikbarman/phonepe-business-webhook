# PhonePe Business Webhook

> **Disclaimer:** This is an unofficial, third-party extension. It is not affiliated with, endorsed by, or connected to PhonePe or PhonePe Business in any way. See [DISCLAIMER.md](./DISCLAIMER.md) for the full disclaimer.

A Manifest V3 Chrome Extension that watches the PhonePe Business web console and forwards newly observed transactions to a webhook you configure. It never scrapes the DOM — every transaction is read directly from the network responses the page itself receives, deduplicated by a SHA-256 hash, and POSTed/PUT to your endpoint in batches.

- **Monitors:** `business.phonepe.com/transactions/live` and `business.phonepe.com/transactions/history`
- **Detection method:** network interception (fetch/XHR patching), not DOM scraping
- **Delivery:** configurable webhook (POST/PUT, optional Bearer or API Key auth), with retry + exponential backoff
- **Dedup:** every transaction is hashed; only new hashes are ever sent, and only after a 2xx response

---

## How it works

```text
Page's own fetch/XHR (business.phonepe.com)
        │  intercepted in the MAIN world
        ▼
network-interceptor.js  ──postMessage──▶  content.js (isolated world)
        │                                      │
        │                                      ▼
        │                          network-monitor.js (parse/normalize)
        │                                      │
        │                          chrome.runtime.sendMessage
        │                                      ▼
        │                              background.js (controller)
        │                                      │
        │                     hash.js (SHA-256 dedup) ── storage.js (chrome.storage.local)
        │                                      │
        │                              webhook.js (POST/PUT + retry)
        ▼                                      ▼
   Popup UI (popup.js) ◀── status/progress/history broadcasts ──┘
```

### 1. Network interception (`network-interceptor.js`)

Injected into the **MAIN** world (the page's own JS context) at `document_start` on both target pages. This is the only way to see the network calls PhonePe's own React app makes — an isolated-world content script has a separate `window`/`fetch` and cannot observe them.

It patches `window.fetch` and `XMLHttpRequest.prototype.open/send`. Whenever a response URL matches one of two endpoints, the response body is cloned, read as text, and bridged out via `window.postMessage` (scoped to the page's own origin) — the real response passed back to the page is never touched or delayed.

| Page | Endpoint matched | Response shape |
|---|---|---|
| `/transactions/live` | `/apis/mi-web/v1/transactions/recent` | flat `{ transactions: [...] }` |
| `/transactions/history` | `/apis/mi-web/v3/transactions/list` | nested `{ success, data: { results: [...] } }` |

### 2. Bridge + parsing (`content.js`, `network-monitor.js`)

`content.js` is injected (isolated world) on both pages at `document_idle`. It listens for the `postMessage` bridge, dynamically imports `network-monitor.js` and `utils.js` (as real ES modules — the classic-script bridge itself can't use static `import`), and:

1. Parses the raw body with `parseTransactionsResponse(rawBody, url)` — the URL picks which of the two response shapes to expect.
2. Filters to `paymentState === 'COMPLETED' && payResponseCode === 'SUCCESS'` entries (`extractValidTransactions`).
3. Skips transaction IDs already handed off this page-life (`processedTransactionIds`), so the endpoint re-returning the same rows on a later poll doesn't re-trigger a sync.
4. Normalizes each entry (`normalizeTransaction`) into a flat `Record<string,string>` row.
5. Sends the new rows to the background service worker via `chrome.runtime.sendMessage({ type: TRANSACTIONS_DETECTED, payload: { rows } })`.

The same module also answers the popup's manual **Force Rescan** request (`READ_REQUEST`) by re-normalizing the most recently captured response instead of waiting for the next poll.

### 3. Sync pipeline (`background.js`)

The service worker is the controller and owns all sync state. `runSyncPipeline()` runs for both triggers (`auto` from content.js, `manual` from the popup's Force Rescan) and is guarded so only one cycle runs at a time — a second `auto` snapshot arriving mid-cycle is coalesced (only the latest one is kept, not queued).

Per cycle:

1. Validate settings exist and the webhook URL is well-formed (`validateWebhookUrl`).
2. Confirm the webhook's origin has been granted as a runtime host permission.
3. Hash every row (`hash.js`) and filter out hashes already in the persisted `sentHashes` set.
4. If there are new rows, chunk them (default 200/batch, `settings.sync.batchSize`) and POST/PUT each batch with retry.
5. On a 2xx response, mark that batch's hashes as sent (`addSentHashes`) — **hashes are only persisted after a successful delivery**, so a failed batch's rows remain "new" and are retried on the next cycle rather than being silently lost.
6. Append a summary to `history`, update `statistics`, and broadcast `SYNC_PROGRESS` / `SYNC_COMPLETE` / `SYNC_ERROR` to the popup.

### 4. Deduplication (`hash.js`)

Every row is hashed with SHA-256 (`crypto.subtle`, available in the service worker). The hash input is:

- `transactionId` alone, if present (both monitored endpoints supply one) — this is the normal path.
- Otherwise a defensive fallback: `transactionReference|status|amount|utrNumber`, whitespace-normalized.

### 5. Webhook delivery (`webhook.js`)

- HTTPS only (`http://` allowed solely for `localhost`/`127.0.0.1`, for local testing).
- Auth: `none`, `bearer` (`Authorization: Bearer <token>`), or `apiKey` (configurable header name).
- 30s hard timeout per attempt (`AbortController`).
- Retries `NETWORK_ERROR`, `TIMEOUT`, and `HTTP_5XX` up to 4 times with exponential backoff + jitter (`1s, 2s, 4s, 8s` capped at 30s). `HTTP_4XX` is never retried.
- Success is HTTP 2xx only; a malformed JSON response body on an otherwise-2xx response is reported (`bodyParseError`) but does not fail delivery.

### 6. Storage (`storage.js`)

All state lives in `chrome.storage.local` (never `localStorage`) under five keys:

| Key | Shape | Purpose |
|---|---|---|
| `settings` | `{ webhook: {...}, sync: { batchSize }, createdAt, updatedAt }` | webhook config, set from the popup |
| `sentHashes` | `string[]` | every hash successfully delivered — the dedup ledger |
| `history` | `object[]` (most-recent-first, capped at 200) | one entry per sync cycle: trigger, counts, status, error |
| `lastStatus` | `{ state, message, currentSyncId, updatedAt }` | current run state, polled/pushed to the popup |
| `statistics` | `{ totalRead, totalSent, totalDuplicatesSkipped, totalFailed, lastSyncAt, lastSuccessAt }` | running totals shown in the popup |

### 7. Popup (`popup.js` / `popup.html` / `popup.css`)

The popup **never** reads page or network data directly — it only loads/saves settings, disables manual rescan when the active tab isn't a monitored PhonePe page, triggers manual rescans, and renders live status/stats/history pushed from the background worker. Three tabs: **Settings**, **Sync**, **History**.

---

## Message protocol (`utils.js` → `MESSAGE_TYPES`)

| Type | Direction | Purpose |
|---|---|---|
| `GET_SETTINGS` / `SAVE_SETTINGS` | popup → background | load/persist webhook config |
| `START_SYNC` | popup → background | manual "Force Rescan"; background asks content.js for a fresh read via `READ_REQUEST`, then runs the pipeline |
| `CANCEL_SYNC` | popup → background | aborts the in-flight cycle (via `AbortController`) |
| `GET_STATUS` / `GET_HISTORY` | popup → background | poll current status/stats/history on popup open |
| `TRANSACTIONS_DETECTED` | content.js → background | auto-detected rows from a matched network response |
| `READ_REQUEST` | background → content.js | re-normalize the last captured response on demand |
| `SYNC_PROGRESS` / `SYNC_COMPLETE` / `SYNC_ERROR` | background → popup | live progress pushes (ignored if the popup is closed) |

Every response follows `{ ok: true, data }` or `{ ok: false, error: { code, message, details? } }` (`okResult`/`errResult` in `utils.js`). Error codes are enumerated in `ERROR_CODES` (invalid URL, network error, timeout, HTTP 4xx/5xx, JSON parse error, Chrome API error, permission denied, sync-in-progress, settings-missing, unknown).

---

## Folder structure

```text
manifest.json

popup.html / popup.css / popup.js   — UI (settings, sync status, history)
background.js                       — controller: pipeline, storage, webhook, retries

network-interceptor.js              — MAIN-world fetch/XHR patch (both target pages)
content.js                          — isolated-world bridge + message wiring
network-monitor.js                  — parse/validate/normalize network responses

storage.js                          — chrome.storage.local wrapper
webhook.js                          — request/auth/timeout/retry
hash.js                             — SHA-256 dedup
utils.js                            — shared constants + helpers (errors, messages, chunking)

icons/
```

---

## Permissions

- `storage`, `alarms`, `unlimitedStorage` — always granted.
- `host_permissions`: `business.phonepe.com/transactions/live*` and `/transactions/history*` — declared in the manifest, always granted, needed to inject the interceptor/bridge scripts.
- `optional_host_permissions`: `http://*/*`, `https://*/*` — the webhook's origin is requested at runtime (`chrome.permissions.request`) when you save settings in the popup; nothing outside PhonePe + your configured webhook is ever granted.

---

## Setup

1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select this folder.
2. Click the extension icon → **Settings** tab → enter your webhook URL, method, and auth, then **Save Settings**. You'll be prompted to grant a runtime host permission for that webhook's origin.
3. Open `business.phonepe.com/transactions/live` or `/transactions/history` and stay on the page — new transactions sync automatically as PhonePe's own polling/fetch calls return them. Use **Force Rescan Now** (Sync tab) to re-check immediately without waiting for the next poll.

On every browser startup, `background.js` automatically opens `business.phonepe.com/transactions/live` in a new tab if no matching tab is already open, so monitoring begins without manual navigation (`chrome.runtime.onStartup`).

---

## Notes for future changes

- Both monitored endpoints return entries with the same field names (`transactionId`, `paymentState`, `payResponseCode`, `amount`, `utr`, `merchantDetails`, `paymentApp`, ...), so `normalizeTransaction` handles both with one code path — the only per-endpoint branch is response-shape unwrapping in `parseTransactionsResponse`.
- To add another monitored endpoint: add its URL substring to `network-interceptor.js`'s `TARGET_URL_SUBSTRINGS` and to `content.js`'s matching list, then extend `parseTransactionsResponse` in `network-monitor.js` with the new shape.
- `sentHashes` and `history` grow unboundedly bounded only by `unlimitedStorage`/a 200-entry cap on history — there's no UI to clear them; use `chrome.storage.local.clear()` from the extension's service worker console if you need to reset dedup state during testing.
