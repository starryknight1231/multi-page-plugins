const statusBanner = document.getElementById("status-banner");
const btnImport = document.getElementById("btn-import");
const importFile = document.getElementById("import-file");
const btnExport = document.getElementById("btn-export");
const btnSave = document.getElementById("btn-save");
const btnResetConfig = document.getElementById("btn-reset-config");
const tabButtons = Array.from(document.querySelectorAll("[data-tab-target]"));
const tabPanels = Array.from(document.querySelectorAll("[data-tab-panel]"));
const cpaEndpointsList = document.getElementById("cpa-endpoints-list");
const btnAddCpaEndpoint = document.getElementById("btn-add-cpa-endpoint");
const inputCfWorkerDomain = document.getElementById("input-cf-worker-domain");
const textareaCfEmailDomains = document.getElementById("textarea-cf-email-domains");
const inputCfAdminPassword = document.getElementById("input-cf-admin-password");
const inputDefaultSelectedCpaBaseUrl = document.getElementById(
  "input-default-selected-cpa-base-url",
);
const inputDefaultSelectedCpaToken = document.getElementById(
  "input-default-selected-cpa-token",
);
const inputDefaultAutoRotateCpa = document.getElementById(
  "input-default-auto-rotate-cpa",
);
const inputDefaultRunCountPerCpa = document.getElementById(
  "input-default-run-count-per-cpa",
);
const selectDefaultMailProvider = document.getElementById(
  "select-default-mail-provider",
);
const inputDefaultSelectedCfDomain = document.getElementById(
  "input-default-selected-cf-domain",
);
const selectDefaultCfDomainRotationMode = document.getElementById(
  "select-default-cf-domain-rotation-mode",
);
const inputDefaultEnableCfTempMailSubdomain = document.getElementById(
  "input-default-enable-cf-tempmail-subdomain",
);
const inputDefaultVerificationDelay = document.getElementById(
  "input-default-verification-delay",
);
const inputDefaultEnableResend = document.getElementById(
  "input-default-enable-resend",
);
const inputDefaultAutoSkip = document.getElementById("input-default-auto-skip");
const inputDefaultInbucketHost = document.getElementById(
  "input-default-inbucket-host",
);
const inputDefaultInbucketMailbox = document.getElementById(
  "input-default-inbucket-mailbox",
);
const inputDefaultCustomPassword = document.getElementById(
  "input-default-custom-password",
);
const DEFAULT_OPTIONS_TAB = "config";

const DEFAULT_PLUGIN_CONFIG = {
  schemaVersion: 1,
  cpa: {
    endpoints: [],
  },
  email: {
    cfTempmail: {
      workerDomain: "",
      emailDomains: [],
      adminPasswordBase64: "",
    },
  },
  defaults: {
    selectedCpaBaseUrl: "",
    selectedCpaTokenBase64: "",
    autoRotateCpa: false,
    runCountPerCpa: 1,
    cfDomainRotationMode: "none",
    enableCfTempMailSubdomain: false,
    mailProvider: "163",
    selectedCfTempMailDomain: "",
    verificationCodeDelaySeconds: 15,
    enableVerificationResendBeforePolling: false,
    autoRunSkipFailures: false,
    inbucketHost: "",
    inbucketMailbox: "",
    customPassword: "",
  },
};

function setStatus(message, type = "info") {
  statusBanner.textContent = message;
  statusBanner.className = `status-banner ${type}`;
}

function setActiveTab(tabName = DEFAULT_OPTIONS_TAB) {
  const normalizedTabName = String(tabName || DEFAULT_OPTIONS_TAB).trim() || DEFAULT_OPTIONS_TAB;

  tabButtons.forEach((button) => {
    const isActive = button.dataset.tabTarget === normalizedTabName;
    button.setAttribute("aria-selected", String(isActive));
    if (isActive) {
      button.classList.add("is-active");
    } else {
      button.classList.remove("is-active");
    }
  });

  tabPanels.forEach((panel) => {
    panel.hidden = panel.dataset.tabPanel !== normalizedTabName;
  });
}

function encodeBase64Text(value = "") {
  const normalizedValue = String(value ?? "");
  if (typeof btoa === "function") {
    return btoa(normalizedValue);
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(normalizedValue, "utf8").toString("base64");
  }
  throw new Error("当前环境不支持 base64 编码。");
}

function decodeBase64Text(value = "") {
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) return "";

  try {
    if (typeof atob === "function") {
      return atob(normalizedValue);
    }
    if (typeof Buffer !== "undefined") {
      return Buffer.from(normalizedValue, "base64").toString("utf8");
    }
  } catch {
    return "";
  }

  return "";
}

function normalizeRunCountPerCpa(value = 1) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
}

