/**
 * Webhook request construction, auth headers, timeout, and retry/backoff.
 * Pure request/response module: no chrome.storage dependency, independently
 * testable against a mock or public echo endpoint.
 */

import { ERROR_CODES, makeError, sleep } from './utils.js';

const REQUEST_TIMEOUT_MS = 30_000;
const RETRYABLE_CODES = new Set([ERROR_CODES.NETWORK_ERROR, ERROR_CODES.TIMEOUT, ERROR_CODES.HTTP_5XX]);

/**
 * @param {{ url: string }} webhookConfig
 * @returns {URL}
 */
export function validateWebhookUrl(webhookConfig) {
  const urlString = typeof webhookConfig === 'string' ? webhookConfig : webhookConfig && webhookConfig.url;
  if (!urlString || typeof urlString !== 'string') {
    throw makeError(ERROR_CODES.INVALID_WEBHOOK_URL, 'Webhook URL must be a non-empty string.');
  }
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw makeError(ERROR_CODES.INVALID_WEBHOOK_URL, `Not a valid URL: ${urlString}`);
  }
  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    throw makeError(ERROR_CODES.INVALID_WEBHOOK_URL, 'Webhook URL must use https:// (http:// is only allowed for localhost).');
  }
  return parsed;
}

/**
 * @param {{ authType: 'none'|'bearer'|'apiKey', authToken?: string, apiKeyHeaderName?: string, apiKeyValue?: string, extraHeaders?: Record<string,string> }} webhookConfig
 * @returns {Record<string,string>}
 */
export function buildHeaders(webhookConfig) {
  const headers = { 'Content-Type': 'application/json', ...(webhookConfig.extraHeaders || {}) };
  if (webhookConfig.authType === 'bearer' && webhookConfig.authToken) {
    headers.Authorization = `Bearer ${webhookConfig.authToken}`;
  } else if (webhookConfig.authType === 'apiKey' && webhookConfig.apiKeyValue) {
    headers[webhookConfig.apiKeyHeaderName || 'X-API-Key'] = webhookConfig.apiKeyValue;
  }
  return headers;
}

/**
 * Single attempt with a 30s hard timeout. Throws a classified error on failure.
 * @param {object} webhookConfig
 * @param {any} payload
 * @returns {Promise<{ status: number, body: any, bodyParseError: boolean }>}
 */
export async function sendWebhookRequest(webhookConfig, payload) {
  validateWebhookUrl(webhookConfig);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    let response;
    try {
      response = await fetch(webhookConfig.url, {
        method: webhookConfig.method || 'POST',
        headers: buildHeaders(webhookConfig),
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw makeError(ERROR_CODES.TIMEOUT, `Webhook request timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`);
      }
      throw makeError(ERROR_CODES.NETWORK_ERROR, (err && err.message) || 'Network request failed.');
    }

    const text = await response.text();
    let body = null;
    let bodyParseError = false;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        bodyParseError = true;
      }
    }

    if (!response.ok) {
      const code = response.status >= 500 ? ERROR_CODES.HTTP_5XX : ERROR_CODES.HTTP_4XX;
      throw makeError(code, `Webhook responded with HTTP ${response.status}.`, { status: response.status, body });
    }

    // Success is defined purely by HTTP 2xx status; a malformed body on an
    // otherwise-successful response is reported but does not fail delivery.
    return { status: response.status, body, bodyParseError };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Retries transient failures (network errors, timeouts, HTTP 5xx) with
 * exponential backoff + jitter. HTTP 4xx is never retried.
 * @param {object} webhookConfig
 * @param {any} payload
 * @param {{ maxRetries?: number, baseDelayMs?: number, maxDelayMs?: number }} [opts]
 * @returns {Promise<{ status: number, body: any, bodyParseError: boolean }>}
 */
export async function sendWithRetry(webhookConfig, payload, opts = {}) {
  const { maxRetries = 4, baseDelayMs = 1000, maxDelayMs = 30_000 } = opts;
  let lastError;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await sendWebhookRequest(webhookConfig, payload);
    } catch (err) {
      lastError = err;
      const retryable = err && RETRYABLE_CODES.has(err.code);
      if (!retryable || attempt === maxRetries) throw err;
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt) + Math.random() * 250;
      await sleep(delay);
    }
  }

  throw lastError;
}
