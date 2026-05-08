// sidepanel/sidepanel.js — Side Panel logic

const STATUS_ICONS = {
  pending: '',
  running: '',
  completed: '\u2713',  // ✓
  failed: '\u2717',     // ✗
  stopped: '\u25A0',    // ■
};

const logArea = document.getElementById('log-area');
const displayOauthUrl = document.getElementById('display-oauth-url');
const displayLocalhostUrl = document.getElementById('display-localhost-url');
const displayStatus = document.getElementById('display-status');
const statusBar = document.getElementById('status-bar');
const inputEmail = document.getElementById('input-email');
const inputPassword = document.getElementById('input-password');
const btnFetchEmail = document.getElementById('btn-fetch-email');
const btnTogglePassword = document.getElementById('btn-toggle-password');
const btnStop = document.getElementById('btn-stop');
const btnReset = document.getElementById('btn-reset');
const stepsProgress = document.getElementById('steps-progress');
const btnAutoRun = document.getElementById('btn-auto-run');
const btnAutoContinue = document.getElementById('btn-auto-continue');
const autoContinueBar = document.getElementById('auto-continue-bar');
const btnClearLog = document.getElementById('btn-clear-log');
const inputCpaBaseUrl = document.getElementById('input-cpa-base-url');
const selectCpaEndpoint = document.getElementById('select-cpa-endpoint');
const inputVpsPassword = document.getElementById('input-vps-password');
const btnOpenOptions = document.getElementById('btn-open-options');
const selectMailProvider = document.getElementById('select-mail-provider');
const rowInbucketHost = document.getElementById('row-inbucket-host');
const inputInbucketHost = document.getElementById('input-inbucket-host');
const rowInbucketMailbox = document.getElementById('row-inbucket-mailbox');
const inputInbucketMailbox = document.getElementById('input-inbucket-mailbox');
const rowCfTempMailHost = document.getElementById('row-cf-tempmail-host');
const inputCfTempMailHost = document.getElementById('input-cf-tempmail-host');
const rowCfTempMailDomain = document.getElementById('row-cf-tempmail-domain');
const selectCfTempMailDomain = document.getElementById('select-cf-tempmail-domain');
const rowCfTempMailPassword = document.getElementById('row-cf-tempmail-password');
const inputCfTempMailPassword = document.getElementById('input-cf-tempmail-password');
const inputRunCount = document.getElementById('input-run-count');
const inputAutoRotateCpa = document.getElementById('input-auto-rotate-cpa');
const selectCfDomainRotationMode = document.getElementById('select-cf-domain-rotation-mode');
const inputEnableCfTempMailSubdomain = document.getElementById('input-enable-cf-tempmail-subdomain');
const inputAutoSkipFailures = document.getElementById('input-auto-skip-failures');
const inputVerificationDelay = document.getElementById('input-verification-delay');
const inputEnableVerificationResendBeforePolling = document.getElementById('input-enable-verification-resend-before-polling');
const btnConfigToggle = document.getElementById('btn-config-toggle');
const configCardBody = document.getElementById('config-card-body');

const CONFIG_CARD_COLLAPSED_STORAGE_KEY = 'multipage-config-collapsed';
const DEFAULT_VERIFICATION_DELAY_SECONDS = 15;
let cachedCpaEndpoints = [];

// ============================================================
// Toast Notifications
// ============================================================

const toastContainer = document.getElementById('toast-container');

const TOAST_ICONS = {
  error: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
  warn: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  success: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
  info: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
};

const LOG_LEVEL_LABELS = {
  info: '信息',
  ok: '成功',
  warn: '警告',
  error: '错误',
};

function showToast(message, type = 'error', duration = 4000) {
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `${TOAST_ICONS[type] || ''}<span class="toast-msg">${escapeHtml(message)}</span><button class="toast-close">&times;</button>`;

  toast.querySelector('.toast-close').addEventListener('click', () => dismissToast(toast));
  toastContainer.appendChild(toast);

  if (duration > 0) {
    setTimeout(() => dismissToast(toast), duration);
  }
}

function dismissToast(toast) {
  if (!toast.parentNode) return;
  toast.classList.add('toast-exit');
  toast.addEventListener('animationend', () => toast.remove());
}

// ============================================================
// State Restore on load
// ============================================================

// normalizeRunCountPerCpaInput keeps the side panel count aligned with the
// background/session config semantics: N runs for each CPA endpoint.
function normalizeRunCountPerCpaInput(value = 1) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
}