function normalizeCfDomainRotationMode(value = "") {
  const normalizedValue = String(value || "").trim();
  return ["none", "per_success", "per_cpa_switch"].includes(normalizedValue)
    ? normalizedValue
    : "none";
}

function normalizePluginConfig(config = {}) {
  const source =
    config && typeof config === "object" && !Array.isArray(config) ? config : {};

  return {
    schemaVersion: Number(source.schemaVersion) > 0 ? Number(source.schemaVersion) : 1,
    cpa: {
      endpoints: Array.isArray(source?.cpa?.endpoints)
        ? source.cpa.endpoints
            .map((endpoint) => ({
              baseUrl: String(endpoint?.baseUrl || "").trim(),
              tokenBase64: String(endpoint?.tokenBase64 || "").trim(),
            }))
            .filter((endpoint) => endpoint.baseUrl)
        : [],
    },
    email: {
      cfTempmail: {
        workerDomain: String(source?.email?.cfTempmail?.workerDomain || "").trim(),
        emailDomains: Array.isArray(source?.email?.cfTempmail?.emailDomains)
          ? source.email.cfTempmail.emailDomains
              .map((domain) => String(domain || "").trim())
              .filter(Boolean)
          : [],
        adminPasswordBase64: String(
          source?.email?.cfTempmail?.adminPasswordBase64 || "",
        ).trim(),
      },
    },
    defaults: {
      ...DEFAULT_PLUGIN_CONFIG.defaults,
      ...((source && source.defaults) || {}),
      selectedCpaBaseUrl: String(source?.defaults?.selectedCpaBaseUrl || "").trim(),
      selectedCpaTokenBase64: String(
        source?.defaults?.selectedCpaTokenBase64 || "",
      ).trim(),
      autoRotateCpa: Boolean(source?.defaults?.autoRotateCpa),
      runCountPerCpa: normalizeRunCountPerCpa(
        source?.defaults?.runCountPerCpa,
      ),
      cfDomainRotationMode: normalizeCfDomainRotationMode(
        source?.defaults?.cfDomainRotationMode,
      ),
      enableCfTempMailSubdomain: Boolean(
        source?.defaults?.enableCfTempMailSubdomain,
      ),
      mailProvider: String(
        source?.defaults?.mailProvider || DEFAULT_PLUGIN_CONFIG.defaults.mailProvider,
      ).trim(),
      selectedCfTempMailDomain: String(
        source?.defaults?.selectedCfTempMailDomain || "",
      ).trim(),
      verificationCodeDelaySeconds:
        Number(source?.defaults?.verificationCodeDelaySeconds) > 0
          ? Number(source.defaults.verificationCodeDelaySeconds)
          : DEFAULT_PLUGIN_CONFIG.defaults.verificationCodeDelaySeconds,
      enableVerificationResendBeforePolling: Boolean(
        source?.defaults?.enableVerificationResendBeforePolling,
      ),
      autoRunSkipFailures: Boolean(source?.defaults?.autoRunSkipFailures),
      inbucketHost: String(source?.defaults?.inbucketHost || "").trim(),
      inbucketMailbox: String(source?.defaults?.inbucketMailbox || "").trim(),
      customPassword: String(source?.defaults?.customPassword || ""),
    },
  };
}

function getConfiguredCpaEndpointCount() {
  return Array.from(cpaEndpointsList.children || []).filter((row) =>
    String(row.__refs?.baseInput?.value || "").trim(),
  ).length;
}

// refreshRotationControlState 统一刷新轮换相关控件的可用态
function refreshRotationControlState() {
  inputDefaultAutoRotateCpa.disabled = getConfiguredCpaEndpointCount() <= 1;
  const disableCfTempMailOnlyControls =
    selectDefaultMailProvider.value !== "cf-tempmail";
  selectDefaultCfDomainRotationMode.disabled = disableCfTempMailOnlyControls;
  inputDefaultEnableCfTempMailSubdomain.disabled =
    disableCfTempMailOnlyControls;
}

function clearCpaEndpointRows() {
  cpaEndpointsList.innerHTML = "";
  if (Array.isArray(cpaEndpointsList.children)) {
    cpaEndpointsList.children = [];
  }
}

function addCpaEndpointRow(initial = {}) {
  const row = document.createElement("div");
  row.classList.add("cpa-row");

  const baseInput = document.createElement("input");
  baseInput.type = "text";
  baseInput.value = String(initial.baseUrl || "").trim();
  baseInput.placeholder = "https://example.com";

  const tokenInput = document.createElement("input");
  tokenInput.type = "password";
  tokenInput.value = String(initial.token || "").trim();
  tokenInput.placeholder = "管理密钥";

  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.textContent = "删除";
  removeButton.classList.add("btn", "btn-muted");
  removeButton.addEventListener("click", () => {
    if (typeof row.remove === "function") {
      row.remove();
    }
    if (Array.isArray(cpaEndpointsList.children)) {
      cpaEndpointsList.children = cpaEndpointsList.children.filter(
        (child) => child !== row,
      );
    }
    refreshRotationControlState();
  });

  row.__refs = {
    baseInput,
    tokenInput,
  };
  row.appendChild(baseInput);
  row.appendChild(tokenInput);
  row.appendChild(removeButton);
  cpaEndpointsList.appendChild(row);
  return row;
}

