/**
 * Parsing, validation, and normalization for the PhonePe network endpoints
 * this extension monitors: the live-page polling endpoint
 * (`/apis/mi-web/v1/transactions/recent`, flat `{ transactions: [...] }`) and
 * the history-page listing endpoint (`/apis/mi-web/v3/transactions/list`,
 * nested `{ success, data: { results: [...] } }`). Runs inside the content
 * script's isolated world (loaded via dynamic import from content.js). Pure
 * functions only: no chrome.storage, no fetch, no alerts.
 */

import { ERROR_CODES, makeError } from './utils.js';

/** Substring identifying the history-page transactions/list endpoint's nested response shape. */
export const TRANSACTIONS_LIST_URL_SUBSTRING = '/apis/mi-web/v3/transactions/list';

/**
 * Parses a raw response body from either monitored endpoint. The response
 * shape differs by endpoint, so `url` (when known) picks the right shape;
 * absent a recognizable URL, the flat `transactions/recent` shape is assumed.
 * @param {string} rawBody
 * @param {string} [url]
 * @returns {Array<object>} the transaction entries array (possibly empty)
 * @throws {{code:string,message:string}} on invalid JSON or unexpected shape
 */
export function parseTransactionsResponse(rawBody, url) {
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch (err) {
    throw makeError(ERROR_CODES.JSON_PARSE_ERROR, `Failed to parse transactions response: ${err && err.message}`);
  }

  if (typeof url === 'string' && url.includes(TRANSACTIONS_LIST_URL_SUBSTRING)) {
    if (!parsed || parsed.success !== true || !parsed.data || !Array.isArray(parsed.data.results)) {
      throw makeError(ERROR_CODES.JSON_PARSE_ERROR, 'transactions/list response missing a "data.results" array.');
    }
    return parsed.data.results;
  }

  if (!parsed || !Array.isArray(parsed.transactions)) {
    throw makeError(ERROR_CODES.JSON_PARSE_ERROR, 'transactions/recent response missing a "transactions" array.');
  }
  return parsed.transactions;
}

/**
 * @param {object} transaction
 * @returns {boolean}
 */
export function isCompletedSuccess(transaction) {
  return Boolean(
    transaction &&
      transaction.transactionId &&
      transaction.paymentState === 'COMPLETED' &&
      transaction.payResponseCode === 'SUCCESS',
  );
}

/**
 * @param {Array<object>} transactions
 * @returns {Array<object>}
 */
export function extractValidTransactions(transactions) {
  if (!Array.isArray(transactions)) return [];
  return transactions.filter(isCompletedSuccess);
}

/**
 * Converts a paise integer amount (e.g. 100) into a two-decimal rupee string (e.g. "1.00").
 * @param {number} rawAmount
 * @returns {string}
 */
function normalizeAmount(rawAmount) {
  const value = Number(rawAmount);
  return Number.isFinite(value) ? (value / 100).toFixed(2) : '0.00';
}

/**
 * @param {number} epochMs
 * @returns {string} ISO-8601 timestamp, or '' if not a valid epoch
 */
function normalizeDate(epochMs) {
  const value = Number(epochMs);
  return Number.isFinite(value) ? new Date(value).toISOString() : '';
}

/**
 * Maps a validated transaction entry — from either the transactions/recent
 * or transactions/list endpoint, both of which share this entry shape — to
 * the normalized payment object handed off to the existing sync pipeline
 * (hashing/dedup/webhook).
 * @param {object} transaction
 * @returns {Record<string,string>}
 */
export function normalizeTransaction(transaction) {
  const merchantDetails = transaction.merchantDetails || {};
  const paymentApp = transaction.paymentApp || {};
  return {
    transactionDate: normalizeDate(transaction.transactionDate),
    transactionId: String(transaction.transactionId || ''),
    merchantTransactionId: String(transaction.merchantTransactionId || ''),
    providerReferenceId: String(transaction.providerReferenceId || ''),
    paymentState: String(transaction.paymentState || ''),
    amount: normalizeAmount(transaction.amount),
    utr: String(transaction.utr || ''),
    // v1 (transactions/recent) uses paymentApp.name; v3 (transactions/list) uses paymentApp.displayText/paymentApp.
    paymentAppName: String(paymentApp.name || paymentApp.displayText || paymentApp.paymentApp || ''),
    storeName: String(merchantDetails.storeName || ''),
    terminalName: String(merchantDetails.terminalName || ''),
  };
}