// refreshRotationControlState syncs all rotation-related controls with the
// current available CPA pool and selected mail provider.
function refreshRotationControlState() {
  inputAutoRotateCpa.disabled = cachedCpaEndpoints.length <= 1;
  const disableCfTempMailOnlyControls = selectMailProvider.value !== 'cf-tempmail';
  selectCfDomainRotationMode.disabled = disableCfTempMailOnlyControls;
  inputEnableCfTempMailSubdomain.disabled = disableCfTempMailOnlyControls;
}

async function restoreState() {
  try {
    const state = await chrome.runtime.sendMessage({ type: 'GET_STATE', source: 'sidepanel' });
    const restoredCpaBaseUrl = String(
      state.vpsUrl || state.selectedCpaBaseUrl || '',
    ).trim();

    if (state.oauthUrl) {
      displayOauthUrl.textContent = state.oauthUrl;
      displayOauthUrl.classList.add('has-value');
    }
    if (state.localhostUrl) {
      displayLocalhostUrl.textContent = state.localhostUrl;
      displayLocalhostUrl.classList.add('has-value');
    }
    if (state.email) {
      inputEmail.value = state.email;
    }
    syncPasswordField(state);
    syncCpaSelectionState({
      baseUrl: restoredCpaBaseUrl,
      selectedBaseUrl: state.selectedCpaBaseUrl || '',
      vpsPassword: state.vpsPassword || '',
    });
    if (state.mailProvider) {
      selectMailProvider.value = state.mailProvider;
    }
    if (state.selectedCfTempMailDomain) {
      selectCfTempMailDomain.value = state.selectedCfTempMailDomain;
    }
    if (state.inbucketHost) {
      inputInbucketHost.value = state.inbucketHost;
    }
    if (state.inbucketMailbox) {
      inputInbucketMailbox.value = state.inbucketMailbox;
    }
    inputRunCount.value = String(normalizeRunCountPerCpaInput(state.runCountPerCpa));
    inputAutoRotateCpa.checked = Boolean(state.autoRotateCpa);
    selectCfDomainRotationMode.value = String(state.cfDomainRotationMode || 'none').trim() || 'none';
    inputEnableCfTempMailSubdomain.checked = Boolean(state.enableCfTempMailSubdomain);
    inputAutoSkipFailures.checked = Boolean(state.autoRunSkipFailures);
    inputVerificationDelay.value = String(
      Number(state.verificationCodeDelaySeconds) > 0
        ? Number(state.verificationCodeDelaySeconds)
        : DEFAULT_VERIFICATION_DELAY_SECONDS,
    );
    inputEnableVerificationResendBeforePolling.checked = Boolean(state.enableVerificationResendBeforePolling);

    if (state.stepStatuses) {
      for (const [step, status] of Object.entries(state.stepStatuses)) {
        updateStepUI(Number(step), status);
      }
    }

    if (state.logs) {
      for (const entry of state.logs) {
        appendLog(entry);
      }
    }

    updateStatusDisplay(state);
    updateProgressCounter();
    await updateMailProviderUI(state.selectedCfTempMailDomain || '');
    await loadCpaEndpoints(restoredCpaBaseUrl, state.vpsPassword || '');
    refreshRotationControlState();
  } catch (err) {
    console.error('Failed to restore state:', err);
  }
}

function syncPasswordField(state) {
  inputPassword.value = state.customPassword || state.password || '';
}

function renderCfTempMailDomainOptions(domains = [], selectedDomain = '', placeholder = '请选择后缀') {
  const normalizedSelected = String(selectedDomain || '').trim();
  const hasSelected = domains.includes(normalizedSelected);
  selectCfTempMailDomain.innerHTML = '';

  const placeholderOption = document.createElement('option');
  placeholderOption.value = '';
  placeholderOption.textContent = placeholder;
  placeholderOption.disabled = domains.length > 0;
  placeholderOption.selected = !hasSelected;
  selectCfTempMailDomain.appendChild(placeholderOption);

  domains.forEach(domain => {
    const option = document.createElement('option');
    option.value = domain;
    option.textContent = domain;
    option.selected = hasSelected && domain === normalizedSelected;
    selectCfTempMailDomain.appendChild(option);
  });

  selectCfTempMailDomain.disabled = domains.length === 0;
}

function syncCfTempMailConfigState(payload = {}) {
  if (payload.workerDomain !== undefined) {
    inputCfTempMailHost.value = payload.workerDomain || '';
  }
  if (payload.adminPassword !== undefined) {
    inputCfTempMailPassword.value = payload.adminPassword || '';
  }
  if (payload.selectedDomain !== undefined) {
    selectCfTempMailDomain.value = payload.selectedDomain || '';
  }
}

