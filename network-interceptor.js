/**
 * Injected into the MAIN (page) world, on both the live-transactions and
 * history-transactions pages, at document_start. Runs as an actual script of
 * business.phonepe.com — this is the only way to observe fetch/XHR calls the
 * page's own React app makes, since an isolated-world content script sees a
 * separate `window`/`fetch` and cannot intercept the page's network calls
 * directly.
 *
 * Never mutates response bodies and never delays returning them to the page;
 * matched responses are cloned and parsed asynchronously, then bridged to the
 * isolated-world content script (content.js) via window.postMessage, scoped
 * to this page's own origin.
 */

(() => {
  if (window.__gatewayInterceptorInjected) return;
  window.__gatewayInterceptorInjected = true;

  /** Live page: transactions/recent polling endpoint. History page: transactions/list endpoint. */
  const TARGET_URL_SUBSTRINGS = ['/apis/mi-web/v1/transactions/recent', '/apis/mi-web/v3/transactions/list'];
  const MESSAGE_SOURCE = '__phonepe_gateway_network__';

  /** @param {string} url */
  function matchesTarget(url) {
    return typeof url === 'string' && TARGET_URL_SUBSTRINGS.some((substring) => url.includes(substring));
  }

  /** @param {{ url: string, body: string }} payload */
  function postToContentScript(payload) {
    window.postMessage({ source: MESSAGE_SOURCE, payload }, window.location.origin);
  }

  // --- fetch interception -----------------------------------------------
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = async function patchedFetch(...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const requestInput = args[0];
        const requestUrl = typeof requestInput === 'string' ? requestInput : (requestInput && requestInput.url) || '';
        if (matchesTarget(response.url) || matchesTarget(requestUrl)) {
          response
            .clone()
            .text()
            .then((body) => postToContentScript({ url: response.url || requestUrl, body }))
            .catch(() => {}); // response body already consumed/unreadable; nothing to report
        }
      } catch {
        // Interception must never break the page's real network call.
      }
      return response;
    };
  }

  // --- XMLHttpRequest interception ---------------------------------------
  const OriginalXHR = window.XMLHttpRequest;
  if (OriginalXHR) {
    const originalOpen = OriginalXHR.prototype.open;
    const originalSend = OriginalXHR.prototype.send;

    OriginalXHR.prototype.open = function patchedOpen(method, url, ...rest) {
      this.__gatewayUrl = url;
      return originalOpen.call(this, method, url, ...rest);
    };

    OriginalXHR.prototype.send = function patchedSend(...args) {
      if (matchesTarget(this.__gatewayUrl)) {
        this.addEventListener('loadend', () => {
          try {
            if (this.readyState === 4 && typeof this.responseText === 'string') {
              postToContentScript({ url: this.__gatewayUrl, body: this.responseText });
            }
          } catch {
            // responseText not accessible for this responseType; nothing to report.
          }
        });
      }
      return originalSend.apply(this, args);
    };
  }
})();
