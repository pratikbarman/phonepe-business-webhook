/**
 * Popup UI controller. Never reads page/network data directly; only loads/saves webhook settings,
 * validates input, displays status, and sends commands to the background
 * service worker.
 */

import { MESSAGE_TYPES } from './utils.js';

const TARGET_URL_PREFIXES = [
  'https://business.phonepe.com/transactions/live',
  'https://business.phonepe.com/transactions/history',
];

const els = {
  errorBanner: document.getElementById('error-banner'),
  tabButtons: document.querySelectorAll('.tab-btn'),
  panels: document.querySelectorAll('.panel'),
  settingsForm: document.getElementById('settings-form'),
  saveSettingsBtn: document.getElementById('saveSettingsBtn'),
  webhookUrl: document.getElementById('webhookUrl'),
  webhookMethod: document.getElementById('webhookMethod'),
  authType: document.getElementById('authType'),
  authTokenField: document.getElementById('authTokenField'),
  authToken: document.getElementById('authToken'),
  apiKeyHeaderField: document.getElementById('apiKeyHeaderField'),
  apiKeyHeaderName: document.getElementById('apiKeyHeaderName'),
  apiKeyValueField: document.getElementById('apiKeyValueField'),
  apiKeyValue: document.getElementById('apiKeyValue'),
  syncNowBtn: document.getElementById('syncNowBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
  statusText: document.getElementById('statusText'),
  watchdogText: document.getElementById('watchdogText'),
  progressText: document.getElementById('progressText'),
  statsGrid: document.getElementById('statsGrid'),
  historyList: document.getElementById('historyList'),
};

function showError(message) {
  els.errorBanner.textContent = message;
  els.errorBanner.classList.remove('hidden');
}

function clearError() {
  els.errorBanner.classList.add('hidden');
  els.errorBanner.textContent = '';
}

function sendMessage(type, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, payload }, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: { code: 'CHROME_API_ERROR', message: chrome.runtime.lastError.message } });
        return;
      }
      resolve(response);
    });
  });
}