async function loadCfTempMailConfig(selectedDomain = '') {
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_CF_TEMPMAIL_CONFIG',
      source: 'sidepanel',
      payload: {},
    });

    if (response?.error) {
      throw new Error(response.error);
    }

    renderCfTempMailDomainOptions(
      response?.emailDomains || [],
      response?.selectedDomain || selectedDomain,
    );
    syncCfTempMailConfigState({
      workerDomain: response?.workerDomain || '',
      adminPassword: response?.adminPassword || '',
      selectedDomain: response?.selectedDomain || selectedDomain,
    });
  } catch (err) {
    renderCfTempMailDomainOptions([], '', 'CF 配置读取失败');
    syncCfTempMailConfigState({
      workerDomain: '',
      adminPassword: '',
      selectedDomain: '',
    });
    showToast(`读取 cf-tempmail 配置失败：${err.message}`, 'error');
  }
}

async function updateMailProviderUI(selectedCfTempMailDomain = '') {
  const useInbucket = selectMailProvider.value === 'inbucket';
  const useCfTempMail = selectMailProvider.value === 'cf-tempmail';
  rowInbucketHost.style.display = useInbucket ? '' : 'none';
  rowInbucketMailbox.style.display = useInbucket ? '' : 'none';
  rowCfTempMailHost.style.display = useCfTempMail ? '' : 'none';
  rowCfTempMailDomain.style.display = useCfTempMail ? '' : 'none';
  rowCfTempMailPassword.style.display = useCfTempMail ? '' : 'none';
  inputEmail.readOnly = useCfTempMail;
  inputEmail.placeholder = useCfTempMail
    ? '点击创建 CF 临时邮箱，步骤 3 也会自动创建'
    : '粘贴 DuckDuckGo 邮箱';
  btnFetchEmail.textContent = useCfTempMail ? '创建' : '获取';

  if (useCfTempMail) {
    await loadCfTempMailConfig(selectedCfTempMailDomain);
  }

  refreshRotationControlState();
}

function getStoredConfigCardCollapsed() {
  return localStorage.getItem(CONFIG_CARD_COLLAPSED_STORAGE_KEY) === 'true';
}

function setConfigCardCollapsed(collapsed) {
  configCardBody.hidden = collapsed;
  btnConfigToggle.setAttribute('aria-expanded', String(!collapsed));
  btnConfigToggle.classList.toggle('collapsed', collapsed);
  localStorage.setItem(CONFIG_CARD_COLLAPSED_STORAGE_KEY, String(collapsed));
}

function initConfigCardToggle() {
  setConfigCardCollapsed(getStoredConfigCardCollapsed());
  btnConfigToggle.addEventListener('click', () => {
    setConfigCardCollapsed(!configCardBody.hidden);
  });
}

function renderCpaEndpointOptions(endpoints = [], selectedBaseUrl = '', placeholder = '请选择 CPA 地址') {
  cachedCpaEndpoints = endpoints.map(endpoint => ({
    baseUrl: String(endpoint?.baseUrl || '').trim(),
  })).filter(endpoint => endpoint.baseUrl);
  const normalizedSelected = String(selectedBaseUrl || '').trim();
  const hasSelectedOption = cachedCpaEndpoints.some(
    endpoint => endpoint.baseUrl === normalizedSelected,
  );
  selectCpaEndpoint.innerHTML = '';

  const placeholderOption = document.createElement('option');
  placeholderOption.value = '';
  placeholderOption.textContent = placeholder;
  placeholderOption.disabled = endpoints.length > 0;
  placeholderOption.selected = !hasSelectedOption;
  selectCpaEndpoint.appendChild(placeholderOption);

  cachedCpaEndpoints.forEach(endpoint => {
    const option = document.createElement('option');
    option.value = endpoint.baseUrl;
    option.textContent = endpoint.baseUrl;
    option.selected = hasSelectedOption && endpoint.baseUrl === normalizedSelected;
    selectCpaEndpoint.appendChild(option);
  });

  selectCpaEndpoint.disabled = endpoints.length === 0;
  refreshRotationControlState();
}

function findSavedCpaEndpoint(baseUrl = '') {
  const normalizedBaseUrl = String(baseUrl || '').trim();
  if (!normalizedBaseUrl) return null;
  return cachedCpaEndpoints.find(endpoint => endpoint.baseUrl === normalizedBaseUrl) || null;
}

