/**
 * Row normalization and SHA-256 hashing for duplicate detection.
 * Runs in the background service worker (crypto.subtle is available there).
 *
 * Both monitored endpoints (live page's transactions/recent, history page's
 * transactions/list) normalize to rows carrying a `transactionId` — dedup
 * identity is that ID alone. The four-field composite fallback (Transaction
 * Reference, Status, Amount, UTR Number) only applies if a row somehow lacks
 * a `transactionId`, and exists purely as a defensive fallback.
 */

import { sleep } from './utils.js';

const LEGACY_HASH_FIELD_ORDER = ['transactionReference', 'status', 'amount', 'utrNumber'];

/**
 * Builds the normalized identity string used as the hash input for a
 * transaction row.
 * @param {Record<string, string>} row
 * @returns {string}
 */
export function normalizeRow(row) {
  if (row && row.transactionId) {
    return String(row.transactionId).trim();
  }
  return LEGACY_HASH_FIELD_ORDER
    .map((key) => String((row && row[key]) ?? '').replace(/\s+/g, ' ').trim())
    .join('|');
}

/**
 * @param {Record<string, string>} row
 * @returns {Promise<string>} lowercase hex SHA-256 digest
 */
export async function hashRow(row) {
  const normalized = normalizeRow(row);
  const bytes = new TextEncoder().encode(normalized);
  const digestBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digestBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Hashes many rows without blocking the event loop; yields every `chunkSize` rows.
 * @param {Array<Record<string, string>>} rows
 * @param {number} [chunkSize=500]
 * @returns {Promise<Array<{ row: Record<string, string>, hash: string }>>}
 */
export async function hashRows(rows, chunkSize = 500) {
  const results = [];
  for (let i = 0; i < rows.length; i++) {
    const hash = await hashRow(rows[i]);
    results.push({ row: rows[i], hash });
    if ((i + 1) % chunkSize === 0) {
      await sleep(0);
    }
  }
  return results;
}