function switchTab(tabName) {
  els.tabButtons.forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  els.panels.forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${tabName}`);
  });
}

els.tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

els.authType.addEventListener('change', updateAuthFieldsVisibility);

function updateAuthFieldsVisibility() {
  const type = els.authType.value;
  els.authTokenField.classList.toggle('hidden', type !== 'bearer');
  els.apiKeyHeaderField.classList.toggle('hidden', type !== 'apiKey');
  els.apiKeyValueField.classList.toggle('hidden', type !== 'apiKey');
}

function populateSettingsForm(settings) {
  if (!settings) return;
  els.webhookUrl.value = settings.webhook?.url || '';
  els.webhookMethod.value = settings.webhook?.method || 'POST';
  els.authType.value = settings.webhook?.authType || 'none';
  els.authToken.value = settings.webhook?.authToken || '';
  els.apiKeyHeaderName.value = settings.webhook?.apiKeyHeaderName || 'X-API-Key';
  els.apiKeyValue.value = settings.webhook?.apiKeyValue || '';
  updateAuthFieldsVisibility();
}

function isValidWebhookUrl(urlString) {
  try {
    const url = new URL(urlString);
    const isLocalhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return url.protocol === 'https:' || (url.protocol === 'http:' && isLocalhost);
  } catch {
    return false;
  }
}

let saveResetTimer = null;

/** @param {'idle'|'saving'|'saved'} state */
function setSaveButtonState(state) {
  clearTimeout(saveResetTimer);
  if (state === 'saving') {
    els.saveSettingsBtn.disabled = true;
    els.saveSettingsBtn.textContent = 'Saving…';
  } else if (state === 'saved') {
    els.saveSettingsBtn.disabled = false;
    els.saveSettingsBtn.textContent = 'Saved';
    saveResetTimer = setTimeout(() => setSaveButtonState('idle'), 1500);
  } else {
    els.saveSettingsBtn.disabled = false;
    els.saveSettingsBtn.textContent = 'Save Settings';
  }
}

els.settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();

  const webhookUrl = els.webhookUrl.value.trim();
  const authType = els.authType.value;

  if (!isValidWebhookUrl(webhookUrl)) {
    showError('Webhook URL must use https:// (http:// only allowed for localhost).');
    return;
  }
  if (authType === 'bearer' && !els.authToken.value.trim()) {
    showError('Bearer token is required for Bearer authentication.');
    return;
  }
  if (authType === 'apiKey' && (!els.apiKeyHeaderName.value.trim() || !els.apiKeyValue.value.trim())) {
    showError('API key header name and value are required for API Key authentication.');
    return;
  }

  setSaveButtonState('saving');

  // Only the webhook origin needs a runtime-granted permission now — the
  // PhonePe transactions page is a permanent grant declared in the manifest.
  const webhookOrigin = new URL(webhookUrl).origin + '/*';
  const hadPermissionAlready = await new Promise((resolve) => {
    chrome.permissions.contains({ origins: [webhookOrigin] }, (result) => resolve(Boolean(result)));
  });
  const granted = hadPermissionAlready || (await new Promise((resolve) => {
    chrome.permissions.request({ origins: [webhookOrigin] }, (result) => resolve(Boolean(result)));
  }));
  if (!granted) {
    showError('Webhook host permission was not granted. Sync cannot deliver transactions without it.');
    setSaveButtonState('idle');
    return;
  }

  const settings = {
    webhook: {
      url: webhookUrl,
      method: els.webhookMethod.value,
      authType,
      authToken: els.authToken.value,
      apiKeyHeaderName: els.apiKeyHeaderName.value.trim() || 'X-API-Key',
      apiKeyValue: els.apiKeyValue.value,
      extraHeaders: {},
    },
    sync: { batchSize: 200 },
  };

  const response = await sendMessage(MESSAGE_TYPES.SAVE_SETTINGS, settings);
  if (!response.ok) {
    showError(response.error.message);
    setSaveButtonState('idle');
    return;
  }

  if (!hadPermissionAlready) {
    // A host permission granted at runtime is not picked up by the background
    // service worker's fetch() until it restarts (a known Chrome MV3 quirk) —
    // without this, sync would silently keep failing until the user manually
    // restarted the browser. Reloading the extension now restarts the worker
    // immediately so the new permission takes effect.
    els.statusText.textContent = 'Reloading extension to apply new permission…';
    setTimeout(() => chrome.runtime.reload(), 300);
    return;
  }

  setSaveButtonState('saved');
});

let isOnTargetPage = false;

function setSyncingUi(isRunning) {
  els.syncNowBtn.disabled = isRunning || !isOnTargetPage;
  els.syncNowBtn.textContent = isRunning ? 'Rescanning…' : 'Force Rescan Now';
  els.cancelBtn.classList.toggle('hidden', !isRunning);
}

/** @returns {Promise<chrome.tabs.Tab | undefined>} the active tab, if it's the PhonePe transactions page */
async function getTargetTab() {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab && activeTab.url && TARGET_URL_PREFIXES.some((prefix) => activeTab.url.startsWith(prefix))) return activeTab;
  return undefined;
}

async function refreshTargetPageBanner() {
  const targetTab = await getTargetTab();
  isOnTargetPage = Boolean(targetTab);
  els.syncNowBtn.disabled = !isOnTargetPage;
}

els.syncNowBtn.addEventListener('click', async () => {
  clearError();
  const targetTab = await getTargetTab();
  if (!targetTab) {
    showError('Open the PhonePe transactions page first.');
    return;
  }
  const response = await sendMessage(MESSAGE_TYPES.START_SYNC, { tabId: targetTab.id });
  if (!response.ok) {
    showError(response.error.message);
    return;
  }
  setSyncingUi(true);
  els.statusText.textContent = 'Running';
  els.progressText.textContent = 'Rescanning…';
});

els.cancelBtn.addEventListener('click', async () => {
  await sendMessage(MESSAGE_TYPES.CANCEL_SYNC);
});

function renderStats(statistics) {
  els.statsGrid.innerHTML = '';
  const tiles = [
    ['Read', statistics.totalRead],
    ['Sent', statistics.totalSent],
    ['Duplicates skipped', statistics.totalDuplicatesSkipped],
    ['Failed', statistics.totalFailed],
  ];
  for (const [label, value] of tiles) {
    const tile = document.createElement('div');
    tile.className = 'stat-tile';
    const valueEl = document.createElement('div');
    valueEl.className = 'value';
    valueEl.textContent = String(value);
    const labelEl = document.createElement('div');
    labelEl.className = 'label';
    labelEl.textContent = label;
    tile.append(valueEl, labelEl);
    els.statsGrid.append(tile);
  }
}

function renderHistory(entries) {
  els.historyList.innerHTML = '';
  for (const entry of entries) {
    const li = document.createElement('li');
    li.className = 'history-item';

    const row1 = document.createElement('div');
    row1.className = 'row1';
    const statusSpan = document.createElement('span');
    statusSpan.className = `status-${entry.status}`;
    statusSpan.textContent = entry.status;
    const timeSpan = document.createElement('span');
    timeSpan.textContent = new Date(entry.startedAt).toLocaleString();
    row1.append(statusSpan, timeSpan);

    const row2 = document.createElement('div');
    row2.className = 'row2';
    const trigger = entry.trigger === 'manual' ? 'manual' : 'auto';
    row2.textContent = `[${trigger}] Read ${entry.rowsRead} · New ${entry.rowsNew} · Sent ${entry.rowsSent} · Failed ${entry.rowsFailed}`;

    li.append(row1, row2);
    els.historyList.append(li);
  }
}

const WATCHDOG_LABELS = { active: 'Live', stale: 'Stale', 'no-tab': 'No tab open', unknown: 'Checking…' };
const WATCHDOG_CLASSES = { active: 'status-success', stale: 'status-failed', 'no-tab': 'muted', unknown: 'muted' };

/** @param {{state?: string, message?: string}} [watchdog] */
function renderWatchdog(watchdog) {
  const state = (watchdog && watchdog.state) || 'unknown';
  els.watchdogText.textContent = WATCHDOG_LABELS[state] || state;
  els.watchdogText.className = `status-value ${WATCHDOG_CLASSES[state] || ''}`;
  els.watchdogText.title = (watchdog && watchdog.message) || '';
}

async function refreshStatusAndStats() {
  const response = await sendMessage(MESSAGE_TYPES.GET_STATUS);
  if (!response.ok) return;
  const { lastStatus, statistics } = response.data;
  const isRunning = lastStatus.state === 'running';
  setSyncingUi(isRunning);
  els.statusText.textContent = isRunning ? 'Running' : 'Idle';
  els.progressText.textContent = lastStatus.message || '';
  renderWatchdog(lastStatus.watchdog);
  renderStats(statistics);
}

async function refreshHistory() {
  const response = await sendMessage(MESSAGE_TYPES.GET_HISTORY, { limit: 50 });
  if (response.ok) renderHistory(response.data);
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || !message.type) return;
  if (message.type === MESSAGE_TYPES.SYNC_PROGRESS) {
    const p = message.payload;
    if (p.stage === 'read') els.progressText.textContent = `Read ${p.rowCount} rows…`;
    else if (p.stage === 'deduped') els.progressText.textContent = `${p.newCount} new, ${p.duplicateCount} duplicates…`;
    else if (p.stage === 'sending') els.progressText.textContent = `Sending batch ${p.batchIndex}/${p.batchCount}…`;
  } else if (message.type === MESSAGE_TYPES.SYNC_COMPLETE) {
    setSyncingUi(false);
    els.statusText.textContent = 'Idle';
    els.progressText.textContent = `Finished: ${message.payload.summary.status}`;
    refreshStatusAndStats();
    refreshHistory();
  } else if (message.type === MESSAGE_TYPES.SYNC_ERROR) {
    setSyncingUi(false);
    els.statusText.textContent = 'Idle';
    showError(message.payload.error.message);
    refreshStatusAndStats();
    refreshHistory();
  } else if (message.type === MESSAGE_TYPES.WATCHDOG_STATUS) {
    renderWatchdog(message.payload);
  }
});

async function init() {
  const settingsResponse = await sendMessage(MESSAGE_TYPES.GET_SETTINGS);
  if (settingsResponse.ok) populateSettingsForm(settingsResponse.data);
  await refreshTargetPageBanner();
  await refreshStatusAndStats();
  await refreshHistory();
}

init();