function syncCpaSelectionState(payload = {}) {
  const baseUrl =
    payload.baseUrl !== undefined
      ? String(payload.baseUrl || '').trim()
      : payload.vpsUrl !== undefined
        ? String(payload.vpsUrl || '').trim()
        : payload.selectedBaseUrl !== undefined
          ? String(payload.selectedBaseUrl || '').trim()
          : undefined;

  if (baseUrl !== undefined) {
    inputCpaBaseUrl.value = baseUrl;
  }

  if (payload.selectedBaseUrl !== undefined || baseUrl !== undefined) {
    const selectedBaseUrl = String(payload.selectedBaseUrl || '').trim();
    const matchedEndpoint = selectedBaseUrl
      ? findSavedCpaEndpoint(selectedBaseUrl)
      : findSavedCpaEndpoint(baseUrl);
    selectCpaEndpoint.value = matchedEndpoint?.baseUrl || '';
  }
  if (payload.vpsPassword !== undefined) {
    inputVpsPassword.value = payload.vpsPassword || '';
  }
}

async function loadCpaEndpoints(currentBaseUrl = '', currentPassword = '') {
  try {
    const response = await chrome.runtime.sendMessage({
      type: 'GET_CPA_ENDPOINTS',
      source: 'sidepanel',
      payload: {},
    });

    if (response?.error) {
      throw new Error(response.error);
    }

    renderCpaEndpointOptions(
      response?.endpoints || [],
      response?.selectedBaseUrl || '',
    );
    syncCpaSelectionState({
      baseUrl: currentBaseUrl || response?.selectedBaseUrl || '',
      selectedBaseUrl: response?.selectedBaseUrl || '',
      vpsPassword: currentPassword,
    });
  } catch (err) {
    renderCpaEndpointOptions([], '', 'CPA 配置读取失败');
    syncCpaSelectionState({
      baseUrl: currentBaseUrl,
      selectedBaseUrl: '',
      vpsPassword: currentPassword,
    });
    showToast(`读取 CPA 配置失败：${err.message}`, 'error');
  }
}

async function selectSavedCpaEndpoint(baseUrl = '') {
  const normalizedBaseUrl = String(baseUrl || '').trim();
  if (!normalizedBaseUrl) {
    syncCpaSelectionState({
      baseUrl: '',
      selectedBaseUrl: '',
      vpsPassword: '',
    });
    return;
  }

  const response = await chrome.runtime.sendMessage({
    type: 'SELECT_CPA_ENDPOINT',
    source: 'sidepanel',
    payload: { baseUrl: normalizedBaseUrl },
  });

  if (response?.error) {
    throw new Error(response.error);
  }

  syncCpaSelectionState({
    baseUrl: response?.vpsUrl || normalizedBaseUrl,
    selectedBaseUrl: response?.selectedBaseUrl || normalizedBaseUrl,
    vpsPassword: response?.vpsPassword || '',
  });
}

// ============================================================
// UI Updates
// ============================================================

function updateStepUI(step, status) {
  const statusEl = document.querySelector(`.step-status[data-step="${step}"]`);
  const row = document.querySelector(`.step-row[data-step="${step}"]`);

  if (statusEl) statusEl.textContent = STATUS_ICONS[status] || '';
  if (row) {
    row.className = `step-row ${status}`;
  }

  updateButtonStates();
  updateProgressCounter();
}

function updateProgressCounter() {
  let completed = 0;
  document.querySelectorAll('.step-row').forEach(row => {
    if (row.classList.contains('completed')) completed++;
  });
  stepsProgress.textContent = `${completed} / 9`;
}

function collectStepStatuses() {
  const statuses = {};
  document.querySelectorAll('.step-row').forEach(row => {
    const step = Number(row.dataset.step);
    if (row.classList.contains('completed')) statuses[step] = 'completed';
    else if (row.classList.contains('running')) statuses[step] = 'running';
    else if (row.classList.contains('failed')) statuses[step] = 'failed';
    else if (row.classList.contains('stopped')) statuses[step] = 'stopped';
    else statuses[step] = 'pending';
  });
  return statuses;
}

function shouldShowManualContinue(step, status) {
  return (step === 4 || step === 7)
    && (status === 'running' || status === 'failed' || status === 'stopped');
}