function renderConfig(config = {}) {
  const normalizedConfig = normalizePluginConfig(config);
  clearCpaEndpointRows();
  normalizedConfig.cpa.endpoints.forEach((endpoint) => {
    addCpaEndpointRow({
      baseUrl: endpoint.baseUrl,
      token: decodeBase64Text(endpoint.tokenBase64),
    });
  });

  inputCfWorkerDomain.value =
    normalizedConfig.email.cfTempmail.workerDomain || "";
  textareaCfEmailDomains.value =
    normalizedConfig.email.cfTempmail.emailDomains.join("\n");
  inputCfAdminPassword.value = decodeBase64Text(
    normalizedConfig.email.cfTempmail.adminPasswordBase64,
  );
  inputDefaultSelectedCpaBaseUrl.value =
    normalizedConfig.defaults.selectedCpaBaseUrl || "";
  inputDefaultSelectedCpaToken.value = decodeBase64Text(
    normalizedConfig.defaults.selectedCpaTokenBase64,
  );
  inputDefaultAutoRotateCpa.checked = Boolean(
    normalizedConfig.defaults.autoRotateCpa,
  );
  inputDefaultRunCountPerCpa.value = String(
    normalizeRunCountPerCpa(normalizedConfig.defaults.runCountPerCpa),
  );
  selectDefaultMailProvider.value =
    normalizedConfig.defaults.mailProvider || "163";
  inputDefaultSelectedCfDomain.value =
    normalizedConfig.defaults.selectedCfTempMailDomain || "";
  selectDefaultCfDomainRotationMode.value =
    normalizedConfig.defaults.cfDomainRotationMode || "none";
  inputDefaultEnableCfTempMailSubdomain.checked = Boolean(
    normalizedConfig.defaults.enableCfTempMailSubdomain,
  );
  inputDefaultVerificationDelay.value = String(
    normalizedConfig.defaults.verificationCodeDelaySeconds || 15,
  );
  inputDefaultEnableResend.checked = Boolean(
    normalizedConfig.defaults.enableVerificationResendBeforePolling,
  );
  inputDefaultAutoSkip.checked = Boolean(
    normalizedConfig.defaults.autoRunSkipFailures,
  );
  inputDefaultInbucketHost.value = normalizedConfig.defaults.inbucketHost || "";
  inputDefaultInbucketMailbox.value =
    normalizedConfig.defaults.inbucketMailbox || "";
  inputDefaultCustomPassword.value =
    normalizedConfig.defaults.customPassword || "";
  refreshRotationControlState();
}

function collectConfigFromForm() {
  const endpoints = Array.from(cpaEndpointsList.children || [])
    .map((row) => {
      const baseUrl = String(row.__refs?.baseInput?.value || "").trim();
      const token = String(row.__refs?.tokenInput?.value || "").trim();
      if (!baseUrl && !token) {
        return null;
      }
      if (!baseUrl || !token) {
        throw new Error("CPA 地址和管理密钥必须同时填写。");
      }
      return {
        baseUrl,
        tokenBase64: encodeBase64Text(token),
      };
    })
    .filter(Boolean);

  return normalizePluginConfig({
    schemaVersion: 1,
    cpa: {
      endpoints,
    },
    email: {
      cfTempmail: {
        workerDomain: inputCfWorkerDomain.value,
        emailDomains: textareaCfEmailDomains.value
          .split(/\r?\n/)
          .map((domain) => domain.trim())
          .filter(Boolean),
        adminPasswordBase64: encodeBase64Text(inputCfAdminPassword.value),
      },
    },
    defaults: {
      selectedCpaBaseUrl: inputDefaultSelectedCpaBaseUrl.value,
      selectedCpaTokenBase64: encodeBase64Text(
        inputDefaultSelectedCpaToken.value,
      ),
      autoRotateCpa: inputDefaultAutoRotateCpa.checked,
      runCountPerCpa: normalizeRunCountPerCpa(
        inputDefaultRunCountPerCpa.value,
      ),
      cfDomainRotationMode: normalizeCfDomainRotationMode(
        selectDefaultCfDomainRotationMode.value,
      ),
      enableCfTempMailSubdomain:
        inputDefaultEnableCfTempMailSubdomain.checked,
      mailProvider: selectDefaultMailProvider.value,
      selectedCfTempMailDomain: inputDefaultSelectedCfDomain.value,
      verificationCodeDelaySeconds: Number(
        inputDefaultVerificationDelay.value,
      ),
      enableVerificationResendBeforePolling:
        inputDefaultEnableResend.checked,
      autoRunSkipFailures: inputDefaultAutoSkip.checked,
      inbucketHost: inputDefaultInbucketHost.value,
      inbucketMailbox: inputDefaultInbucketMailbox.value,
      customPassword: inputDefaultCustomPassword.value,
    },
  });
}