function updateButtonStates() {
  const statuses = collectStepStatuses();
  const anyRunning = Object.values(statuses).some(s => s === 'running');

  for (let step = 1; step <= 9; step++) {
    const btn = document.querySelector(`.step-btn[data-step="${step}"]`);
    if (!btn) continue;

    if (anyRunning) {
      btn.disabled = true;
    } else if (step === 1) {
      btn.disabled = false;
    } else {
      const prevStatus = statuses[step - 1];
      const currentStatus = statuses[step];
      btn.disabled = !(prevStatus === 'completed' || currentStatus === 'failed' || currentStatus === 'completed' || currentStatus === 'stopped');
    }
  }

  document.querySelectorAll('.step-continue-btn').forEach(btn => {
    const step = Number(btn.dataset.step);
    const status = statuses[step] || 'pending';
    const visible = shouldShowManualContinue(step, status);
    btn.hidden = !visible;
    btn.disabled = !visible || (anyRunning && status !== 'running');
  });

  updateStopButtonState(anyRunning || autoContinueBar.style.display !== 'none');
}

function updateStopButtonState(active) {
  btnStop.disabled = !active;
}

function updateStatusDisplay(state) {
  if (!state || !state.stepStatuses) return;

  statusBar.className = 'status-bar';

  const running = Object.entries(state.stepStatuses).find(([, s]) => s === 'running');
  if (running) {
    displayStatus.textContent = `步骤 ${running[0]} 运行中...`;
    statusBar.classList.add('running');
    return;
  }

  const failed = Object.entries(state.stepStatuses).find(([, s]) => s === 'failed');
  if (failed) {
    displayStatus.textContent = `步骤 ${failed[0]} 失败`;
    statusBar.classList.add('failed');
    return;
  }

  const stopped = Object.entries(state.stepStatuses).find(([, s]) => s === 'stopped');
  if (stopped) {
    displayStatus.textContent = `步骤 ${stopped[0]} 已停止`;
    statusBar.classList.add('stopped');
    return;
  }

  const lastCompleted = Object.entries(state.stepStatuses)
    .filter(([, s]) => s === 'completed')
    .map(([k]) => Number(k))
    .sort((a, b) => b - a)[0];

  if (lastCompleted === 9) {
    displayStatus.textContent = '全部步骤已完成';
    statusBar.classList.add('completed');
  } else if (lastCompleted) {
    displayStatus.textContent = `步骤 ${lastCompleted} 已完成`;
  } else {
    displayStatus.textContent = '就绪';
  }
}

function appendLog(entry) {
  const time = new Date(entry.timestamp).toLocaleTimeString('zh-CN', { hour12: false });
  const levelLabel = LOG_LEVEL_LABELS[entry.level] || entry.level;
  const line = document.createElement('div');
  line.className = `log-line log-${entry.level}`;

  const stepMatch = entry.message.match(/(?:Step\s+(\d+)|步骤\s*(\d+))/);
  const stepNum = stepMatch ? (stepMatch[1] || stepMatch[2]) : null;

  let html = `<span class="log-time">${time}</span> `;
  html += `<span class="log-level log-level-${entry.level}">${levelLabel}</span> `;
  if (stepNum) {
    html += `<span class="log-step-tag step-${stepNum}">步${stepNum}</span>`;
  }
  html += `<span class="log-msg">${escapeHtml(entry.message)}</span>`;

  line.innerHTML = html;
  logArea.appendChild(line);
  logArea.scrollTop = logArea.scrollHeight;
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

async function fetchDuckEmail() {
  const defaultLabel = '获取';
  btnFetchEmail.disabled = true;
  btnFetchEmail.textContent = '...';

  try {
    const response = await chrome.runtime.sendMessage({
      type: 'FETCH_DUCK_EMAIL',
      source: 'sidepanel',
      payload: { generateNew: true },
    });

    if (response?.error) {
      throw new Error(response.error);
    }
    if (!response?.email) {
      throw new Error('未返回 Duck 邮箱。');
    }

    inputEmail.value = response.email;
    showToast(`已获取 ${response.email}`, 'success', 2500);
    return response.email;
  } catch (err) {
    showToast(`自动获取失败：${err.message}`, 'error');
    throw err;
  } finally {
    btnFetchEmail.disabled = false;
    btnFetchEmail.textContent = defaultLabel;
  }
}

async function fetchEmailForSelectedProvider() {
  const isCfTempMail = selectMailProvider.value === 'cf-tempmail';
  const defaultLabel = isCfTempMail ? '创建' : '获取';
  btnFetchEmail.disabled = true;
  btnFetchEmail.textContent = '...';

  try {
    if (isCfTempMail) {
      const response = await chrome.runtime.sendMessage({
        type: 'FETCH_PROVIDER_EMAIL',
        source: 'sidepanel',
        payload: {},
      });

      if (response?.error) {
        throw new Error(response.error);
      }
      if (!response?.email) {
        throw new Error('未返回 cf-tempmail 邮箱。');
      }

      inputEmail.value = response.email;
      showToast(`已创建 ${response.email}`, 'success', 2500);
      return response.email;
    }

    return await fetchDuckEmail();
  } finally {
    btnFetchEmail.disabled = false;
    btnFetchEmail.textContent = defaultLabel;
  }
}

function syncPasswordToggleLabel() {
  btnTogglePassword.textContent = inputPassword.type === 'password' ? '显示' : '隐藏';
}

// ============================================================
// Button Handlers
// ============================================================

document.querySelectorAll('.step-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const step = Number(btn.dataset.step);
    if (step === 3) {
      const email = inputEmail.value.trim();
      if (!email) {
        showToast('请先粘贴邮箱，或先点击获取。', 'warn');
        return;
      }
      await chrome.runtime.sendMessage({ type: 'EXECUTE_STEP', source: 'sidepanel', payload: { step, email } });
    } else {
      await chrome.runtime.sendMessage({ type: 'EXECUTE_STEP', source: 'sidepanel', payload: { step } });
    }
  });
});

document.querySelectorAll('.step-continue-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    const step = Number(btn.dataset.step);
    btn.disabled = true;
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'MANUAL_CONTINUE_STEP',
        source: 'sidepanel',
        payload: { step },
      });
      if (response?.error) {
        throw new Error(response.error);
      }
    } catch (err) {
      showToast(`步骤 ${step} 手动继续失败：${err.message}`, 'error');
      btn.disabled = false;
    }
  });
});

btnFetchEmail.addEventListener('click', async () => {
  await fetchEmailForSelectedProvider().catch(() => {});
});

btnTogglePassword.addEventListener('click', () => {
  inputPassword.type = inputPassword.type === 'password' ? 'text' : 'password';
  syncPasswordToggleLabel();
});

btnStop.addEventListener('click', async () => {
  btnStop.disabled = true;
  await chrome.runtime.sendMessage({ type: 'STOP_FLOW', source: 'sidepanel', payload: {} });
  showToast('正在停止当前流程...', 'warn', 2000);
});

// Auto Run
btnAutoRun.addEventListener('click', async () => {
  const runCountPerCpa = normalizeRunCountPerCpaInput(inputRunCount.value);
  inputRunCount.value = String(runCountPerCpa);
  btnAutoRun.disabled = true;
  inputRunCount.disabled = true;
  btnAutoRun.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg> 运行中...';
  await chrome.runtime.sendMessage({
    type: 'AUTO_RUN',
    source: 'sidepanel',
    payload: {
      runCountPerCpa,
      autoRunSkipFailures: inputAutoSkipFailures.checked,
    },
  });
});

btnAutoContinue.addEventListener('click', async () => {
  const email = inputEmail.value.trim();
  if (!email) {
    showToast('请先获取或粘贴 DuckDuckGo 邮箱。', 'warn');
    return;
  }
  autoContinueBar.style.display = 'none';
  await chrome.runtime.sendMessage({ type: 'RESUME_AUTO_RUN', source: 'sidepanel', payload: { email } });
});

// Reset
btnReset.addEventListener('click', async () => {
  if (confirm('确认重置全部步骤和数据吗？')) {
    await chrome.runtime.sendMessage({ type: 'RESET', source: 'sidepanel' });
    displayOauthUrl.textContent = '等待中...';
    displayOauthUrl.classList.remove('has-value');
    displayLocalhostUrl.textContent = '等待中...';
    displayLocalhostUrl.classList.remove('has-value');
    inputEmail.value = '';
    displayStatus.textContent = '就绪';
    statusBar.className = 'status-bar';
    logArea.innerHTML = '';
    document.querySelectorAll('.step-row').forEach(row => row.className = 'step-row');
    document.querySelectorAll('.step-status').forEach(el => el.textContent = '');
    btnAutoRun.disabled = false;
    inputRunCount.disabled = false;
    btnAutoRun.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg> 自动';
    autoContinueBar.style.display = 'none';
    updateStopButtonState(false);
    updateButtonStates();
    updateProgressCounter();
  }
});

// Clear log
btnClearLog.addEventListener('click', () => {
  logArea.innerHTML = '';
});