async function loadCurrentConfig() {
  const response = await chrome.runtime.sendMessage({
    type: "GET_PLUGIN_CONFIG",
    source: "options",
    payload: {},
  });
  if (response?.error) {
    throw new Error(response.error);
  }
  renderConfig(response?.config || DEFAULT_PLUGIN_CONFIG);
  setStatus("配置已从 chrome.storage.local 载入。", "success");
}

async function handleImportedConfigText(rawText) {
  const response = await chrome.runtime.sendMessage({
    type: "IMPORT_PLUGIN_CONFIG",
    source: "options",
    payload: { rawText },
  });
  if (response?.error) {
    throw new Error(response.error);
  }
  renderConfig(response?.config || DEFAULT_PLUGIN_CONFIG);
  setStatus("配置导入成功。", "success");
  return response?.config || DEFAULT_PLUGIN_CONFIG;
}

async function saveConfig() {
  const config = collectConfigFromForm();
  const response = await chrome.runtime.sendMessage({
    type: "SAVE_PLUGIN_CONFIG",
    source: "options",
    payload: { config },
  });
  if (response?.error) {
    throw new Error(response.error);
  }
  renderConfig(response?.config || config);
  setStatus("配置已保存。", "success");
  return response?.config || config;
}

async function exportConfig() {
  const response = await chrome.runtime.sendMessage({
    type: "GET_PLUGIN_CONFIG",
    source: "options",
    payload: {},
  });
  if (response?.error) {
    throw new Error(response.error);
  }

  const blob = new Blob([JSON.stringify(response?.config || {}, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "multi-page-plugin-config.json";
  document.body.appendChild(anchor);
  if (typeof anchor.click === "function") {
    anchor.click();
  }
  if (typeof anchor.remove === "function") {
    anchor.remove();
  }
  URL.revokeObjectURL(url);
  setStatus("配置已导出。", "success");
}

async function resetConfig() {
  const response = await chrome.runtime.sendMessage({
    type: "RESET_PLUGIN_CONFIG",
    source: "options",
    payload: {},
  });
  if (response?.error) {
    throw new Error(response.error);
  }
  renderConfig(response?.config || DEFAULT_PLUGIN_CONFIG);
  setStatus("已恢复默认配置。", "success");
}

async function handleImportFileChange() {
  const file = importFile.files?.[0];
  if (!file) {
    return;
  }
  const rawText = await file.text();
  await handleImportedConfigText(rawText);
}

function initEvents() {
  tabButtons.forEach((button) => {
    button.addEventListener("click", () => {
      setActiveTab(button.dataset.tabTarget || DEFAULT_OPTIONS_TAB);
    });
  });
  btnAddCpaEndpoint.addEventListener("click", () => {
    addCpaEndpointRow();
    refreshRotationControlState();
  });
  selectDefaultMailProvider.addEventListener("change", () => {
    refreshRotationControlState();
  });
  btnImport.addEventListener("click", () => importFile.click());
  importFile.addEventListener("change", () => {
    handleImportFileChange().catch((err) => {
      setStatus(`导入失败：${err.message}`, "error");
    });
  });
  btnSave.addEventListener("click", () => {
    saveConfig().catch((err) => {
      setStatus(`保存失败：${err.message}`, "error");
    });
  });
  btnExport.addEventListener("click", () => {
    exportConfig().catch((err) => {
      setStatus(`导出失败：${err.message}`, "error");
    });
  });
  btnResetConfig.addEventListener("click", () => {
    resetConfig().catch((err) => {
      setStatus(`恢复默认失败：${err.message}`, "error");
    });
  });
}

function initOptionsPage() {
  setActiveTab(DEFAULT_OPTIONS_TAB);
  initEvents();
  loadCurrentConfig().catch((err) => {
    setStatus(`读取配置失败：${err.message}`, "error");
  });
}

globalThis.addCpaEndpointRow = addCpaEndpointRow;
globalThis.handleImportedConfigText = handleImportedConfigText;
globalThis.saveConfig = saveConfig;
globalThis.exportConfig = exportConfig;
globalThis.resetConfig = resetConfig;
globalThis.collectConfigFromForm = collectConfigFromForm;
globalThis.setActiveTab = setActiveTab;

window.addEventListener("DOMContentLoaded", initOptionsPage);