// Save settings on change
inputEmail.addEventListener('change', async () => {
  const email = inputEmail.value.trim();
  if (email) {
    await chrome.runtime.sendMessage({ type: 'SAVE_EMAIL', source: 'sidepanel', payload: { email } });
  }
});

selectCpaEndpoint.addEventListener('change', async () => {
  const baseUrl = selectCpaEndpoint.value.trim();
  if (!baseUrl) {
    syncCpaSelectionState({
      baseUrl: '',
      selectedBaseUrl: '',
      vpsPassword: '',
    });
    return;
  }

  try {
    await selectSavedCpaEndpoint(baseUrl);
  } catch (err) {
    syncCpaSelectionState({
      baseUrl,
      selectedBaseUrl: '',
      vpsPassword: '',
    });
    showToast(`同步 CPA 配置失败：${err.message}`, 'error');
    await loadCpaEndpoints(baseUrl, '');
  }
});

inputCpaBaseUrl.addEventListener('change', async () => {
  const baseUrl = inputCpaBaseUrl.value.trim();
  inputCpaBaseUrl.value = baseUrl;
  const matchedEndpoint = findSavedCpaEndpoint(baseUrl);

  if (matchedEndpoint) {
    try {
      await selectSavedCpaEndpoint(matchedEndpoint.baseUrl);
    } catch (err) {
      showToast(`同步 CPA 配置失败：${err.message}`, 'error');
      await loadCpaEndpoints(baseUrl, inputVpsPassword.value);
    }
    return;
  }

  selectCpaEndpoint.value = '';
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { vpsUrl: baseUrl },
  });
});

inputVpsPassword.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { vpsPassword: inputVpsPassword.value },
  });
});

btnOpenOptions.addEventListener('click', async () => {
  try {
    await chrome.runtime.openOptionsPage();
  } catch (err) {
    showToast(`打开配置页失败：${err.message}`, 'error');
  }
});

inputPassword.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { customPassword: inputPassword.value },
  });
});

selectMailProvider.addEventListener('change', async () => {
  await updateMailProviderUI(selectCfTempMailDomain.value);
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING', source: 'sidepanel',
    payload: { mailProvider: selectMailProvider.value },
  });
});

selectCfTempMailDomain.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { selectedCfTempMailDomain: selectCfTempMailDomain.value },
  });
});

inputRunCount.addEventListener('change', async () => {
  const runCountPerCpa = normalizeRunCountPerCpaInput(inputRunCount.value);
  inputRunCount.value = String(runCountPerCpa);
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { runCountPerCpa },
  });
});

inputAutoRotateCpa.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { autoRotateCpa: inputAutoRotateCpa.checked },
  });
});

selectCfDomainRotationMode.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { cfDomainRotationMode: selectCfDomainRotationMode.value },
  });
});

inputEnableCfTempMailSubdomain.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: {
      enableCfTempMailSubdomain: inputEnableCfTempMailSubdomain.checked,
    },
  });
});

inputInbucketMailbox.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { inbucketMailbox: inputInbucketMailbox.value.trim() },
  });
});

inputInbucketHost.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { inbucketHost: inputInbucketHost.value.trim() },
  });
});

inputAutoSkipFailures.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { autoRunSkipFailures: inputAutoSkipFailures.checked },
  });
});

inputVerificationDelay.addEventListener('change', async () => {
  const seconds = parseInt(inputVerificationDelay.value, 10);
  const normalizedSeconds =
    Number.isFinite(seconds) && seconds > 0
      ? seconds
      : DEFAULT_VERIFICATION_DELAY_SECONDS;
  inputVerificationDelay.value = String(normalizedSeconds);
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: { verificationCodeDelaySeconds: normalizedSeconds },
  });
});

inputEnableVerificationResendBeforePolling.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({
    type: 'SAVE_SETTING',
    source: 'sidepanel',
    payload: {
      enableVerificationResendBeforePolling:
        inputEnableVerificationResendBeforePolling.checked,
    },
  });
});

// ============================================================
// Listen for Background broadcasts
// ============================================================

chrome.runtime.onMessage.addListener((message) => {
  switch (message.type) {
    case 'LOG_ENTRY':
      appendLog(message.payload);
      if (message.payload.level === 'error') {
        showToast(message.payload.message, 'error');
      }
      break;

    case 'STEP_STATUS_CHANGED': {
      const { step, status } = message.payload;
      updateStepUI(step, status);
      chrome.runtime.sendMessage({ type: 'GET_STATE', source: 'sidepanel' }).then(updateStatusDisplay);
      if (status === 'completed') {
        chrome.runtime.sendMessage({ type: 'GET_STATE', source: 'sidepanel' }).then(state => {
          syncPasswordField(state);
          if (state.oauthUrl) {
            displayOauthUrl.textContent = state.oauthUrl;
            displayOauthUrl.classList.add('has-value');
          }
          if (state.localhostUrl) {
            displayLocalhostUrl.textContent = state.localhostUrl;
            displayLocalhostUrl.classList.add('has-value');
          }
        });
      }
      break;
    }

    case 'AUTO_RUN_RESET': {
      // Full UI reset for next run
      displayOauthUrl.textContent = '等待中...';
      displayOauthUrl.classList.remove('has-value');
      displayLocalhostUrl.textContent = '等待中...';
      displayLocalhostUrl.classList.remove('has-value');
      inputEmail.value = '';
      displayStatus.textContent = '就绪';
      statusBar.className = 'status-bar';
      logArea.innerHTML = '';
      document.querySelectorAll('.step-row').forEach(row => row.className = 'step-row');
      document.querySelectorAll('.step-status').forEach(el => el.textContent = '');
      updateStopButtonState(false);
      updateProgressCounter();
      break;
    }

    case 'DATA_UPDATED': {
      if (message.payload.email) {
        inputEmail.value = message.payload.email;
      }
      if (message.payload.password !== undefined) {
        inputPassword.value = message.payload.password || '';
      }
      if (
        message.payload.selectedCpaBaseUrl !== undefined
        || message.payload.vpsUrl !== undefined
        || message.payload.vpsPassword !== undefined
      ) {
        syncCpaSelectionState({
          baseUrl:
            message.payload.vpsUrl !== undefined
              ? message.payload.vpsUrl
              : message.payload.selectedCpaBaseUrl,
          selectedBaseUrl: message.payload.selectedCpaBaseUrl,
          vpsPassword: message.payload.vpsPassword,
        });
      }
      if (message.payload.selectedCfTempMailDomain !== undefined) {
        selectCfTempMailDomain.value = message.payload.selectedCfTempMailDomain || '';
      }
      if (message.payload.oauthUrl) {
        displayOauthUrl.textContent = message.payload.oauthUrl;
        displayOauthUrl.classList.add('has-value');
      }
      if (message.payload.localhostUrl) {
        displayLocalhostUrl.textContent = message.payload.localhostUrl;
        displayLocalhostUrl.classList.add('has-value');
      }
      break;
    }

    case 'AUTO_RUN_STATUS': {
      const { phase, currentRun, totalRuns, attemptRun } = message.payload;
      const attemptLabel = attemptRun ? ` · 尝试${attemptRun}` : '';
      const runLabel = totalRuns > 1 ? ` (${currentRun}/${totalRuns}${attemptLabel})` : (attemptLabel ? ` (${attemptLabel.slice(3)})` : '');
      switch (phase) {
        case 'waiting_email':
          autoContinueBar.style.display = 'flex';
          btnAutoRun.innerHTML = `已暂停${runLabel}`;
          updateStopButtonState(true);
          break;
        case 'running':
          btnAutoRun.innerHTML = `运行中${runLabel}`;
          updateStopButtonState(true);
          break;
        case 'retrying':
          btnAutoRun.innerHTML = `重试中${runLabel}`;
          updateStopButtonState(true);
          break;
        case 'complete':
          btnAutoRun.disabled = false;
          inputRunCount.disabled = false;
          btnAutoRun.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg> 自动';
          autoContinueBar.style.display = 'none';
          updateStopButtonState(false);
          break;
        case 'stopped':
          btnAutoRun.disabled = false;
          inputRunCount.disabled = false;
          btnAutoRun.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg> 自动';
          autoContinueBar.style.display = 'none';
          updateStopButtonState(false);
          break;
      }
      break;
    }
  }
});

// ============================================================
// Theme Toggle
// ============================================================

const btnTheme = document.getElementById('btn-theme');

function setTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('multipage-theme', theme);
}

function initTheme() {
  const saved = localStorage.getItem('multipage-theme');
  if (saved) {
    setTheme(saved);
  } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
    setTheme('dark');
  }
}

btnTheme.addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme');
  setTheme(current === 'dark' ? 'light' : 'dark');
});

// ============================================================
// Init
// ============================================================

initTheme();
initConfigCardToggle();
restoreState().then(() => {
  syncPasswordToggleLabel();
  updateButtonStates();
});
