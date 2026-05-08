// background.js — Service Worker: orchestration, state, tab management, message routing

importScripts("data/names.js");

const LOG_PREFIX = "[MultiPage:bg]";
const DUCK_AUTOFILL_URL = "https://duckduckgo.com/email/settings/autofill";
const STOP_ERROR_MESSAGE = "流程已被用户停止。";
const MANUAL_CONTINUE_ERROR_PREFIX = "验证码步骤已由用户手动继续";
const HUMAN_STEP_DELAY_MIN = 700;
const HUMAN_STEP_DELAY_MAX = 2200;
const DEFAULT_STEP_COMPLETION_TIMEOUT_MS = 120 * 1000;
const DEFAULT_VERIFICATION_CODE_DELAY_MS = 15 * 1000;
const VERIFICATION_MAX_ROUNDS = 3;
const VERIFICATION_MAX_SUBMIT_ATTEMPTS = 3;
const VERIFICATION_STEP_TIMEOUT_BUFFER_MS = 90 * 1000;
const LOCAL_CONFIG_SCHEMA_VERSION = 1;
const CF_TEMPMAIL_SUBDOMAIN_WORDS = [
  "ace",
  "beam",
  "brook",
  "cloud",
  "fox",
  "glow",
  "lunar",
  "river",
  "stone",
  "trail",
];

initializeSessionStorageAccess();

const pendingAlarmSleeps = new Map();
let sleepAlarmSequence = 0;
const verificationManualContinueSteps = new Set();
const verificationManualContinueWaiters = new Map();

if (chrome.alarms?.onAlarm?.addListener) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    const pending = pendingAlarmSleeps.get(alarm.name);
    if (!pending) return;
    pendingAlarmSleeps.delete(alarm.name);
    pending.resolve();
  });
}

// ============================================================
// State Management (chrome.storage.session)
// ============================================================

const DEFAULT_STATE = {
  currentStep: 0,
  stepStatuses: {
    1: "pending",
    2: "pending",
    3: "pending",
    4: "pending",
    5: "pending",
    6: "pending",
    7: "pending",
    8: "pending",
    9: "pending",
  },
  oauthUrl: null,
  email: null,
  password: null,
  accounts: [], // { email, password, createdAt }
  lastEmailTimestamp: null,
  lastSignupCode: null,
  lastLoginCode: null,
  localhostUrl: null,
  flowStartTime: null,
  tabRegistry: {},
  logs: [],
  selectedCpaBaseUrl: "",
  vpsUrl: "",
  vpsPassword: "",
  customPassword: "",
  autoRunSkipFailures: false,
  autoRotateCpa: false,
  runCountPerCpa: 1,
  cfDomainRotationMode: "none",
  enableCfTempMailSubdomain: false,
  mailProvider: "163", // 'qq' or '163'
  selectedCfTempMailDomain: "",
  cfTempMailAddress: "",
  cfTempMailAddressId: null,
  cfTempMailJwt: "",
  inbucketHost: "",
  inbucketMailbox: "",
  verificationCodeDelaySeconds: DEFAULT_VERIFICATION_CODE_DELAY_MS / 1000,
  enableVerificationResendBeforePolling: false,
};

const DEFAULT_LOCAL_CONFIG = {
  schemaVersion: LOCAL_CONFIG_SCHEMA_VERSION,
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
    mailProvider: DEFAULT_STATE.mailProvider,
    selectedCfTempMailDomain: "",
    verificationCodeDelaySeconds:
      DEFAULT_VERIFICATION_CODE_DELAY_MS / 1000,
    enableVerificationResendBeforePolling: false,
    autoRunSkipFailures: false,
    inbucketHost: "",
    inbucketMailbox: "",
    customPassword: "",
  },
};

async function getState() {
  const [state, localConfig] = await Promise.all([
    chrome.storage.session.get(null),
    getLocalConfig(),
  ]);
  return {
    ...DEFAULT_STATE,
    ...buildSessionConfigFromLocalDefaults(localConfig),
    ...state,
  };
}

async function initializeSessionStorageAccess() {
  try {
    if (chrome.storage?.session?.setAccessLevel) {
      await chrome.storage.session.setAccessLevel({
        accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS",
      });
      console.log(LOG_PREFIX, "Enabled storage.session for content scripts");
    }
  } catch (err) {
    console.warn(
      LOG_PREFIX,
      "Failed to enable storage.session for content scripts:",
      err?.message || err,
    );
  }
}

async function setState(updates) {
  console.log(
    LOG_PREFIX,
    "storage.set:",
    JSON.stringify(updates).slice(0, 200),
  );
  await chrome.storage.session.set(updates);
}

function broadcastDataUpdate(payload) {
  chrome.runtime
    .sendMessage({
      type: "DATA_UPDATED",
      payload,
    })
    .catch(() => {});
}

async function setEmailState(email) {
  await setState({ email });
  broadcastDataUpdate({ email });
}

async function setPasswordState(password) {
  await setState({ password });
  broadcastDataUpdate({ password });
}

function encodeBase64Secret(value = "") {
  const normalizedValue = String(value ?? "");
  if (typeof btoa === "function") {
    return btoa(normalizedValue);
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(normalizedValue, "utf8").toString("base64");
  }
  throw new Error("当前环境不支持 base64 编码。");
}

function cloneJsonCompatible(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * normalizeRunCountPerCpa 统一归一化每个 CPA 运行次数
 *
 * 参数:
 *   - value unknown: 原始运行次数输入
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-09
 *   - 更新时间: 2026-04-09
 *   - 更新内容: 为配置页、侧边栏和自动运行共用运行次数归一化逻辑。
 */
function normalizeRunCountPerCpa(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
}

/**
 * normalizeCfDomainRotationMode 统一归一化 CF 域名轮换策略
 *
 * 参数:
 *   - value unknown: 原始轮换策略值
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-09
 *   - 更新时间: 2026-04-09
 *   - 更新内容: 限制轮换策略只允许 none/per_success/per_cpa_switch 三种值。
 */
function normalizeCfDomainRotationMode(value = "") {
  const normalizedValue = String(value || "").trim();
  return ["none", "per_success", "per_cpa_switch"].includes(normalizedValue)
    ? normalizedValue
    : "none";
}

function normalizePluginConfig(rawConfig = {}) {
  const base = cloneJsonCompatible(DEFAULT_LOCAL_CONFIG);
  const source =
    rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig)
      ? rawConfig
      : {};

  const rawEndpoints = Array.isArray(source?.cpa?.endpoints)
    ? source.cpa.endpoints
    : [];
  const rawCfConfig = source?.email?.cfTempmail || {};
  const rawDefaults = source?.defaults || {};

  return {
    schemaVersion:
      Number(source.schemaVersion) > 0
        ? Number(source.schemaVersion)
        : base.schemaVersion,
    cpa: {
      endpoints: rawEndpoints
        .map((endpoint) => ({
          baseUrl: String(
            endpoint?.baseUrl ?? endpoint?.base_url ?? "",
          ).trim(),
          tokenBase64: String(
            endpoint?.tokenBase64 ?? endpoint?.token ?? "",
          ).trim(),
        }))
        .filter((endpoint) => endpoint.baseUrl),
    },
    email: {
      cfTempmail: {
        workerDomain: String(rawCfConfig?.workerDomain || "").trim(),
        emailDomains: Array.isArray(rawCfConfig?.emailDomains)
          ? rawCfConfig.emailDomains
              .map((domain) => String(domain || "").trim())
              .filter(Boolean)
          : [],
        adminPasswordBase64: String(
          rawCfConfig?.adminPasswordBase64 || "",
        ).trim(),
      },
    },
    defaults: {
      ...base.defaults,
      selectedCpaBaseUrl: String(
        rawDefaults?.selectedCpaBaseUrl || "",
      ).trim(),
      selectedCpaTokenBase64: String(
        rawDefaults?.selectedCpaTokenBase64 || "",
      ).trim(),
      autoRotateCpa: Boolean(rawDefaults?.autoRotateCpa),
      runCountPerCpa: normalizeRunCountPerCpa(rawDefaults?.runCountPerCpa),
      cfDomainRotationMode: normalizeCfDomainRotationMode(
        rawDefaults?.cfDomainRotationMode,
      ),
      enableCfTempMailSubdomain: Boolean(
        rawDefaults?.enableCfTempMailSubdomain,
      ),
      mailProvider: String(
        rawDefaults?.mailProvider || base.defaults.mailProvider,
      ).trim(),
      selectedCfTempMailDomain: String(
        rawDefaults?.selectedCfTempMailDomain || "",
      ).trim(),
      verificationCodeDelaySeconds:
        Number(rawDefaults?.verificationCodeDelaySeconds) > 0
          ? Number(rawDefaults.verificationCodeDelaySeconds)
          : base.defaults.verificationCodeDelaySeconds,
      enableVerificationResendBeforePolling: Boolean(
        rawDefaults?.enableVerificationResendBeforePolling,
      ),
      autoRunSkipFailures: Boolean(rawDefaults?.autoRunSkipFailures),
      inbucketHost: String(rawDefaults?.inbucketHost || "").trim(),
      inbucketMailbox: String(rawDefaults?.inbucketMailbox || "").trim(),
      customPassword: String(rawDefaults?.customPassword || ""),
    },
  };
}

function mergePluginConfig(currentConfig = {}, partialConfig = {}) {
  const current = normalizePluginConfig(currentConfig);
  const partial =
    partialConfig && typeof partialConfig === "object" && !Array.isArray(partialConfig)
      ? partialConfig
      : {};

  return normalizePluginConfig({
    ...current,
    ...partial,
    cpa: {
      ...current.cpa,
      ...(partial.cpa || {}),
    },
    email: {
      ...current.email,
      ...(partial.email || {}),
      cfTempmail: {
        ...current.email.cfTempmail,
        ...((partial.email && partial.email.cfTempmail) || {}),
      },
    },
    defaults: {
      ...current.defaults,
      ...(partial.defaults || {}),
    },
  });
}

async function getLocalConfig() {
  const stored = await chrome.storage.local.get(null);
  return normalizePluginConfig(stored);
}

async function setLocalConfig(partialConfig = {}) {
  const current = await getLocalConfig();
  const merged = mergePluginConfig(current, partialConfig);
  await chrome.storage.local.set(merged);
  return merged;
}

async function replaceLocalConfig(nextConfig = {}) {
  const normalized = normalizePluginConfig(nextConfig);
  await chrome.storage.local.clear();
  await chrome.storage.local.set(normalized);
  return normalized;
}

function buildSessionConfigFromLocalDefaults(localConfig = {}) {
  const defaults = normalizePluginConfig(localConfig).defaults;
  let decodedSelectedCpaToken = "";

  if (defaults.selectedCpaTokenBase64) {
    try {
      decodedSelectedCpaToken = decodeCpaManagementToken(
        defaults.selectedCpaTokenBase64,
      );
    } catch {
      decodedSelectedCpaToken = "";
    }
  }

  return {
    selectedCpaBaseUrl: defaults.selectedCpaBaseUrl || "",
    vpsUrl: defaults.selectedCpaBaseUrl || "",
    vpsPassword: decodedSelectedCpaToken,
    customPassword: defaults.customPassword || "",
    autoRunSkipFailures: Boolean(defaults.autoRunSkipFailures),
    autoRotateCpa: Boolean(defaults.autoRotateCpa),
    runCountPerCpa: normalizeRunCountPerCpa(defaults.runCountPerCpa),
    cfDomainRotationMode: normalizeCfDomainRotationMode(
      defaults.cfDomainRotationMode,
    ),
    enableCfTempMailSubdomain: Boolean(
      defaults.enableCfTempMailSubdomain,
    ),
    mailProvider: defaults.mailProvider || DEFAULT_STATE.mailProvider,
    selectedCfTempMailDomain: defaults.selectedCfTempMailDomain || "",
    inbucketHost: defaults.inbucketHost || "",
    inbucketMailbox: defaults.inbucketMailbox || "",
    verificationCodeDelaySeconds:
      Number(defaults.verificationCodeDelaySeconds) > 0
        ? Number(defaults.verificationCodeDelaySeconds)
        : DEFAULT_VERIFICATION_CODE_DELAY_MS / 1000,
    enableVerificationResendBeforePolling: Boolean(
      defaults.enableVerificationResendBeforePolling,
    ),
  };
}

async function syncSessionConfigWithLocalDefaults(localConfig = {}) {
  const updates = buildSessionConfigFromLocalDefaults(localConfig);
  await setState(updates);
  return updates;
}

function importLegacyExternalConfig(rawConfigText = "") {
  const parsedConfig = parseExternalConfigJson(rawConfigText);
  const cpaEndpoints = Array.isArray(parsedConfig?.clean?.endpoints)
    ? parsedConfig.clean.endpoints
        .map((endpoint) => ({
          baseUrl: String(endpoint?.base_url || "").trim(),
          tokenBase64: String(endpoint?.token || "").trim(),
        }))
        .filter((endpoint) => endpoint.baseUrl)
    : [];
  const emailDomains = Array.isArray(parsedConfig?.email?.email_domains)
    ? parsedConfig.email.email_domains
        .map((domain) => String(domain || "").trim())
        .filter(Boolean)
    : [];

  return normalizePluginConfig({
    schemaVersion: LOCAL_CONFIG_SCHEMA_VERSION,
    cpa: {
      endpoints: cpaEndpoints,
    },
    email: {
      cfTempmail: {
        workerDomain: String(parsedConfig?.email?.worker_domain || "").trim(),
        emailDomains,
        adminPasswordBase64: String(
          parsedConfig?.email?.admin_password || "",
        ).trim(),
      },
    },
  });
}

/**
 * parseExternalConfigJson 解析导入的 auto_pool_maintainer 配置
 *
 * 参数:
 *   - rawConfigText string|object: config.json 原始文本或已解析对象
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 为 CPA 与 cf-tempmail 共用导入配置解析入口。
 */
function parseExternalConfigJson(rawConfigText = "") {
  if (rawConfigText && typeof rawConfigText === "object") {
    return rawConfigText;
  }

  try {
    return JSON.parse(String(rawConfigText || ""));
  } catch {
    throw new Error("导入的配置文件不是合法的 JSON。");
  }
}

/**
 * decodeBase64Secret 解码外部配置中的 base64 密钥
 *
 * 参数:
 *   - token string: base64 字符串
 *   - fieldLabel string: 字段描述
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 统一处理 CPA 与 cf-tempmail 的密钥解码。
 */
function decodeBase64Secret(token = "", fieldLabel = "配置字段") {
  const normalizedToken = String(token || "").trim();
  if (!normalizedToken) {
    throw new Error(`${fieldLabel}不能为空。`);
  }

  try {
    return atob(normalizedToken);
  } catch {
    throw new Error(`${fieldLabel}不是合法的 base64 内容。`);
  }
}

/**
 * decodeCpaManagementToken 解码 CPA 配置里的 base64 管理密钥
 *
 * 参数:
 *   - token string: clean.endpoints 项中的 base64 token
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 支持从外部 config.json 自动恢复 CPA 管理密钥。
 */
function decodeCpaManagementToken(token = "") {
  return decodeBase64Secret(token, "CPA 配置中的 token");
}

/**
 * parseCpaEndpointsFromConfig 解析外部 config.json 中的 clean.endpoints
 *
 * 参数:
 *   - rawConfigText string: config.json 原始文本
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 统一校验 CPA 地址列表，避免侧边栏吃到脏配置。
 */
function parseCpaEndpointsFromConfig(rawConfigText = "") {
  const parsedConfig = parseExternalConfigJson(rawConfigText);

  const endpoints = parsedConfig?.clean?.endpoints;
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    throw new Error("CPA 配置中未找到 clean.endpoints 数组。");
  }

  return endpoints.map((endpoint, index) => {
    const baseUrl = String(endpoint?.base_url || "").trim();
    const token = String(endpoint?.token || "").trim();

    if (!baseUrl || !token) {
      throw new Error(
        `CPA 配置 clean.endpoints 第 ${index + 1} 项缺少 base_url 或 token。`,
      );
    }

    return { baseUrl, token };
  });
}

/**
 * loadCpaEndpointsFromConfig 从插件本地存储读取 CPA 地址配置
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 支持侧边栏直接读取 auto_pool_maintainer 的 clean.endpoints。
 */
async function loadCpaEndpointsFromConfig() {
  const config = await getLocalConfig();
  return config.cpa.endpoints.map((endpoint, index) => {
    const baseUrl = String(endpoint?.baseUrl || "").trim();
    const token = String(endpoint?.tokenBase64 || "").trim();

    if (!baseUrl || !token) {
      throw new Error(
        `插件配置 cpa.endpoints 第 ${index + 1} 项缺少 baseUrl 或 tokenBase64。`,
      );
    }

    return { baseUrl, token };
  });
}

/**
 * parseCfTempMailConfigFromConfig 解析外部配置中的 cf-tempmail 参数
 *
 * 参数:
 *   - rawConfigText string|object: config.json 原始文本或已解析对象
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 提取 worker 域名、后缀列表和管理员密码。
 */
function parseCfTempMailConfigFromConfig(rawConfigText = "") {
  const parsedConfig = parseExternalConfigJson(rawConfigText);
  const workerDomain = String(parsedConfig?.email?.worker_domain || "").trim();
  const emailDomains = Array.isArray(parsedConfig?.email?.email_domains)
    ? parsedConfig.email.email_domains
        .map((domain) => String(domain || "").trim())
        .filter(Boolean)
    : [];
  const adminPassword = decodeBase64Secret(
    parsedConfig?.email?.admin_password || "",
    "cf-tempmail 管理密码",
  );

  if (!workerDomain) {
    throw new Error("外部配置中缺少 email.worker_domain。");
  }
  if (emailDomains.length === 0) {
    throw new Error("外部配置中缺少 email.email_domains。");
  }

  const apiOrigin = normalizeExternalServiceOrigin(workerDomain);
  if (!apiOrigin) {
    throw new Error("email.worker_domain 不是合法的 cf-tempmail 地址。");
  }

  return {
    workerDomain,
    apiOrigin,
    emailDomains,
    adminPassword,
  };
}

/**
 * loadCfTempMailConfigFromConfig 从插件本地存储读取 cf-tempmail 参数
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 供侧边栏展示和 background API 请求共用。
 */
async function loadCfTempMailConfigFromConfig() {
  const config = await getLocalConfig();
  const workerDomain = String(
    config?.email?.cfTempmail?.workerDomain || "",
  ).trim();
  const emailDomains = Array.isArray(config?.email?.cfTempmail?.emailDomains)
    ? config.email.cfTempmail.emailDomains
        .map((domain) => String(domain || "").trim())
        .filter(Boolean)
    : [];
  const adminPassword = decodeBase64Secret(
    config?.email?.cfTempmail?.adminPasswordBase64 || "",
    "cf-tempmail 管理密码",
  );

  if (!workerDomain) {
    throw new Error("插件配置中缺少 cf-tempmail.workerDomain。");
  }
  if (emailDomains.length === 0) {
    throw new Error("插件配置中缺少 cf-tempmail.emailDomains。");
  }

  const apiOrigin = normalizeExternalServiceOrigin(workerDomain);
  if (!apiOrigin) {
    throw new Error("cf-tempmail.workerDomain 不是合法的地址。");
  }

  return {
    workerDomain,
    apiOrigin,
    emailDomains,
    adminPassword,
  };
}

/**
 * findSelectedCpaBaseUrl 根据当前状态回推应该选中的 CPA 地址
 *
 * 参数:
 *   - state object: 当前扩展状态
 *   - endpoints Array<{baseUrl:string, token:string}>: 外部配置解析结果
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 兼容旧状态里只保存了 management OAuth URL 的情况。
 */
function findSelectedCpaBaseUrl(state = {}, endpoints = [], fallbackBaseUrl = "") {
  const candidates = [
    String(state?.selectedCpaBaseUrl || "").trim(),
    String(state?.vpsUrl || "").trim(),
    String(fallbackBaseUrl || "").trim(),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const matchedEndpoint = endpoints.find((endpoint) => {
      return (
        endpoint.baseUrl === candidate ||
        resolveVpsOAuthManagementUrl(endpoint.baseUrl) ===
          resolveVpsOAuthManagementUrl(candidate)
      );
    });

    if (matchedEndpoint) {
      return matchedEndpoint.baseUrl;
    }
  }

  return "";
}

/**
 * buildCpaEndpointSelection 根据所选 base_url 生成旧链路所需状态
 *
 * 参数:
 *   - baseUrl string: 侧边栏选中的 CPA 地址
 *   - endpoints Array<{baseUrl:string, token:string}>: 可用 CPA 配置列表
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 将下拉选择映射回 vpsUrl/vpsPassword，复用现有步骤执行逻辑。
 */
function buildCpaEndpointSelection(baseUrl = "", endpoints = []) {
  const normalizedBaseUrl = String(baseUrl || "").trim();
  const matchedEndpoint = endpoints.find(
    (endpoint) => endpoint.baseUrl === normalizedBaseUrl,
  );

  if (!matchedEndpoint) {
    throw new Error("所选 CPA 地址不在插件配置的 cpa.endpoints 列表中。");
  }

  return {
    selectedCpaBaseUrl: matchedEndpoint.baseUrl,
    selectedCpaTokenBase64: matchedEndpoint.token,
    vpsUrl: matchedEndpoint.baseUrl,
    vpsPassword: decodeCpaManagementToken(matchedEndpoint.token),
  };
}

/**
 * normalizeExternalServiceOrigin 统一规范外部服务地址
 *
 * 参数:
 *   - rawValue string: 域名或完整 URL
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 供 inbucket 和 cf-tempmail 共用地址归一化逻辑。
 */
function normalizeExternalServiceOrigin(rawValue) {
  const value = String(rawValue || "").trim();
  if (!value) return "";

  const candidate = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(value)
    ? value
    : `https://${value}`;

  try {
    const parsed = new URL(candidate);
    return parsed.origin;
  } catch {
    return "";
  }
}

async function resetState() {
  console.log(LOG_PREFIX, "Resetting all state");
  // Preserve settings and persistent data across resets
  const prev = await chrome.storage.session.get([
    "seenCodes",
    "seenInbucketMailIds",
    "accounts",
    "tabRegistry",
    "selectedCpaBaseUrl",
    "vpsUrl",
    "vpsPassword",
    "customPassword",
    "autoRunSkipFailures",
    "mailProvider",
    "selectedCfTempMailDomain",
    "inbucketHost",
    "inbucketMailbox",
    "verificationCodeDelaySeconds",
    "enableVerificationResendBeforePolling",
  ]);
  const localConfig = await getLocalConfig();
  const defaultSessionConfig = buildSessionConfigFromLocalDefaults(localConfig);
  await chrome.storage.session.clear();
  await chrome.storage.session.set({
    ...DEFAULT_STATE,
    ...defaultSessionConfig,
    seenCodes: prev.seenCodes || [],
    seenInbucketMailIds: prev.seenInbucketMailIds || [],
    accounts: prev.accounts || [],
    tabRegistry: prev.tabRegistry || {},
  });
}

/**
 * Generate a random password: 14 chars, mix of uppercase, lowercase, digits, symbols.
 */
function generatePassword() {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghjkmnpqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%&*?";
  const all = upper + lower + digits + symbols;

  // Ensure at least one of each type
  let pw = "";
  pw += upper[Math.floor(Math.random() * upper.length)];
  pw += lower[Math.floor(Math.random() * lower.length)];
  pw += digits[Math.floor(Math.random() * digits.length)];
  pw += symbols[Math.floor(Math.random() * symbols.length)];

  // Fill remaining 10 chars
  for (let i = 0; i < 10; i++) {
    pw += all[Math.floor(Math.random() * all.length)];
  }

  // Shuffle
  return pw
    .split("")
    .sort(() => Math.random() - 0.5)
    .join("");
}

// ============================================================
// Tab Registry
// ============================================================

async function getTabRegistry() {
  const state = await getState();
  return state.tabRegistry || {};
}

async function registerTab(source, tabId) {
  const registry = await getTabRegistry();
  registry[source] = { tabId, ready: true };
  await setState({ tabRegistry: registry });
  console.log(LOG_PREFIX, `Tab registered: ${source} -> ${tabId}`);
}

async function isTabAlive(source) {
  const registry = await getTabRegistry();
  const entry = registry[source];
  if (!entry) return false;
  try {
    await chrome.tabs.get(entry.tabId);
    return true;
  } catch {
    // Tab no longer exists — clean up registry
    registry[source] = null;
    await setState({ tabRegistry: registry });
    return false;
  }
}

async function getTabId(source) {
  const registry = await getTabRegistry();
  return registry[source]?.tabId || null;
}

function buildRetryTabRegistry(registry = {}) {
  const nextRegistry = {};

  for (const [source, entry] of Object.entries(registry || {})) {
    if (!entry?.tabId) continue;
    if (source === "signup-page") continue;
    nextRegistry[source] = entry;
  }

  return nextRegistry;
}

async function closeTrackedTab(source) {
  const registry = await getTabRegistry();
  const entry = registry[source];
  if (!entry?.tabId) {
    return;
  }

  try {
    await chrome.tabs.remove(entry.tabId);
  } catch {}

  delete registry[source];
  await setState({ tabRegistry: registry });
}

async function openFreshTrackedTab(source, url, options = {}) {
  await closeTrackedTab(source);
  return reuseOrCreateTab(source, url, options);
}

/**
 * resolveVpsOAuthManagementUrl 统一规范 CPA OAuth 管理页地址
 *
 * 参数:
 *   - rawUrl string: 侧边栏当前选中的 CPA 地址
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 避免步骤 1/9 打开到 management 根路由后再依赖页面内二次跳转。
 */
function resolveVpsOAuthManagementUrl(rawUrl = "") {
  if (!rawUrl) return "";

  try {
    const parsed = new URL(rawUrl);
    const normalizedPath = (parsed.pathname || "/").replace(/\/+$/g, "") || "/";

    if (normalizedPath === "/" || /\/management\.html$/i.test(normalizedPath)) {
      parsed.pathname = "/management.html";
      parsed.search = "";
      parsed.hash = "#/oauth";
      return parsed.toString();
    }
  } catch {}

  return rawUrl;
}

// ============================================================
// Command Queue (for content scripts not yet ready)
// ============================================================

const pendingCommands = new Map(); // source -> { message, resolve, reject, timer }

function queueCommand(source, message, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingCommands.delete(source);
      const err = `Content script on ${source} did not respond in ${timeout / 1000}s. Try refreshing the tab and retry.`;
      console.error(LOG_PREFIX, err);
      reject(new Error(err));
    }, timeout);
    pendingCommands.set(source, { message, resolve, reject, timer });
    console.log(LOG_PREFIX, `Command queued for ${source} (waiting for ready)`);
  });
}

function flushCommand(source, tabId) {
  const pending = pendingCommands.get(source);
  if (pending) {
    clearTimeout(pending.timer);
    pendingCommands.delete(source);
    chrome.tabs
      .sendMessage(tabId, pending.message)
      .then(pending.resolve)
      .catch(pending.reject);
    console.log(
      LOG_PREFIX,
      `Flushed queued command to ${source} (tab ${tabId})`,
    );
  }
}

function cancelPendingCommands(reason = STOP_ERROR_MESSAGE) {
  for (const [source, pending] of pendingCommands.entries()) {
    clearTimeout(pending.timer);
    pending.reject(new Error(reason));
    pendingCommands.delete(source);
    console.log(LOG_PREFIX, `Cancelled queued command for ${source}`);
  }
}

async function cancelPendingSleeps(reason = STOP_ERROR_MESSAGE) {
  for (const [alarmName, pending] of pendingAlarmSleeps.entries()) {
    pendingAlarmSleeps.delete(alarmName);
    pending.reject(new Error(reason));
    try {
      await chrome.alarms?.clear?.(alarmName);
    } catch {}
  }
}

// ============================================================
// Reuse or create tab
// ============================================================

async function reuseOrCreateTab(source, url, options = {}) {
  const alive = await isTabAlive(source);
  if (alive) {
    const tabId = await getTabId(source);
    const currentTab = await chrome.tabs.get(tabId);
    const sameUrl = currentTab.url === url;
    const shouldReloadOnReuse = sameUrl && options.reloadIfSameUrl;

    const registry = await getTabRegistry();
    if (sameUrl) {
      await chrome.tabs.update(tabId, { active: true });
      console.log(LOG_PREFIX, `Reused tab ${source} (${tabId}) on same URL`);

      if (shouldReloadOnReuse) {
        if (registry[source]) registry[source].ready = false;
        await setState({ tabRegistry: registry });
        await chrome.tabs.reload(tabId);

        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }, 30000);
          const listener = (tid, info) => {
            if (tid === tabId && info.status === "complete") {
              chrome.tabs.onUpdated.removeListener(listener);
              clearTimeout(timer);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);
        });
      }

      // For dynamically injected pages like the CPA panel, re-inject immediately.
      if (options.inject) {
        const shouldReinjectSameUrl = shouldReloadOnReuse || !registry[source]?.ready;
        if (shouldReinjectSameUrl) {
          if (registry[source]) registry[source].ready = false;
          await setState({ tabRegistry: registry });
          if (options.injectSource) {
            await chrome.scripting.executeScript({
              target: { tabId },
              func: (injectedSource) => {
                window.__MULTIPAGE_SOURCE = injectedSource;
              },
              args: [options.injectSource],
            });
          }
          await chrome.scripting.executeScript({
            target: { tabId },
            files: options.inject,
          });
          if (registry[source]) {
            registry[source] = { ...registry[source], tabId, ready: true };
            await setState({ tabRegistry: registry });
          }
          await new Promise((r) => setTimeout(r, 500));
        }
      }

      return tabId;
    }

    // Mark as not ready BEFORE navigating — so READY signal from new page is captured correctly
    if (registry[source]) registry[source].ready = false;
    await setState({ tabRegistry: registry });

    // Navigate existing tab to new URL
    await chrome.tabs.update(tabId, { url, active: true });
    console.log(
      LOG_PREFIX,
      `Reused tab ${source} (${tabId}), navigated to ${url.slice(0, 60)}`,
    );

    // Wait for page load complete (with 30s timeout)
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }, 30000);
      const listener = (tid, info) => {
        if (tid === tabId && info.status === "complete") {
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timer);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });

    // If dynamic injection needed (CPA panel), re-inject after navigation
    if (options.inject) {
      if (options.injectSource) {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: (injectedSource) => {
            window.__MULTIPAGE_SOURCE = injectedSource;
          },
          args: [options.injectSource],
        });
      }
      await chrome.scripting.executeScript({
        target: { tabId },
        files: options.inject,
      });
    }

    // Wait a bit for content script to inject and send READY
    await new Promise((r) => setTimeout(r, 500));

    return tabId;
  }

  // Create new tab
  const tab = await chrome.tabs.create({ url, active: true });
  console.log(LOG_PREFIX, `Created new tab ${source} (${tab.id})`);

  // If dynamic injection needed (CPA panel), inject scripts after load
  if (options.inject) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }, 30000);
      const listener = (tabId, info) => {
        if (tabId === tab.id && info.status === "complete") {
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timer);
          resolve();
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });
    if (options.injectSource) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (injectedSource) => {
          window.__MULTIPAGE_SOURCE = injectedSource;
        },
        args: [options.injectSource],
      });
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: options.inject,
    });
  }

  return tab.id;
}

// ============================================================
// Send command to content script (with readiness check)
// ============================================================

async function sendToContentScript(source, message) {
  const registry = await getTabRegistry();
  const entry = registry[source];

  if (!entry || !entry.ready) {
    console.log(LOG_PREFIX, `${source} not ready, queuing command`);
    return queueCommand(source, message);
  }

  // Verify tab is still alive
  const alive = await isTabAlive(source);
  if (!alive) {
    // Tab was closed — queue the command, it will be sent when tab is reopened
    console.log(LOG_PREFIX, `${source} tab was closed, queuing command`);
    return queueCommand(source, message);
  }

  console.log(
    LOG_PREFIX,
    `Sending to ${source} (tab ${entry.tabId}):`,
    message.type,
  );
  return chrome.tabs.sendMessage(entry.tabId, message);
}

// ============================================================
// Logging
// ============================================================

async function addLog(message, level = "info") {
  const state = await getState();
  const logs = state.logs || [];
  const entry = { message, level, timestamp: Date.now() };
  logs.push(entry);
  // Keep last 500 logs
  if (logs.length > 500) logs.splice(0, logs.length - 500);
  await setState({ logs });
  // Broadcast to side panel
  chrome.runtime
    .sendMessage({ type: "LOG_ENTRY", payload: entry })
    .catch(() => {});
}

function getSourceLabel(source) {
  const labels = {
    sidepanel: "侧边栏",
    "signup-page": "认证页",
    "vps-panel": "CPA 面板",
    "qq-mail": "QQ 邮箱",
    "mail-163": "163 邮箱",
    "inbucket-mail": "Inbucket 邮箱",
    "cf-tempmail-api": "cf-tempmail",
    "duck-mail": "Duck 邮箱",
  };
  return labels[source] || source || "未知来源";
}

// ============================================================
// Step Status Management
// ============================================================

async function setStepStatus(step, status) {
  const state = await getState();
  const statuses = { ...state.stepStatuses };
  statuses[step] = status;
  await setState({ stepStatuses: statuses, currentStep: step });
  // Broadcast to side panel
  chrome.runtime
    .sendMessage({
      type: "STEP_STATUS_CHANGED",
      payload: { step, status },
    })
    .catch(() => {});
}

function isStopError(error) {
  const message = typeof error === "string" ? error : error?.message;
  return message === STOP_ERROR_MESSAGE;
}

/**
 * isVerificationManualContinueStep 判断当前步骤是否支持手动继续
 *
 * 参数:
 *   - step number: 当前步骤编号
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 限制手动继续仅作用于步骤 4 和步骤 7。
 */
function isVerificationManualContinueStep(step) {
  return step === 4 || step === 7;
}

/**
 * getManualContinueNextStep 获取验证码步骤手动继续后的目标步骤
 *
 * 参数:
 *   - step number: 当前验证码步骤
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 为步骤 4/7 统一映射继续后的下一步。
 */
function getManualContinueNextStep(step) {
  if (step === 4) return 5;
  if (step === 7) return 8;
  throw new Error("手动继续只支持步骤 4 或步骤 7。");
}

/**
 * createManualContinueError 构造验证码步骤手动继续的中断错误
 *
 * 参数:
 *   - step number: 当前验证码步骤
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 为验证码轮询链路提供可识别的手动继续错误。
 */
function createManualContinueError(step) {
  return new Error(`步骤 ${step}：${MANUAL_CONTINUE_ERROR_PREFIX}。`);
}

function isManualContinueError(error) {
  const message = typeof error === "string" ? error : error?.message;
  return (
    typeof message === "string" &&
    message.includes(MANUAL_CONTINUE_ERROR_PREFIX)
  );
}

function hasVerificationManualContinue(step) {
  return verificationManualContinueSteps.has(step);
}

function markVerificationManualContinue(step) {
  verificationManualContinueSteps.add(step);
}

function clearVerificationManualContinue(step) {
  verificationManualContinueSteps.delete(step);
}

function waitForVerificationManualContinueAbort(step, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      verificationManualContinueWaiters.delete(step);
      resolve();
    }, timeoutMs);

    verificationManualContinueWaiters.set(step, () => {
      clearTimeout(timer);
      verificationManualContinueWaiters.delete(step);
      resolve();
    });
  });
}

function resolveVerificationManualContinueAbort(step) {
  const waiter = verificationManualContinueWaiters.get(step);
  if (waiter) waiter();
}

function normalizeVerificationStepError(step, error) {
  if (isManualContinueError(error)) {
    return createManualContinueError(step);
  }

  if (hasVerificationManualContinue(step) && isStopError(error)) {
    return createManualContinueError(step);
  }

  return error instanceof Error ? error : new Error(String(error));
}

function throwIfVerificationManuallyContinued(step) {
  if (hasVerificationManualContinue(step)) {
    throw createManualContinueError(step);
  }
}

function clearStopRequest() {
  stopRequested = false;
}

function throwIfStopped() {
  if (stopRequested) {
    throw new Error(STOP_ERROR_MESSAGE);
  }
}

async function sleepWithStop(ms) {
  if (ms <= 0) return;

  if (chrome.alarms?.create && ms >= 1000) {
    throwIfStopped();
    const alarmName = `multipage-sleep-${Date.now()}-${(sleepAlarmSequence += 1)}`;
    await new Promise((resolve, reject) => {
      pendingAlarmSleeps.set(alarmName, { resolve, reject });
      chrome.alarms.create(alarmName, { when: Date.now() + ms });
    });
    throwIfStopped();
    return;
  }

  const start = Date.now();
  while (Date.now() - start < ms) {
    throwIfStopped();
    await new Promise((r) =>
      setTimeout(r, Math.min(100, ms - (Date.now() - start))),
    );
  }
}

async function humanStepDelay(
  min = HUMAN_STEP_DELAY_MIN,
  max = HUMAN_STEP_DELAY_MAX,
) {
  const duration = Math.floor(Math.random() * (max - min + 1)) + min;
  await sleepWithStop(duration);
}

async function clickWithDebugger(tabId, rect) {
  if (!tabId) {
    throw new Error("未找到用于调试点击的认证页面标签页。");
  }
  if (
    !rect ||
    !Number.isFinite(rect.centerX) ||
    !Number.isFinite(rect.centerY)
  ) {
    throw new Error("步骤 8 的调试器兜底点击需要有效的按钮坐标。");
  }

  const target = { tabId };
  try {
    await chrome.debugger.attach(target, "1.3");
  } catch (err) {
    throw new Error(
      `步骤 8 的调试器兜底点击附加失败：${err.message}。` +
        "如果认证页标签已打开 DevTools，请先关闭后重试。",
    );
  }

  try {
    const x = Math.round(rect.centerX);
    const y = Math.round(rect.centerY);

    await chrome.debugger.sendCommand(target, "Page.bringToFront");
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
      buttons: 0,
      clickCount: 0,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}

async function broadcastStopToContentScripts() {
  const registry = await getTabRegistry();
  for (const entry of Object.values(registry)) {
    if (!entry?.tabId) continue;
    try {
      await chrome.tabs.sendMessage(entry.tabId, {
        type: "STOP_FLOW",
        source: "background",
        payload: {},
      });
    } catch {}
  }
}

let stopRequested = false;

// ============================================================
// Message Handler (central router)
// ============================================================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log(
    LOG_PREFIX,
    `Received: ${message.type} from ${message.source || "sidepanel"}`,
    message,
  );

  handleMessage(message, sender)
    .then((response) => {
      sendResponse(response);
    })
    .catch((err) => {
      console.error(LOG_PREFIX, "Handler error:", err);
      sendResponse({ error: err.message });
    });

  return true; // async response
});

async function handleMessage(message, sender) {
  switch (message.type) {
    case "CONTENT_SCRIPT_READY": {
      const tabId = sender.tab?.id;
      if (tabId && message.source) {
        await registerTab(message.source, tabId);
        flushCommand(message.source, tabId);
        await addLog(
          `内容脚本已就绪：${getSourceLabel(message.source)}（标签页 ${tabId}）`,
        );
      }
      return { ok: true };
    }

    case "LOG": {
      const { message: msg, level } = message.payload;
      await addLog(`[${getSourceLabel(message.source)}] ${msg}`, level);
      return { ok: true };
    }

    case "STEP_COMPLETE": {
      if (stopRequested) {
        await setStepStatus(message.step, "stopped");
        notifyStepError(message.step, STOP_ERROR_MESSAGE);
        return { ok: true };
      }
      await setStepStatus(message.step, "completed");
      await addLog(`步骤 ${message.step} 已完成`, "ok");
      await handleStepData(message.step, message.payload);
      notifyStepComplete(message.step, message.payload);
      return { ok: true };
    }

    case "STEP_ERROR": {
      if (isStopError(message.error)) {
        await setStepStatus(message.step, "stopped");
        await addLog(`步骤 ${message.step} 已被用户停止`, "warn");
        notifyStepError(message.step, message.error);
      } else {
        await setStepStatus(message.step, "failed");
        await addLog(`步骤 ${message.step} 失败：${message.error}`, "error");
        notifyStepError(message.step, message.error);
      }
      return { ok: true };
    }

    case "GET_STATE": {
      return await getState();
    }

    case "GET_PLUGIN_CONFIG": {
      return {
        ok: true,
        config: await getLocalConfig(),
      };
    }

    case "IMPORT_PLUGIN_CONFIG": {
      const rawText = String(message.payload?.rawText || "").trim();
      if (!rawText) {
        throw new Error("导入内容不能为空。");
      }

      const parsed = parseExternalConfigJson(rawText);
      const importedConfig =
        parsed?.cpa?.endpoints || parsed?.defaults || parsed?.email?.cfTempmail
          ? normalizePluginConfig(parsed)
          : importLegacyExternalConfig(parsed);
      const savedConfig = await replaceLocalConfig(importedConfig);
      await syncSessionConfigWithLocalDefaults(savedConfig);
      return {
        ok: true,
        config: savedConfig,
      };
    }

    case "SAVE_PLUGIN_CONFIG": {
      const config = normalizePluginConfig(message.payload?.config || {});
      const savedConfig = await replaceLocalConfig(config);
      await syncSessionConfigWithLocalDefaults(savedConfig);
      return {
        ok: true,
        config: savedConfig,
      };
    }

    case "RESET_PLUGIN_CONFIG": {
      const savedConfig = await replaceLocalConfig(DEFAULT_LOCAL_CONFIG);
      await syncSessionConfigWithLocalDefaults(savedConfig);
      return {
        ok: true,
        config: savedConfig,
      };
    }

    case "RESET": {
      clearStopRequest();
      await resetState();
      await addLog("流程已重置", "info");
      return { ok: true };
    }

    case "EXECUTE_STEP": {
      clearStopRequest();
      const step = message.payload.step;
      // Save email if provided (from side panel step 3)
      if (message.payload.email) {
        await setEmailState(message.payload.email);
      }
      await executeStep(step);
      return { ok: true };
    }

    case "MANUAL_CONTINUE_STEP": {
      clearStopRequest();
      const step = Number(message.payload?.step);
      if (!isVerificationManualContinueStep(step)) {
        throw new Error("手动继续只支持步骤 4 或步骤 7。");
      }
      return await handleManualContinueStep(step);
    }

    case "AUTO_RUN": {
      clearStopRequest();
      const state = await getState();
      const totalRuns = normalizeRunCountPerCpa(
        message.payload?.runCountPerCpa ??
          message.payload?.totalRuns ??
          state.runCountPerCpa,
      );
      const autoRunSkipFailures = Boolean(message.payload?.autoRunSkipFailures);
      await setState({ autoRunSkipFailures, runCountPerCpa: totalRuns });
      autoRunLoop(totalRuns, { autoRunSkipFailures }); // fire-and-forget
      return { ok: true };
    }

    case "RESUME_AUTO_RUN": {
      clearStopRequest();
      if (message.payload.email) {
        await setEmailState(message.payload.email);
      }
      resumeAutoRun(); // fire-and-forget
      return { ok: true };
    }

    case "GET_CPA_ENDPOINTS": {
      const endpoints = await loadCpaEndpointsFromConfig();
      const state = await getState();
      const localConfig = await getLocalConfig();
      return {
        ok: true,
        endpoints: endpoints.map((endpoint) => ({
          baseUrl: endpoint.baseUrl,
        })),
        selectedBaseUrl: findSelectedCpaBaseUrl(
          state,
          endpoints,
          localConfig.defaults.selectedCpaBaseUrl,
        ),
      };
    }

    case "GET_CF_TEMPMAIL_CONFIG": {
      const config = await loadCfTempMailConfigFromConfig();
      const state = await getState();
      const localConfig = await getLocalConfig();
      return {
        ok: true,
        workerDomain: config.workerDomain,
        apiOrigin: config.apiOrigin,
        emailDomains: config.emailDomains,
        adminPassword: config.adminPassword,
        selectedDomain: getSelectedCfTempMailDomain(
          {
            ...state,
            selectedCfTempMailDomain:
              state.selectedCfTempMailDomain ||
              localConfig.defaults.selectedCfTempMailDomain,
          },
          config.emailDomains,
        ),
      };
    }

    case "SELECT_CPA_ENDPOINT": {
      const baseUrl = String(message.payload?.baseUrl || "").trim();
      if (!baseUrl) {
        throw new Error("请选择 CPA 地址。");
      }

      const endpoints = await loadCpaEndpointsFromConfig();
      const updates = buildCpaEndpointSelection(baseUrl, endpoints);
      await setState(updates);
      await setLocalConfig({
        defaults: {
          selectedCpaBaseUrl: updates.selectedCpaBaseUrl,
          selectedCpaTokenBase64: updates.selectedCpaTokenBase64,
        },
      });
      broadcastDataUpdate({
        selectedCpaBaseUrl: updates.selectedCpaBaseUrl,
        vpsUrl: updates.vpsUrl,
        vpsPassword: updates.vpsPassword,
      });

      return {
        ok: true,
        selectedBaseUrl: updates.selectedCpaBaseUrl,
        vpsUrl: updates.vpsUrl,
        vpsPassword: updates.vpsPassword,
      };
    }

    case "FETCH_PROVIDER_EMAIL": {
      clearStopRequest();
      const state = await getState();
      return {
        ok: true,
        ...(await fetchEmailForProvider(state, { generateNew: true })),
      };
    }

    case "SAVE_SETTING": {
      const updates = {};
      const localDefaultUpdates = {};
      if (message.payload.vpsUrl !== undefined) {
        const normalizedVpsUrl = String(message.payload.vpsUrl || "").trim();
        updates.vpsUrl = normalizedVpsUrl;
        updates.selectedCpaBaseUrl = normalizedVpsUrl;
      }
      if (message.payload.vpsPassword !== undefined)
        updates.vpsPassword = message.payload.vpsPassword;
      if (message.payload.customPassword !== undefined)
        updates.customPassword = message.payload.customPassword;
      if (message.payload.autoRunSkipFailures !== undefined)
        updates.autoRunSkipFailures = Boolean(
          message.payload.autoRunSkipFailures,
        );
      if (message.payload.autoRotateCpa !== undefined)
        updates.autoRotateCpa = Boolean(message.payload.autoRotateCpa);
      if (message.payload.runCountPerCpa !== undefined)
        updates.runCountPerCpa = normalizeRunCountPerCpa(
          message.payload.runCountPerCpa,
        );
      if (message.payload.cfDomainRotationMode !== undefined)
        updates.cfDomainRotationMode = normalizeCfDomainRotationMode(
          message.payload.cfDomainRotationMode,
        );
      if (message.payload.enableCfTempMailSubdomain !== undefined) {
        updates.enableCfTempMailSubdomain = Boolean(
          message.payload.enableCfTempMailSubdomain,
        );
      }
      if (message.payload.mailProvider !== undefined)
        updates.mailProvider = message.payload.mailProvider;
      if (message.payload.selectedCfTempMailDomain !== undefined)
        updates.selectedCfTempMailDomain = message.payload.selectedCfTempMailDomain;
      if (message.payload.inbucketHost !== undefined)
        updates.inbucketHost = message.payload.inbucketHost;
      if (message.payload.inbucketMailbox !== undefined)
        updates.inbucketMailbox = message.payload.inbucketMailbox;
      if (message.payload.verificationCodeDelaySeconds !== undefined) {
        const seconds = Number(message.payload.verificationCodeDelaySeconds);
        updates.verificationCodeDelaySeconds =
          Number.isFinite(seconds) && seconds > 0
            ? seconds
            : DEFAULT_VERIFICATION_CODE_DELAY_MS / 1000;
      }
      if (message.payload.enableVerificationResendBeforePolling !== undefined) {
        updates.enableVerificationResendBeforePolling = Boolean(
          message.payload.enableVerificationResendBeforePolling,
        );
      }
      if (message.payload.vpsUrl !== undefined) {
        localDefaultUpdates.selectedCpaBaseUrl = String(
          message.payload.vpsUrl || "",
        ).trim();
      }
      if (message.payload.vpsPassword !== undefined) {
        localDefaultUpdates.selectedCpaTokenBase64 = message.payload.vpsPassword
          ? encodeBase64Secret(message.payload.vpsPassword)
          : "";
      }
      if (message.payload.customPassword !== undefined) {
        localDefaultUpdates.customPassword = String(
          message.payload.customPassword || "",
        );
      }
      if (message.payload.autoRunSkipFailures !== undefined) {
        localDefaultUpdates.autoRunSkipFailures = Boolean(
          message.payload.autoRunSkipFailures,
        );
      }
      if (message.payload.autoRotateCpa !== undefined) {
        localDefaultUpdates.autoRotateCpa = Boolean(
          message.payload.autoRotateCpa,
        );
      }
      if (message.payload.runCountPerCpa !== undefined) {
        localDefaultUpdates.runCountPerCpa = updates.runCountPerCpa;
      }
      if (message.payload.cfDomainRotationMode !== undefined) {
        localDefaultUpdates.cfDomainRotationMode = updates.cfDomainRotationMode;
      }
      if (message.payload.enableCfTempMailSubdomain !== undefined) {
        localDefaultUpdates.enableCfTempMailSubdomain = Boolean(
          updates.enableCfTempMailSubdomain,
        );
      }
      if (message.payload.mailProvider !== undefined) {
        localDefaultUpdates.mailProvider = String(
          message.payload.mailProvider || "",
        ).trim();
      }
      if (message.payload.selectedCfTempMailDomain !== undefined) {
        localDefaultUpdates.selectedCfTempMailDomain = String(
          message.payload.selectedCfTempMailDomain || "",
        ).trim();
      }
      if (message.payload.inbucketHost !== undefined) {
        localDefaultUpdates.inbucketHost = String(
          message.payload.inbucketHost || "",
        ).trim();
      }
      if (message.payload.inbucketMailbox !== undefined) {
        localDefaultUpdates.inbucketMailbox = String(
          message.payload.inbucketMailbox || "",
        ).trim();
      }
      if (message.payload.verificationCodeDelaySeconds !== undefined) {
        localDefaultUpdates.verificationCodeDelaySeconds =
          updates.verificationCodeDelaySeconds;
      }
      if (message.payload.enableVerificationResendBeforePolling !== undefined) {
        localDefaultUpdates.enableVerificationResendBeforePolling = Boolean(
          message.payload.enableVerificationResendBeforePolling,
        );
      }
      await setState(updates);
      if (Object.keys(localDefaultUpdates).length > 0) {
        await setLocalConfig({
          defaults: localDefaultUpdates,
        });
      }
      if (
        message.payload.vpsUrl !== undefined ||
        message.payload.vpsPassword !== undefined
      ) {
        broadcastDataUpdate({
          selectedCpaBaseUrl: updates.selectedCpaBaseUrl,
          vpsUrl: updates.vpsUrl,
          vpsPassword: updates.vpsPassword,
        });
      }
      return { ok: true };
    }

    // Side panel data updates
    case "SAVE_EMAIL": {
      await setEmailState(message.payload.email);
      return { ok: true, email: message.payload.email };
    }

    case "FETCH_DUCK_EMAIL": {
      clearStopRequest();
      const email = await fetchDuckEmail(message.payload || {});
      return { ok: true, email };
    }

    case "STOP_FLOW": {
      await requestStop();
      return { ok: true };
    }

    default:
      console.warn(LOG_PREFIX, `Unknown message type: ${message.type}`);
      return { error: `Unknown message type: ${message.type}` };
  }
}

// ============================================================
// Step Data Handlers
// ============================================================

async function handleStepData(step, payload) {
  switch (step) {
    case 1:
      if (payload.oauthUrl) {
        await setState({ oauthUrl: payload.oauthUrl });
        broadcastDataUpdate({ oauthUrl: payload.oauthUrl });
      }
      break;
    case 3:
      if (payload.email) await setEmailState(payload.email);
      break;
    case 4:
      if (payload.emailTimestamp)
        await setState({ lastEmailTimestamp: payload.emailTimestamp });
      break;
    case 8:
      if (payload.localhostUrl) {
        await setState({ localhostUrl: payload.localhostUrl });
        broadcastDataUpdate({ localhostUrl: payload.localhostUrl });
      }
      break;
    case 9: {
      const currentState = await getState();
      if (isCfTempMailProvider(currentState)) {
        await cleanupCfTempMailAddress("success");
      }
      break;
    }
  }
}

// ============================================================
// Step Completion Waiting
// ============================================================

// Map of step -> { resolve, reject } for waiting on step completion
const stepWaiters = new Map();
let resumeWaiter = null;

function waitForStepComplete(step, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    throwIfStopped();
    const timer = setTimeout(() => {
      stepWaiters.delete(step);
      reject(
        new Error(
          `步骤 ${step} 等待完成超时（${Math.round(timeoutMs / 1000)} 秒）`,
        ),
      );
    }, timeoutMs);

    stepWaiters.set(step, {
      resolve: (data) => {
        clearTimeout(timer);
        stepWaiters.delete(step);
        resolve(data);
      },
      reject: (err) => {
        clearTimeout(timer);
        stepWaiters.delete(step);
        reject(err);
      },
    });
  });
}

function notifyStepComplete(step, payload) {
  const waiter = stepWaiters.get(step);
  if (waiter) waiter.resolve(payload);
}

function notifyStepError(step, error) {
  const waiter = stepWaiters.get(step);
  if (waiter) waiter.reject(new Error(error));
}

async function completeStepFromBackground(step, payload = {}) {
  if (stopRequested) {
    await setStepStatus(step, "stopped");
    notifyStepError(step, STOP_ERROR_MESSAGE);
    return;
  }

  await setStepStatus(step, "completed");
  await addLog(`步骤 ${step} 已完成`, "ok");
  await handleStepData(step, payload);
  notifyStepComplete(step, payload);
}

async function markRunningStepsStopped() {
  const state = await getState();
  const runningSteps = Object.entries(state.stepStatuses || {})
    .filter(([, status]) => status === "running")
    .map(([step]) => Number(step));

  for (const step of runningSteps) {
    await setStepStatus(step, "stopped");
  }
}

async function requestStop() {
  if (stopRequested) return;

  stopRequested = true;
  cancelPendingCommands();
  await cancelPendingSleeps();
  if (webNavListener) {
    chrome.webNavigation.onBeforeNavigate.removeListener(webNavListener);
    webNavListener = null;
  }

  await addLog("已收到停止请求，正在取消当前操作...", "warn");
  await broadcastStopToContentScripts();

  for (const waiter of stepWaiters.values()) {
    waiter.reject(new Error(STOP_ERROR_MESSAGE));
  }
  stepWaiters.clear();

  if (resumeWaiter) {
    resumeWaiter.reject(new Error(STOP_ERROR_MESSAGE));
    resumeWaiter = null;
  }

  await markRunningStepsStopped();
  autoRunActive = false;
  await setState({ autoRunning: false });
  chrome.runtime
    .sendMessage({
      type: "AUTO_RUN_STATUS",
      payload: {
        phase: "stopped",
        currentRun: autoRunCurrentRun,
        totalRuns: autoRunTotalRuns,
      },
    })
    .catch(() => {});
}

// ============================================================
// Step Execution
// ============================================================

async function executeStep(step) {
  console.log(LOG_PREFIX, `Executing step ${step}`);
  throwIfStopped();
  await setStepStatus(step, "running");
  await addLog(`步骤 ${step} 开始执行`);
  await humanStepDelay();

  const state = await getState();

  // Set flow start time on first step
  if (step === 1 && !state.flowStartTime) {
    await setState({ flowStartTime: Date.now() });
  }

  try {
    switch (step) {
      case 1:
        await executeStep1(state);
        break;
      case 2:
        await executeStep2(state);
        break;
      case 3:
        await executeStep3(state);
        break;
      case 4:
        await executeStep4(state);
        break;
      case 5:
        await executeStep5(state);
        break;
      case 6:
        await executeStep6(state);
        break;
      case 7:
        await executeStep7(state);
        break;
      case 8:
        await executeStep8(state);
        break;
      case 9:
        await executeStep9(state);
        break;
      default:
        throw new Error(`未知步骤：${step}`);
    }
  } catch (err) {
    if (isManualContinueError(err)) {
      clearVerificationManualContinue(step);
      resolveVerificationManualContinueAbort(step);
      return;
    }
    if (isStopError(err)) {
      await setStepStatus(step, "stopped");
      await addLog(`步骤 ${step} 已被用户停止`, "warn");
      throw err;
    }
    if (step >= 3) {
      const latestState = await getState();
      if (isCfTempMailProvider(latestState)) {
        await cleanupCfTempMailAddress(`step-${step}-failed`, {
          state: latestState,
          suppressErrors: true,
        });
      }
    }
    await setStepStatus(step, "failed");
    await addLog(`步骤 ${step} 失败：${err.message}`, "error");
    throw err;
  }
}

/**
 * Execute a step and wait for it to complete before returning.
 * @param {number} step
 * @param {number} delayAfter - ms to wait after completion (for page transitions)
 */
async function executeStepAndWait(step, delayAfter = 2000) {
  throwIfStopped();
  const state = await getState();
  const promise = waitForStepComplete(
    step,
    getStepCompletionTimeoutMs(step, state),
  );
  await executeStep(step);
  await promise;
  // Extra delay for page transitions / DOM updates
  if (delayAfter > 0) {
    await sleepWithStop(delayAfter + Math.floor(Math.random() * 1200));
  }
}

function getStepDelayAfter(step) {
  switch (step) {
    case 1:
    case 2:
    case 4:
    case 7:
    case 8:
      return 2000;
    case 3:
    case 5:
    case 6:
      return 3000;
    case 9:
      return 1000;
    default:
      return 0;
  }
}

/**
 * continueFlowFromStep 从指定步骤继续执行后续链路
 *
 * 参数:
 *   - startStep number: 后续链路起始步骤
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 支持验证码手动继续后自动跑完剩余步骤。
 */
async function continueFlowFromStep(startStep) {
  const steps = [];
  for (let step = startStep; step <= 9; step += 1) {
    steps.push(step);
  }

  for (const step of steps) {
    const state = await getState();
    if (state.stepStatuses?.[step] === "completed") {
      continue;
    }
    await executeStepAndWait(step, getStepDelayAfter(step));
  }
}

/**
 * getSignupPageAuthState 检查当前认证页是否已经进入步骤 8 的授权确认页
 *
 * 参数:
 *   - 无
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 为步骤 5 后可能直接进入授权确认页的场景补充分流探测。
 */
async function getSignupPageAuthState() {
  const registry = await getTabRegistry();
  const entry = registry["signup-page"];
  if (!entry?.ready || !entry?.tabId) {
    return {
      step8Ready: false,
      loginPage: false,
      addPhonePage: false,
      url: "",
    };
  }

  const alive = await isTabAlive("signup-page");
  if (!alive) {
    return {
      step8Ready: false,
      loginPage: false,
      addPhonePage: false,
      url: "",
    };
  }

  try {
    const result = await chrome.tabs.sendMessage(entry.tabId, {
      type: "CHECK_AUTH_PAGE_STATE",
      source: "background",
      payload: {},
    });

    return {
      step8Ready: Boolean(result?.step8Ready),
      loginPage: Boolean(result?.loginPage),
      addPhonePage: Boolean(result?.addPhonePage),
      url: result?.url || "",
    };
  } catch {
    return {
      step8Ready: false,
      loginPage: false,
      addPhonePage: false,
      url: "",
    };
  }
}

/**
 * completeDirectConsentSkipSteps 授权确认页已就绪时补齐步骤 6/7 的完成状态
 *
 * 参数:
 *   - state object: 当前流程状态
 *   - authState object: 当前认证页探测结果
 *   - steps number[]: 需要跳过并补完成状态的步骤列表
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 当注册后直接落到授权确认页时，跳过多余的登录与验证码步骤。
 */
async function completeDirectConsentSkipSteps(state, authState, steps = []) {
  const pendingSteps = steps.filter(
    (step) => state.stepStatuses?.[step] !== "completed",
  );
  if (!pendingSteps.length) {
    return;
  }

  await addLog(
    `已检测到授权确认页（${authState.url || "未知地址"}），跳过步骤 ${pendingSteps.join("、")}，直接进入步骤 8。`,
    "warn",
  );

  for (const step of pendingSteps) {
    await completeStepFromBackground(step, {
      skipped: true,
      skipReason: "oauth-consent-ready",
      url: authState.url || "",
    });
  }
}

async function fetchDuckEmail(options = {}) {
  throwIfStopped();
  const { generateNew = true } = options;

  await addLog(
    `Duck 邮箱：正在打开自动填充设置（${generateNew ? "生成新地址" : "复用当前地址"}）...`,
  );
  await reuseOrCreateTab("duck-mail", DUCK_AUTOFILL_URL);

  const result = await sendToContentScript("duck-mail", {
    type: "FETCH_DUCK_EMAIL",
    source: "background",
    payload: { generateNew },
  });

  if (result?.error) {
    throw new Error(result.error);
  }
  if (!result?.email) {
    throw new Error("未返回 Duck 邮箱地址。");
  }

  await setEmailState(result.email);
  await addLog(
    `Duck 邮箱：${result.generated ? "已生成" : "已读取"} ${result.email}`,
    "ok",
  );
  return result.email;
}

function isCfTempMailProvider(state = {}) {
  return (state.mailProvider || "").trim() === "cf-tempmail";
}

function getSelectedCfTempMailDomain(state = {}, emailDomains = []) {
  const requestedDomain = String(state.selectedCfTempMailDomain || "").trim();
  if (requestedDomain && emailDomains.includes(requestedDomain)) {
    return requestedDomain;
  }
  return emailDomains[0] || "";
}

// pickCfTempMailSubdomainWord 从内置词库中选择一个 3-6 字符英文单词
function pickCfTempMailSubdomainWord() {
  const words = CF_TEMPMAIL_SUBDOMAIN_WORDS.filter((word) =>
    /^[a-z]{3,6}$/.test(String(word || "").trim()),
  );
  if (words.length === 0) {
    throw new Error("cf-tempmail 子域名单词词库为空。");
  }
  return words[Math.floor(Math.random() * words.length)];
}

// resolveCfTempMailCreateDomain 根据当前开关决定创建时使用基础后缀还是子域名
function resolveCfTempMailCreateDomain(state = {}, selectedDomain = "") {
  const baseDomain = String(selectedDomain || "").trim();
  if (!baseDomain) {
    throw new Error("cf-tempmail 后缀为空，请先选择可用后缀。");
  }
  if (
    !isCfTempMailProvider(state) ||
    !Boolean(state.enableCfTempMailSubdomain)
  ) {
    return baseDomain;
  }
  const word = pickCfTempMailSubdomainWord();
  return `${word}.${baseDomain}`;
}

// isCfTempMailDomainReusable 判断已有邮箱域名是否仍属于当前基础后缀体系
function isCfTempMailDomainReusable(state = {}, currentDomain = "", selectedDomain = "") {
  const normalizedCurrentDomain = String(currentDomain || "").trim().toLowerCase();
  const normalizedSelectedDomain = String(selectedDomain || "").trim().toLowerCase();
  if (!normalizedCurrentDomain || !normalizedSelectedDomain) {
    return false;
  }
  if (normalizedCurrentDomain === normalizedSelectedDomain) {
    return true;
  }
  if (
    isCfTempMailProvider(state) &&
    Boolean(state.enableCfTempMailSubdomain) &&
    normalizedCurrentDomain.endsWith(`.${normalizedSelectedDomain}`)
  ) {
    return true;
  }
  return false;
}

/**
 * advanceCfDomainSelection 根据轮换策略推进下一个 cf-tempmail 后缀
 *
 * 参数:
 *   - state object: 当前运行态
 *   - emailDomains string[]: 可用后缀列表
 *   - trigger string: 触发轮换的时机，支持 success / cpa_switch
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-09
 *   - 更新时间: 2026-04-09
 *   - 更新内容: 为自动运行中的 cf-tempmail 域名轮换提供统一推进逻辑。
 */
function advanceCfDomainSelection(state = {}, emailDomains = [], trigger = "success") {
  const selectedDomain = getSelectedCfTempMailDomain(state, emailDomains);
  if (!isCfTempMailProvider(state) || emailDomains.length < 2) {
    return {
      selectedDomain,
      rotated: false,
    };
  }

  const rotationMode = normalizeCfDomainRotationMode(state.cfDomainRotationMode);
  const shouldRotate =
    (rotationMode === "per_success" && trigger === "success") ||
    (rotationMode === "per_cpa_switch" && trigger === "cpa_switch");

  if (!shouldRotate) {
    return {
      selectedDomain,
      rotated: false,
    };
  }

  const currentIndex = emailDomains.indexOf(selectedDomain);
  const nextIndex =
    currentIndex >= 0 ? (currentIndex + 1) % emailDomains.length : 0;
  const nextDomain = emailDomains[nextIndex] || selectedDomain;

  return {
    selectedDomain: nextDomain,
    rotated: Boolean(nextDomain && nextDomain !== selectedDomain),
  };
}

/**
 * generateCfTempMailLocalPart 生成 cf-tempmail 邮箱名前缀
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 统一生成步骤 3 创建邮箱时的随机用户名。
 */
function generateCfTempMailLocalPart() {
  const letters = "abcdefghjkmnpqrstuvwxyz";
  const digits = "23456789";
  let result = "";

  for (let i = 0; i < 6; i += 1) {
    result += letters[Math.floor(Math.random() * letters.length)];
  }
  for (let i = 0; i < 3; i += 1) {
    result += digits[Math.floor(Math.random() * digits.length)];
  }

  return result;
}

function normalizeCfTempMailListResponse(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.results)) return payload.results;
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.data)) return payload.data;
  return [];
}

function decodeQuotedPrintable(text = "") {
  return String(text || "")
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-F]{2})/gi, (_, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
}

function decodeBase64BodiesFromMime(raw = "") {
  const decodedBodies = [];
  const bodySections = String(raw || "").split(/\r?\n\r?\n/).slice(1);

  for (const section of bodySections) {
    const cleaned = section.replace(/\s+/g, "");
    if (!cleaned || cleaned.length % 4 !== 0) continue;
    if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) continue;

    try {
      decodedBodies.push(atob(cleaned));
    } catch {}
  }

  return decodedBodies;
}

function isIgnoredVerificationNoiseLine(line = "") {
  const normalizedLine = String(line || "").trim();
  if (!normalizedLine) return true;

  if (
    /^(?:received|subject|from|to|date|message-id|mime-version|content-type|content-transfer-encoding|return-path|dkim-signature|x-[\w-]+)\s*:/i.test(
      normalizedLine,
    )
  ) {
    return true;
  }

  if (/\butc\b/i.test(normalizedLine) && /\bm=\+\d/i.test(normalizedLine)) {
    return true;
  }

  return false;
}

function extractVerificationCodeFromText(text = "") {
  const rawText = String(text || "");
  const matchCn = rawText.match(/(?:代码为|验证码[^0-9]*?)[\s：:]*(\d{6})/);
  if (matchCn) return matchCn[1];

  const matchEn = rawText.match(
    /code[:\s]+is[:\s]+(\d{6})|verification\s+code[:\s]+(\d{6})|code[:\s]+(\d{6})|(\d{6})\s+is\s+your\s+verification\s+code/i,
  );
  if (matchEn) return matchEn[1] || matchEn[2] || matchEn[3] || matchEn[4];

  const candidateLines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => !isIgnoredVerificationNoiseLine(line));
  const verificationKeywordPattern =
    /验证码|校验码|动态码|verification|verify|security code|login code|one[-\s]?time|otp|passcode|confirm/i;

  for (let index = 0; index < candidateLines.length; index += 1) {
    const line = candidateLines[index];
    if (!verificationKeywordPattern.test(line)) continue;

    for (
      let nearIndex = index;
      nearIndex < Math.min(candidateLines.length, index + 3);
      nearIndex += 1
    ) {
      const nearLine = candidateLines[nearIndex];
      const nearMatch = nearLine.match(/(?<![+=])\b(\d{6})\b(?!\.\d)/);
      if (nearMatch) {
        return nearMatch[1];
      }
    }
  }

  for (const line of candidateLines) {
    const bareCodeMatch = line.match(/^(?:[#>*-]\s*)?(\d{6})(?:\s*[.,，。])?$/);
    if (bareCodeMatch) {
      return bareCodeMatch[1];
    }
  }

  return "";
}

function getCfTempMailCandidateTexts(mail = {}) {
  const raw = String(mail.raw || mail.source || "").trim();
  const baseTexts = [
    mail.subject,
    mail.text,
    mail.html,
    mail.from,
    mail.sender,
    mail.address,
  ]
    .filter(Boolean)
    .map((value) => String(value));

  const decodedQuotedPrintable = raw ? decodeQuotedPrintable(raw) : "";
  if (decodedQuotedPrintable) {
    baseTexts.push(decodedQuotedPrintable);
  }

  for (const decodedBody of decodeBase64BodiesFromMime(raw)) {
    if (decodedBody) {
      baseTexts.push(decodedBody);
    }
  }

  if (raw) {
    baseTexts.push(raw);
  }

  return baseTexts;
}

function matchCfTempMailCandidate(mail = {}, senderFilters = [], subjectFilters = []) {
  const candidateTexts = getCfTempMailCandidateTexts(mail);
  const normalizedTexts = candidateTexts.map((value) => value.toLowerCase());
  const combined = normalizedTexts.join(" ");

  const senderMatch = senderFilters.some((filter) =>
    combined.includes(String(filter || "").toLowerCase()),
  );
  const subjectMatch = subjectFilters.some((filter) =>
    combined.includes(String(filter || "").toLowerCase()),
  );
  const keywordMatch =
    /openai|chatgpt|verify|verification|confirm|login|验证码|代码/.test(combined);
  const code = candidateTexts
    .map((value) => extractVerificationCodeFromText(value))
    .find(Boolean);

  return {
    matched: senderMatch || subjectMatch || (Boolean(code) && keywordMatch),
    code: code || "",
  };
}

async function fetchCfTempMailMails(mail) {
  const response = await fetch(
    `${mail.apiOrigin}/api/mails?limit=20&offset=0`,
    {
      headers: {
        Authorization: `Bearer ${mail.jwt}`,
        "Content-Type": "application/json",
      },
    },
  );

  if (!response?.ok) {
    throw new Error(
      `cf-tempmail 查看邮件 API 请求失败（HTTP ${response?.status || "unknown"}）。`,
    );
  }

  return normalizeCfTempMailListResponse(await response.json());
}

/**
 * pollCfTempMailInbox 通过查看邮件 API 轮询 cf-tempmail 验证码
 *
 * 参数:
 *   - mail object: cf-tempmail 邮箱配置
 *   - payload object: 当前验证码轮询参数
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 支持 steps 4/7 直接通过 API 提取验证码，不再开邮箱网页。
 */
async function pollCfTempMailInbox(mail, payload = {}) {
  const {
    step = 4,
    senderFilters = [],
    subjectFilters = [],
    maxAttempts = 20,
    intervalMs = 3000,
    excludeCodes = [],
    initialDelayMs = 0,
    initialDelayRequestedAt = 0,
    initialDelayLogPrefix = "等待邮件送达",
  } = payload;
  const excludedCodeSet = new Set(excludeCodes.filter(Boolean));

  if (initialDelayMs > 0) {
    await waitBeforePollingVerificationCode(
      step,
      initialDelayRequestedAt || Date.now(),
      initialDelayMs,
      initialDelayLogPrefix,
      "开始请求 cf-tempmail API",
    );
  }

  await addLog(
    `步骤 ${step}：开始轮询 cf-tempmail 邮箱（最多 ${maxAttempts} 次，每 ${intervalMs / 1000} 秒一次）`,
  );

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfVerificationManuallyContinued(step);
    await addLog(
      `步骤 ${step}：正在请求 cf-tempmail 查看邮件 API，第 ${attempt}/${maxAttempts} 次`,
      "info",
    );

    const mails = await fetchCfTempMailMails(mail);
    for (const entry of mails) {
      const match = matchCfTempMailCandidate(
        entry,
        senderFilters,
        subjectFilters,
      );
      if (!match.matched || !match.code) continue;
      if (excludedCodeSet.has(match.code)) continue;

      return {
        code: match.code,
        emailTimestamp: entry?.created_at
          ? Date.parse(entry.created_at) || Date.now()
          : Date.now(),
        mailId: entry?.id ?? entry?.mail_id ?? null,
      };
    }

    if (attempt < maxAttempts) {
      await sleepWithStop(intervalMs);
    }
  }

  throw new Error("cf-tempmail 邮箱轮询结束，但未获取到验证码。");
}

async function createCfTempMailAddress(selectedDomain, config, state = null) {
  const requestConfig = config || (await loadCfTempMailConfigFromConfig());
  const currentState = state || (await getState());
  const baseDomain = String(selectedDomain || "").trim();
  const resolvedCreateDomain = resolveCfTempMailCreateDomain(
    currentState,
    baseDomain,
  );
  let response;

  try {
    response = await fetch(`${requestConfig.apiOrigin}/admin/new_address`, {
      method: "POST",
      headers: {
        "x-admin-auth": requestConfig.adminPassword,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        enablePrefix: true,
        name: generateCfTempMailLocalPart(),
        domain: resolvedCreateDomain,
      }),
    });
  } catch (err) {
    throw new Error(
      `cf-tempmail 新建邮箱失败（基础后缀 ${baseDomain}，提交域名 ${resolvedCreateDomain}）：${err.message}`,
    );
  }

  if (!response?.ok) {
    throw new Error(
      `cf-tempmail 新建邮箱失败（基础后缀 ${baseDomain}，提交域名 ${resolvedCreateDomain}，HTTP ${response?.status || "unknown"}）。`,
    );
  }

  const payload = await response.json();
  const address = String(payload?.address || "").trim();
  const addressId = Number(payload?.address_id);
  const jwt = String(payload?.jwt || "").trim();

  if (!address || !Number.isFinite(addressId) || !jwt) {
    throw new Error("cf-tempmail 新建邮箱返回数据不完整。");
  }

  await setState({
    cfTempMailAddress: address,
    cfTempMailAddressId: addressId,
    cfTempMailJwt: jwt,
  });

  return { address, addressId, jwt };
}

/**
 * cleanupCfTempMailAddress 删除当前轮创建的 cf-tempmail 地址
 *
 * 参数:
 *   - reason string: 清理原因
 *   - options object: 额外控制参数
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-08
 *   - 更新时间: 2026-04-08
 *   - 更新内容: 在成功或最终失败时清理步骤 3 创建的邮箱地址。
 */
async function cleanupCfTempMailAddress(reason = "complete", options = {}) {
  const state = options.state || (await getState());
  const addressId = Number(state.cfTempMailAddressId);
  const suppressErrors = options.suppressErrors !== false;
  const shouldClearState = options.clearState !== false;

  if (!Number.isFinite(addressId) || addressId <= 0) {
    return false;
  }

  try {
    const config = options.config || (await loadCfTempMailConfigFromConfig());
    const response = await fetch(
      `${config.apiOrigin}/admin/delete_address/${addressId}`,
      {
        method: "DELETE",
        headers: {
          "x-admin-auth": config.adminPassword,
        },
      },
    );

    if (!response?.ok) {
      throw new Error(
        `cf-tempmail 删除邮箱失败（HTTP ${response?.status || "unknown"}）。`,
      );
    }

    await addLog(
      `cf-tempmail：已删除邮箱 ${state.cfTempMailAddress || addressId}（原因：${reason}）`,
      "info",
    );
  } catch (err) {
    if (!suppressErrors) {
      throw err;
    }
    await addLog(
      `cf-tempmail：删除邮箱失败（原因：${reason}）：${err.message}`,
      "warn",
    );
  } finally {
    if (shouldClearState) {
      await setState({
        cfTempMailAddress: "",
        cfTempMailAddressId: null,
        cfTempMailJwt: "",
      });
    }
  }

  return true;
}

async function ensureCfTempMailAddress(state, options = {}) {
  const config = options.config || (await loadCfTempMailConfigFromConfig());
  const selectedDomain = getSelectedCfTempMailDomain(state, config.emailDomains);

  if (!selectedDomain) {
    throw new Error("cf-tempmail 没有可用后缀，请检查外部配置。");
  }

  const existingAddress = String(state.cfTempMailAddress || "").trim();
  const existingAddressId = Number(state.cfTempMailAddressId);
  const existingJwt = String(state.cfTempMailJwt || "").trim();
  const currentDomain = existingAddress.split("@")[1] || "";
  const shouldForceNew = Boolean(options.forceNew);
  const domainReusable = isCfTempMailDomainReusable(
    state,
    currentDomain,
    selectedDomain,
  );
  const canReuse =
    existingAddress &&
    Number.isFinite(existingAddressId) &&
    existingJwt &&
    domainReusable &&
    !shouldForceNew;

  if (canReuse) {
    return {
      address: existingAddress,
      addressId: existingAddressId,
      jwt: existingJwt,
    };
  }

  if (existingAddressId) {
    await cleanupCfTempMailAddress("replace", {
      state,
      config,
      suppressErrors: true,
    });
  }

  await setState({ selectedCfTempMailDomain: selectedDomain });
  return createCfTempMailAddress(selectedDomain, config, state);
}

async function ensureCfTempMailEmailForStep3(state) {
  if (!isCfTempMailProvider(state)) {
    return state;
  }

  const mailbox = await ensureCfTempMailAddress(state, { forceNew: false });
  if (state.email !== mailbox.address) {
    await setEmailState(mailbox.address);
  }

  return {
    ...state,
    email: mailbox.address,
  };
}

async function fetchEmailForProvider(state, options = {}) {
  if (isCfTempMailProvider(state)) {
    const mailbox = await ensureCfTempMailAddress(state, {
      forceNew: options.generateNew !== false,
    });
    await setEmailState(mailbox.address);
    await addLog(`cf-tempmail：已创建邮箱 ${mailbox.address}`, "ok");
    return {
      email: mailbox.address,
      provider: "cf-tempmail",
      created: true,
    };
  }

  const email = await fetchDuckEmail(options);
  return {
    email,
    provider: "duck",
    created: Boolean(options.generateNew),
  };
}

// ============================================================
// Auto Run Flow
// ============================================================

let autoRunActive = false;
let autoRunCurrentRun = 0;
let autoRunTotalRuns = 1;

/**
 * buildCurrentCpaSelectionFromState 从当前运行态提取 CPA 选择信息
 *
 * 参数:
 *   - state object: 当前状态
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-09
 *   - 更新时间: 2026-04-09
 *   - 更新内容: 统一生成自动运行每轮 reset 后要恢复的 CPA 设置。
 */
function buildCurrentCpaSelectionFromState(state = {}) {
  const selectedCpaBaseUrl = String(
    state.selectedCpaBaseUrl || state.vpsUrl || "",
  ).trim();

  return {
    selectedCpaBaseUrl,
    selectedCpaTokenBase64: String(state.selectedCpaTokenBase64 || "").trim(),
    vpsUrl: String(state.vpsUrl || selectedCpaBaseUrl).trim(),
    vpsPassword: String(state.vpsPassword || "").trim(),
  };
}

/**
 * applyAutoRunCpaSelection 在自动运行中切换当前 CPA 并同步默认配置
 *
 * 参数:
 *   - baseUrl string: 目标 CPA 地址
 *   - endpoints Array<{baseUrl:string, token:string}>: 当前可用 CPA 列表
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-09
 *   - 更新时间: 2026-04-09
 *   - 更新内容: 为自动轮换 CPA 统一更新 session、local defaults 与侧边栏展示。
 */
async function applyAutoRunCpaSelection(baseUrl = "", endpoints = []) {
  const updates = buildCpaEndpointSelection(baseUrl, endpoints);
  await setState(updates);
  await setLocalConfig({
    defaults: {
      selectedCpaBaseUrl: updates.selectedCpaBaseUrl,
      selectedCpaTokenBase64: updates.selectedCpaTokenBase64,
    },
  });
  broadcastDataUpdate({
    selectedCpaBaseUrl: updates.selectedCpaBaseUrl,
    vpsUrl: updates.vpsUrl,
    vpsPassword: updates.vpsPassword,
  });
  return updates;
}

/**
 * applyAutoRunCfDomainSelection 在自动运行中同步当前 cf-tempmail 后缀
 *
 * 参数:
 *   - selectedDomain string: 目标后缀
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-09
 *   - 更新时间: 2026-04-09
 *   - 更新内容: 统一更新 session、local defaults 与 UI 可见的当前 cf 后缀。
 */
async function applyAutoRunCfDomainSelection(selectedDomain = "") {
  const normalizedDomain = String(selectedDomain || "").trim();
  await setState({ selectedCfTempMailDomain: normalizedDomain });
  await setLocalConfig({
    defaults: {
      selectedCfTempMailDomain: normalizedDomain,
    },
  });
  broadcastDataUpdate({
    selectedCfTempMailDomain: normalizedDomain,
  });
  return normalizedDomain;
}

/**
 * resolveAutoRunStartContext 解析自动运行本轮需要使用的轮换上下文
 *
 * 参数:
 *   - requestedRunCount number: 侧边栏传入的每个 CPA 运行次数
 *   - options object: 自动运行附加选项
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-09
 *   - 更新时间: 2026-04-09
 *   - 更新内容: 统一计算自动运行总轮数、起始 CPA、当前后缀和轮换开关。
 */
async function resolveAutoRunStartContext(requestedRunCount, options = {}) {
  const state = await getState();
  const runCountPerCpa = normalizeRunCountPerCpa(
    options.runCountPerCpa ?? requestedRunCount ?? state.runCountPerCpa,
  );
  const autoRotateCpa = Boolean(
    options.autoRotateCpa ?? state.autoRotateCpa,
  );
  const currentSelection = buildCurrentCpaSelectionFromState(state);
  let cpaEndpoints = [];

  if (autoRotateCpa) {
    cpaEndpoints = await loadCpaEndpointsFromConfig();
  } else {
    try {
      cpaEndpoints = await loadCpaEndpointsFromConfig();
    } catch {
      cpaEndpoints = [];
    }
  }

  const canRotateCpa = autoRotateCpa && cpaEndpoints.length > 1;
  let currentCpaIndex = -1;
  let currentCpaSelection = currentSelection;

  if (canRotateCpa) {
    const matchedBaseUrl = findSelectedCpaBaseUrl(
      state,
      cpaEndpoints,
      currentSelection.selectedCpaBaseUrl,
    );
    currentCpaIndex = cpaEndpoints.findIndex(
      (endpoint) => endpoint.baseUrl === matchedBaseUrl,
    );

    if (currentCpaIndex < 0) {
      currentCpaIndex = 0;
      await addLog(
        "自动轮换 CPA 已启用，但当前地址不在已保存列表中，已改为从第一个 CPA 开始。",
        "warn",
      );
    }

    currentCpaSelection = buildCpaEndpointSelection(
      cpaEndpoints[currentCpaIndex].baseUrl,
      cpaEndpoints,
    );
  }

  let cfDomains = [];
  let currentCfDomain = String(state.selectedCfTempMailDomain || "").trim();
  if (isCfTempMailProvider(state)) {
    try {
      const cfConfig = await loadCfTempMailConfigFromConfig();
      cfDomains = cfConfig.emailDomains;
      currentCfDomain = getSelectedCfTempMailDomain(
        {
          ...state,
          selectedCfTempMailDomain: currentCfDomain,
        },
        cfDomains,
      );
    } catch (err) {
      if (normalizeCfDomainRotationMode(state.cfDomainRotationMode) !== "none") {
        await addLog(`cf-tempmail 后缀轮换已跳过：${err.message}`, "warn");
      }
    }
  }

  return {
    runCountPerCpa,
    autoRotateCpa,
    canRotateCpa,
    targetTotalRuns: canRotateCpa
      ? cpaEndpoints.length * runCountPerCpa
      : runCountPerCpa,
    cpaEndpoints,
    currentCpaIndex,
    currentCpaSelection,
    successfulRunsOnCurrentCpa: 0,
    cfDomains,
    currentCfDomain,
  };
}

/**
 * advanceAutoRunRotationAfterSuccess 在自动运行成功一轮后推进 CPA 与域名轮换
 *
 * 参数:
 *   - rotationContext object: 当前自动运行轮换上下文
 *   - successfulRuns number: 当前累计成功轮数
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-09
 *   - 更新时间: 2026-04-09
 *   - 更新内容: 统一处理每成功一轮后的域名轮换、CPA 轮换与默认值同步。
 */
async function advanceAutoRunRotationAfterSuccess(
  rotationContext = {},
  successfulRuns = 0,
) {
  const state = await getState();
  rotationContext.successfulRunsOnCurrentCpa += 1;

  const perSuccessRotation = advanceCfDomainSelection(
    {
      ...state,
      selectedCfTempMailDomain: rotationContext.currentCfDomain,
    },
    rotationContext.cfDomains,
    "success",
  );
  if (perSuccessRotation.rotated) {
    rotationContext.currentCfDomain = await applyAutoRunCfDomainSelection(
      perSuccessRotation.selectedDomain,
    );
    await addLog(
      `cf-tempmail：当前轮成功，后缀已切换为 ${rotationContext.currentCfDomain}`,
      "info",
    );
  }

  if (
    !rotationContext.canRotateCpa ||
    successfulRuns >= rotationContext.targetTotalRuns ||
    rotationContext.successfulRunsOnCurrentCpa < rotationContext.runCountPerCpa
  ) {
    return rotationContext;
  }

  if (rotationContext.currentCpaIndex >= rotationContext.cpaEndpoints.length - 1) {
    return rotationContext;
  }

  rotationContext.currentCpaIndex += 1;
  rotationContext.successfulRunsOnCurrentCpa = 0;
  rotationContext.currentCpaSelection = await applyAutoRunCpaSelection(
    rotationContext.cpaEndpoints[rotationContext.currentCpaIndex].baseUrl,
    rotationContext.cpaEndpoints,
  );
  await addLog(
    `自动轮换 CPA：当前地址已完成 ${rotationContext.runCountPerCpa} 轮，切换到 ${rotationContext.currentCpaSelection.selectedCpaBaseUrl}`,
    "info",
  );

  const perCpaSwitchRotation = advanceCfDomainSelection(
    {
      ...state,
      selectedCfTempMailDomain: rotationContext.currentCfDomain,
    },
    rotationContext.cfDomains,
    "cpa_switch",
  );
  if (perCpaSwitchRotation.rotated) {
    rotationContext.currentCfDomain = await applyAutoRunCfDomainSelection(
      perCpaSwitchRotation.selectedDomain,
    );
    await addLog(
      `cf-tempmail：切换 CPA 后，后缀已切换为 ${rotationContext.currentCfDomain}`,
      "info",
    );
  }

  return rotationContext;
}

// Outer loop: keep retrying until the target number of successful runs is reached.
async function autoRunLoop(requestedRunCount, options = {}) {
  if (autoRunActive) {
    await addLog("自动运行已在进行中", "warn");
    return;
  }

  clearStopRequest();
  autoRunActive = true;
  const rotationContext = await resolveAutoRunStartContext(
    requestedRunCount,
    options,
  );
  autoRunTotalRuns = rotationContext.targetTotalRuns;
  const autoRunSkipFailures = Boolean(options.autoRunSkipFailures);
  const maxAttempts = autoRunSkipFailures
    ? Math.max(autoRunTotalRuns * 10, autoRunTotalRuns + 20)
    : autoRunTotalRuns;
  let successfulRuns = 0;
  let attemptRuns = 0;
  let forceFreshTabsNextRun = false;

  await setState({ autoRunning: true, autoRunSkipFailures });

  while (successfulRuns < autoRunTotalRuns && attemptRuns < maxAttempts) {
    attemptRuns += 1;
    const targetRun = successfulRuns + 1;
    autoRunCurrentRun = targetRun;

    // Reset everything at the start of each attempt (keep user settings).
    const prevState = await getState();
    if (forceFreshTabsNextRun) {
      await closeTrackedTab("signup-page");
    }
    const keepSettings = {
      selectedCpaBaseUrl:
        rotationContext.currentCpaSelection.selectedCpaBaseUrl ||
        prevState.selectedCpaBaseUrl,
      selectedCpaTokenBase64:
        rotationContext.currentCpaSelection.selectedCpaTokenBase64 ||
        prevState.selectedCpaTokenBase64 ||
        "",
      vpsUrl: rotationContext.currentCpaSelection.vpsUrl || prevState.vpsUrl,
      vpsPassword:
        rotationContext.currentCpaSelection.vpsPassword || prevState.vpsPassword,
      customPassword: prevState.customPassword,
      autoRunSkipFailures: prevState.autoRunSkipFailures,
      autoRotateCpa: prevState.autoRotateCpa,
      runCountPerCpa: prevState.runCountPerCpa,
      cfDomainRotationMode: prevState.cfDomainRotationMode,
      mailProvider: prevState.mailProvider,
      selectedCfTempMailDomain:
        rotationContext.currentCfDomain || prevState.selectedCfTempMailDomain,
      inbucketHost: prevState.inbucketHost,
      inbucketMailbox: prevState.inbucketMailbox,
      verificationCodeDelaySeconds: prevState.verificationCodeDelaySeconds,
      autoRunning: true,
      ...(forceFreshTabsNextRun
        ? { tabRegistry: buildRetryTabRegistry(prevState.tabRegistry || {}) }
        : {}),
    };
    await resetState();
    await setState(keepSettings);
    chrome.runtime.sendMessage({ type: "AUTO_RUN_RESET" }).catch(() => {});
    await sleepWithStop(500);

    if (forceFreshTabsNextRun) {
      await addLog(
        `兜底模式：上一轮已放弃，当前开始第 ${attemptRuns} 次尝试，将使用新线程继续补足第 ${targetRun}/${autoRunTotalRuns} 轮。`,
        "warn",
      );
      forceFreshTabsNextRun = false;
    }

    const status = (phase) => ({
      type: "AUTO_RUN_STATUS",
      payload: {
        phase,
        currentRun: targetRun,
        totalRuns: autoRunTotalRuns,
        attemptRun: attemptRuns,
      },
    });

    await addLog(
      `=== 目标 ${targetRun}/${autoRunTotalRuns} 轮：第 ${attemptRuns} 次尝试，阶段 1，获取 OAuth 链接并打开注册页 ===`,
      "info",
    );

    try {
      throwIfStopped();
      chrome.runtime.sendMessage(status("running")).catch(() => {});

      await executeStepAndWait(1, 2000);
      await executeStepAndWait(2, 2000);

      let emailReady = false;
      try {
        const emailResult = await fetchEmailForProvider(await getState(), {
          generateNew: true,
        });
        await addLog(
          `=== 目标 ${targetRun}/${autoRunTotalRuns} 轮：邮箱已就绪：${emailResult.email}（第 ${attemptRuns} 次尝试）===`,
          "ok",
        );
        emailReady = true;
      } catch (err) {
        await addLog(`自动准备邮箱失败：${err.message}`, "warn");
      }

      if (!emailReady && !isCfTempMailProvider(await getState())) {
        await addLog(
          `=== 目标 ${targetRun}/${autoRunTotalRuns} 轮已暂停：请先获取 Duck 邮箱或手动粘贴邮箱，然后继续 ===`,
          "warn",
        );
        chrome.runtime.sendMessage(status("waiting_email")).catch(() => {});

        await waitForResume();

        const resumedState = await getState();
        if (!resumedState.email) {
          throw new Error("无法继续：当前没有邮箱地址。");
        }
      }

      await addLog(
        `=== 目标 ${targetRun}/${autoRunTotalRuns} 轮：阶段 2，注册、验证、登录并完成授权（第 ${attemptRuns} 次尝试）===`,
        "info",
      );
      chrome.runtime.sendMessage(status("running")).catch(() => {});

      const signupTabId = await getTabId("signup-page");
      if (signupTabId) {
        await chrome.tabs.update(signupTabId, { active: true });
      }

      await executeStepAndWait(3, 3000);
      await executeStepAndWait(4, 2000);
      await executeStepAndWait(5, 3000);
      await executeStepAndWait(6, 3000);
      const authFlowState = await getState();
      if (authFlowState.stepStatuses?.[7] !== "completed") {
        await executeStepAndWait(7, 2000);
      }
      await executeStepAndWait(8, 2000);
      await executeStepAndWait(9, 1000);

      successfulRuns += 1;
      autoRunCurrentRun = successfulRuns;
      await advanceAutoRunRotationAfterSuccess(rotationContext, successfulRuns);
      await addLog(
        `=== 目标 ${successfulRuns}/${autoRunTotalRuns} 轮已完成（第 ${attemptRuns} 次尝试成功）===`,
        "ok",
      );
      continue;
    } catch (err) {
      if (isStopError(err)) {
        await addLog(
          `目标 ${targetRun}/${autoRunTotalRuns} 轮已被用户停止`,
          "warn",
        );
        chrome.runtime.sendMessage(status("stopped")).catch(() => {});
        break;
      }

      if (!autoRunSkipFailures) {
        await addLog(
          `目标 ${targetRun}/${autoRunTotalRuns} 轮失败：${err.message}`,
          "error",
        );
        chrome.runtime.sendMessage(status("stopped")).catch(() => {});
        break;
      }

      await addLog(
        `目标 ${targetRun}/${autoRunTotalRuns} 轮的第 ${attemptRuns} 次尝试失败：${err.message}`,
        "error",
      );
      await addLog(
        "兜底开关已开启：将放弃当前线程，重新开一轮继续补足目标次数。",
        "warn",
      );
      cancelPendingCommands("当前尝试已放弃。");
      await broadcastStopToContentScripts();
      chrome.runtime.sendMessage(status("retrying")).catch(() => {});
      forceFreshTabsNextRun = true;
    }
  }

  if (
    !stopRequested &&
    autoRunSkipFailures &&
    successfulRuns < autoRunTotalRuns &&
    attemptRuns >= maxAttempts
  ) {
    await addLog(
      `已达到安全重试上限（${attemptRuns} 次尝试），当前仅完成 ${successfulRuns}/${autoRunTotalRuns} 轮。`,
      "error",
    );
    chrome.runtime
      .sendMessage({
        type: "AUTO_RUN_STATUS",
        payload: {
          phase: "stopped",
          currentRun: successfulRuns,
          totalRuns: autoRunTotalRuns,
          attemptRun: attemptRuns,
        },
      })
      .catch(() => {});
  } else if (stopRequested) {
    await addLog(
      `=== 已停止，完成 ${successfulRuns}/${autoRunTotalRuns} 轮，共尝试 ${attemptRuns} 次 ===`,
      "warn",
    );
    chrome.runtime
      .sendMessage({
        type: "AUTO_RUN_STATUS",
        payload: {
          phase: "stopped",
          currentRun: successfulRuns,
          totalRuns: autoRunTotalRuns,
          attemptRun: attemptRuns,
        },
      })
      .catch(() => {});
  } else if (successfulRuns >= autoRunTotalRuns) {
    await addLog(
      `=== 全部 ${autoRunTotalRuns} 轮均已成功完成，共尝试 ${attemptRuns} 次 ===`,
      "ok",
    );
    chrome.runtime
      .sendMessage({
        type: "AUTO_RUN_STATUS",
        payload: {
          phase: "complete",
          currentRun: successfulRuns,
          totalRuns: autoRunTotalRuns,
          attemptRun: attemptRuns,
        },
      })
      .catch(() => {});
  } else {
    await addLog(
      `=== 已停止，完成 ${successfulRuns}/${autoRunTotalRuns} 轮，共尝试 ${attemptRuns} 次 ===`,
      "warn",
    );
    chrome.runtime
      .sendMessage({
        type: "AUTO_RUN_STATUS",
        payload: {
          phase: "stopped",
          currentRun: successfulRuns,
          totalRuns: autoRunTotalRuns,
          attemptRun: attemptRuns,
        },
      })
      .catch(() => {});
  }
  autoRunActive = false;
  await setState({ autoRunning: false });
  clearStopRequest();
}

function waitForResume() {
  return new Promise((resolve, reject) => {
    throwIfStopped();
    resumeWaiter = { resolve, reject };
  });
}

async function resumeAutoRun() {
  throwIfStopped();
  const state = await getState();
  if (!state.email) {
    await addLog("无法继续：当前没有邮箱地址，请先在侧边栏填写邮箱。", "error");
    return;
  }
  if (resumeWaiter) {
    resumeWaiter.resolve();
    resumeWaiter = null;
  }
}

// ============================================================
// Step 1: Get OAuth Link (via vps-panel.js)
// ============================================================

async function executeStep1(state) {
  if (!state.vpsUrl) {
    throw new Error("尚未选择 CPA 地址，请先在侧边栏下拉选择。");
  }
  const resolvedVpsUrl = resolveVpsOAuthManagementUrl(state.vpsUrl);
  await addLog("步骤 1：正在打开 CPA 面板...");
  await openFreshTrackedTab("vps-panel", resolvedVpsUrl, {
    inject: ["content/utils.js", "content/vps-panel.js"],
  });

  await sendToContentScript("vps-panel", {
    type: "EXECUTE_STEP",
    step: 1,
    source: "background",
    payload: { vpsPassword: state.vpsPassword, vpsUrl: resolvedVpsUrl },
  });
}

// ============================================================
// Step 2: Open Signup Page (Background opens tab, signup-page.js clicks Register)
// ============================================================

async function executeStep2(state) {
  if (!state.oauthUrl) {
    throw new Error("缺少 OAuth 链接，请先完成步骤 1。");
  }
  await addLog("步骤 2：正在打开认证链接...");
  await openFreshTrackedTab("signup-page", state.oauthUrl);

  await sendToContentScript("signup-page", {
    type: "EXECUTE_STEP",
    step: 2,
    source: "background",
    payload: {},
  });
}

// ============================================================
// Step 3: Fill Email & Password (via signup-page.js)
// ============================================================

async function executeStep3(state) {
  const effectiveState = await ensureCfTempMailEmailForStep3(state);
  if (!effectiveState.email) {
    throw new Error("缺少邮箱地址，请先在侧边栏粘贴邮箱。");
  }

  const password = effectiveState.customPassword || generatePassword();
  await setPasswordState(password);

  // Save account record
  const accounts = effectiveState.accounts || [];
  accounts.push({
    email: effectiveState.email,
    password,
    createdAt: new Date().toISOString(),
  });
  await setState({ accounts });

  await addLog(
    `步骤 3：正在填写邮箱 ${effectiveState.email}，密码为${effectiveState.customPassword ? "自定义" : "自动生成"}（${password.length} 位）`,
  );
  await sendToContentScript("signup-page", {
    type: "EXECUTE_STEP",
    step: 3,
    source: "background",
    payload: { email: effectiveState.email, password },
  });
}

// ============================================================
// Step 4: Get Signup Verification Code (qq-mail.js polls, then fills in signup-page.js)
// ============================================================

async function getMailConfig(state) {
  const provider = state.mailProvider || "qq";
  if (provider === "cf-tempmail") {
    const config = await loadCfTempMailConfigFromConfig();
    const selectedDomain = getSelectedCfTempMailDomain(state, config.emailDomains);
    if (!selectedDomain) {
      return { error: "cf-tempmail 没有可用后缀，请检查外部配置。" };
    }
    if (!state.cfTempMailAddress || !state.cfTempMailJwt) {
      return { error: "cf-tempmail 邮箱尚未创建，请先执行步骤 3 或点击创建。" };
    }
    return {
      mode: "api",
      source: "cf-tempmail-api",
      label: `cf-tempmail（${state.cfTempMailAddress}）`,
      apiOrigin: config.apiOrigin,
      jwt: state.cfTempMailJwt,
      address: state.cfTempMailAddress,
      addressId: state.cfTempMailAddressId,
    };
  }
  if (provider === "163") {
    return {
      source: "mail-163",
      url: "https://mail.163.com/js6/main.jsp?df=mail163_letter#module=mbox.ListModule%7C%7B%22fid%22%3A1%2C%22order%22%3A%22date%22%2C%22desc%22%3Atrue%7D",
      label: "163 邮箱",
    };
  }
  if (provider === "inbucket") {
    const host = normalizeInbucketOrigin(state.inbucketHost);
    const mailbox = (state.inbucketMailbox || "").trim();
    if (!host) {
      return { error: "Inbucket 主机地址为空或无效。" };
    }
    if (!mailbox) {
      return { error: "Inbucket 邮箱名称为空。" };
    }
    return {
      source: "inbucket-mail",
      url: `${host}/m/${encodeURIComponent(mailbox)}/`,
      label: `Inbucket 邮箱（${mailbox}）`,
      navigateOnReuse: true,
      inject: ["content/utils.js", "content/inbucket-mail.js"],
      injectSource: "inbucket-mail",
    };
  }
  return {
    source: "qq-mail",
    url: "https://wx.mail.qq.com/",
    label: "QQ 邮箱",
  };
}

function normalizeInbucketOrigin(rawValue) {
  return normalizeExternalServiceOrigin(rawValue);
}

function getVerificationCodeStateKey(step) {
  return step === 4 ? "lastSignupCode" : "lastLoginCode";
}

function getVerificationCodeLabel(step) {
  return step === 4 ? "注册" : "登录";
}

/**
 * formatTimestampForLog 格式化时间戳日志
 *
 * 参数:
 *   - timestamp number: 毫秒时间戳
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 统一验证码等待日志中的时间展示。
 */
function formatTimestampForLog(timestamp) {
  const value = Number(timestamp);
  if (!Number.isFinite(value) || value <= 0) return "未知时间";

  const date = new Date(value);
  const yyyy = date.getFullYear();
  const MM = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${yyyy}-${MM}-${dd} ${hh}:${mm}:${ss}`;
}

function getVerificationDelayMs(state = {}) {
  const seconds = Number(state.verificationCodeDelaySeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return DEFAULT_VERIFICATION_CODE_DELAY_MS;
  }
  return Math.round(seconds * 1000);
}

function getVerificationResendBeforePollingEnabled(state = {}) {
  return Boolean(state.enableVerificationResendBeforePolling);
}

/**
 * Returns the mail polling strategy for each verification step.
 * @param {number} step
 * @returns {{ maxAttempts: number, intervalMs: number, fallbackAfterAttempts: number, resendBeforeFirstPoll: boolean, preResendDelayMs: number, postResendDelayMs: number }}
 */
function getVerificationPollTiming(step, state = {}) {
  const verificationDelayMs = getVerificationDelayMs(state);
  if (step === 4) {
    return {
      maxAttempts: 5,
      intervalMs: 1500,
      fallbackAfterAttempts: 3,
      resendBeforeFirstPoll: getVerificationResendBeforePollingEnabled(state),
      preResendDelayMs: verificationDelayMs,
      postResendDelayMs: verificationDelayMs,
    };
  }

  return {
    maxAttempts: 25,
    intervalMs: 1500,
    fallbackAfterAttempts: 24,
    resendBeforeFirstPoll: getVerificationResendBeforePollingEnabled(state),
    preResendDelayMs: verificationDelayMs,
    postResendDelayMs: verificationDelayMs,
  };
}

/**
 * waitBeforePollingVerificationCode 记录验证码等待窗口并等待
 *
 * 参数:
 *   - step number: 当前验证码步骤
 *   - requestedAt number: 最近一次请求验证码的时间
 *   - waitMs number: 等待时长
 *   - logPrefix string: 日志前缀
 *   - nextActionText string: 等待结束后的动作说明
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 在轮询邮箱前记录等待信息，便于排查验证码调度。
 */
async function waitBeforePollingVerificationCode(
  step,
  requestedAt,
  waitMs,
  logPrefix,
  nextActionText = "开始轮询邮箱",
) {
  throwIfVerificationManuallyContinued(step);
  const normalizedRequestedAt = Number(requestedAt || Date.now());
  const normalizedWaitMs = Number(waitMs || 0);
  if (normalizedWaitMs <= 0) {
    await addLog(
      `步骤 ${step}：${logPrefix}。验证码请求时间 ${formatTimestampForLog(normalizedRequestedAt)}，当前立即执行：${nextActionText}。`,
      "info",
    );
    return normalizedRequestedAt;
  }

  const earliestPollAt = normalizedRequestedAt + normalizedWaitMs;
  await addLog(
    `步骤 ${step}：${logPrefix}。验证码请求时间 ${formatTimestampForLog(normalizedRequestedAt)}，目标执行时间 ${formatTimestampForLog(earliestPollAt)}，将在 ${Math.ceil(normalizedWaitMs / 1000)} 秒后执行：${nextActionText}。`,
    "info",
  );
  await sleepWithStop(normalizedWaitMs);
  throwIfVerificationManuallyContinued(step);
  await addLog(
    `步骤 ${step}：等待结束，开始执行：${nextActionText}。当前时间 ${formatTimestampForLog(Date.now())}。`,
    "info",
  );
  return normalizedRequestedAt;
}

function getVerificationPollPayload(step, state, overrides = {}) {
  const timing = getVerificationPollTiming(step, state);

  if (step === 4) {
    return {
      filterAfterTimestamp: state.flowStartTime || 0,
      senderFilters: [
        "openai",
        "noreply",
        "verify",
        "auth",
        "duckduckgo",
        "forward",
      ],
      subjectFilters: ["verify", "verification", "code", "楠岃瘉", "confirm"],
      targetEmail: state.email,
      ...timing,
      ...overrides,
    };
  }

  return {
    filterAfterTimestamp: state.lastEmailTimestamp || state.flowStartTime || 0,
    senderFilters: [
      "openai",
      "noreply",
      "verify",
      "auth",
      "chatgpt",
      "duckduckgo",
      "forward",
    ],
    subjectFilters: [
      "verify",
      "verification",
      "code",
      "楠岃瘉",
      "confirm",
      "login",
    ],
    targetEmail: state.email,
    ...timing,
    ...overrides,
  };
}

function getStepCompletionTimeoutMs(step, state = {}) {
  if (!isVerificationManualContinueStep(step)) {
    return DEFAULT_STEP_COMPLETION_TIMEOUT_MS;
  }

  const timing = getVerificationPollTiming(step, state);
  const singleRoundDurationMs =
    timing.postResendDelayMs + timing.maxAttempts * timing.intervalMs;
  const singleAttemptDurationMs =
    (timing.resendBeforeFirstPoll ? timing.preResendDelayMs : 0) +
    singleRoundDurationMs * VERIFICATION_MAX_ROUNDS;
  const verificationTimeoutMs =
    singleAttemptDurationMs * VERIFICATION_MAX_SUBMIT_ATTEMPTS +
    VERIFICATION_STEP_TIMEOUT_BUFFER_MS;

  return Math.max(DEFAULT_STEP_COMPLETION_TIMEOUT_MS, verificationTimeoutMs);
}

async function requestVerificationCodeResend(step, options = {}) {
  throwIfVerificationManuallyContinued(step);
  const waitBeforeResendMs = Number(options.waitBeforeResendMs || 0);
  const requestedAt = Number(options.requestedAt || Date.now());
  const waitLogPrefix = options.waitLogPrefix || "当前准备重新发送验证码";
  const signupTabId = await getTabId("signup-page");
  if (!signupTabId) {
    throw new Error("认证页面标签页已关闭，无法重新请求验证码。");
  }

  await chrome.tabs.update(signupTabId, { active: true });
  await addLog(
    `步骤 ${step}：正在请求新的${getVerificationCodeLabel(step)}验证码...`,
    "warn",
  );

  let result;
  try {
    result = await sendToContentScript("signup-page", {
      type: "RESEND_VERIFICATION_CODE",
      step,
      source: "background",
      payload: {
        waitBeforeResendMs,
        requestedAt,
        waitLogPrefix,
      },
    });
  } catch (err) {
    throw normalizeVerificationStepError(step, err);
  }

  if (result && result.error) {
    throw normalizeVerificationStepError(step, new Error(result.error));
  }
  throwIfVerificationManuallyContinued(step);

  return Number(result?.requestedAt || Date.now());
}

async function pollFreshVerificationCode(
  step,
  state,
  mail,
  pollOverrides = {},
) {
  throwIfVerificationManuallyContinued(step);
  const timing = getVerificationPollTiming(step, state);
  const stateKey = getVerificationCodeStateKey(step);
  const rejectedCodes = new Set();
  if (state[stateKey]) {
    rejectedCodes.add(state[stateKey]);
  }
  for (const code of pollOverrides.excludeCodes || []) {
    if (code) rejectedCodes.add(code);
  }

  let lastError = null;
  let filterAfterTimestamp =
    pollOverrides.filterAfterTimestamp ??
    getVerificationPollPayload(step, state).filterAfterTimestamp;
  const maxRounds = pollOverrides.maxRounds || 3;
  const shouldResendBeforeFirstPoll =
    pollOverrides.resendBeforeFirstPoll ?? timing.resendBeforeFirstPoll;

  for (let round = 1; round <= maxRounds; round++) {
    throwIfVerificationManuallyContinued(step);
    let resentBeforePolling = false;

    if (round === 1 && shouldResendBeforeFirstPoll) {
      const firstPayload = getVerificationPollPayload(
        step,
        state,
        pollOverrides,
      );
      filterAfterTimestamp = await requestVerificationCodeResend(step, {
        waitBeforeResendMs: firstPayload.preResendDelayMs,
        requestedAt: filterAfterTimestamp,
        waitLogPrefix: "首次进入验证码页，当前不会立刻去邮箱",
      });
      resentBeforePolling = true;
    } else if (round > 1) {
      filterAfterTimestamp = await requestVerificationCodeResend(step, {
        waitBeforeResendMs: timing.preResendDelayMs,
        requestedAt: filterAfterTimestamp,
        waitLogPrefix: `第 ${round}/${maxRounds} 轮准备重新发送${getVerificationCodeLabel(step)}验证码`,
      });
      resentBeforePolling = true;
    }

    const payload = getVerificationPollPayload(step, state, {
      ...pollOverrides,
      filterAfterTimestamp,
      excludeCodes: [...rejectedCodes],
    });
    if (round > 1 && resentBeforePolling) {
      payload.initialDelayMs = payload.postResendDelayMs;
      payload.initialDelayRequestedAt = payload.filterAfterTimestamp;
      payload.initialDelayLogPrefix = `第 ${round}/${maxRounds} 轮已重新发送${getVerificationCodeLabel(step)}验证码`;
    } else if (round === 1 && resentBeforePolling) {
      payload.initialDelayMs = payload.postResendDelayMs;
      payload.initialDelayRequestedAt = payload.filterAfterTimestamp;
      payload.initialDelayLogPrefix = `已重新发送${getVerificationCodeLabel(step)}验证码`;
    } else if (round === 1 && !shouldResendBeforeFirstPoll) {
      payload.initialDelayMs = payload.postResendDelayMs;
      payload.initialDelayRequestedAt = payload.filterAfterTimestamp;
      payload.initialDelayLogPrefix = `已请求${getVerificationCodeLabel(step)}验证码，等待邮件送达`;
    }

    try {
      throwIfVerificationManuallyContinued(step);
      await addLog(
        `步骤 ${step}：准备开始第 ${round}/${maxRounds} 轮邮箱检查，验证码请求时间按 ${formatTimestampForLog(filterAfterTimestamp)} 处理。`,
        "info",
      );
      let result;
      if (mail.mode === "api") {
        try {
          result = await pollCfTempMailInbox(mail, { ...payload, step });
        } catch (err) {
          throw normalizeVerificationStepError(step, err);
        }
      } else {
        try {
          result = await sendToContentScript(mail.source, {
            type: "POLL_EMAIL",
            step,
            source: "background",
            payload,
          });
        } catch (err) {
          throw normalizeVerificationStepError(step, err);
        }
      }

      if (result && result.error) {
        throw normalizeVerificationStepError(step, new Error(result.error));
      }
      throwIfVerificationManuallyContinued(step);

      if (!result || !result.code) {
        throw new Error(`步骤 ${step}：邮箱轮询结束，但未获取到验证码。`);
      }

      if (rejectedCodes.has(result.code)) {
        throw new Error(
          `步骤 ${step}：再次收到了相同的${getVerificationCodeLabel(step)}验证码：${result.code}`,
        );
      }

      return {
        ...result,
        requestedAt: payload.filterAfterTimestamp,
      };
    } catch (err) {
      const normalizedError = normalizeVerificationStepError(step, err);
      if (isManualContinueError(normalizedError)) {
        throw normalizedError;
      }

      lastError = normalizedError;
      await addLog(`步骤 ${step}：${normalizedError.message}`, "warn");
      if (round < maxRounds) {
        await addLog(
          `步骤 ${step}：将重新发送验证码后重试（${round + 1}/${maxRounds}）...`,
          "warn",
        );
      }
    }
  }

  throw (
    lastError ||
    new Error(
      `步骤 ${step}：无法获取新的${getVerificationCodeLabel(step)}验证码。`,
    )
  );
}

async function submitVerificationCode(step, code) {
  throwIfVerificationManuallyContinued(step);
  const signupTabId = await getTabId("signup-page");
  if (!signupTabId) {
    throw new Error("认证页面标签页已关闭，无法填写验证码。");
  }

  await chrome.tabs.update(signupTabId, { active: true });
  let result;
  try {
    result = await sendToContentScript("signup-page", {
      type: "FILL_CODE",
      step,
      source: "background",
      payload: { code },
    });
  } catch (err) {
    throw normalizeVerificationStepError(step, err);
  }

  if (result && result.error) {
    throw normalizeVerificationStepError(step, new Error(result.error));
  }
  throwIfVerificationManuallyContinued(step);

  return result || {};
}

async function resolveVerificationStep(step, state, mail) {
  throwIfVerificationManuallyContinued(step);
  const timing = getVerificationPollTiming(step, state);
  const stateKey = getVerificationCodeStateKey(step);
  const rejectedCodes = new Set();
  if (state[stateKey]) {
    rejectedCodes.add(state[stateKey]);
  }

  let nextFilterAfterTimestamp = Date.now();
  let resendBeforeFirstPoll = timing.resendBeforeFirstPoll;
  const maxSubmitAttempts = 3;

  for (let attempt = 1; attempt <= maxSubmitAttempts; attempt++) {
    throwIfVerificationManuallyContinued(step);
    const result = await pollFreshVerificationCode(step, state, mail, {
      excludeCodes: [...rejectedCodes],
      filterAfterTimestamp: nextFilterAfterTimestamp ?? undefined,
      resendBeforeFirstPoll,
    });

    throwIfVerificationManuallyContinued(step);
    await addLog(
      `步骤 ${step}：已获取${getVerificationCodeLabel(step)}验证码：${result.code}`,
    );
    const submitResult = await submitVerificationCode(step, result.code);
    throwIfVerificationManuallyContinued(step);

    if (submitResult.invalidCode) {
      rejectedCodes.add(result.code);
      await addLog(
        `步骤 ${step}：验证码被页面拒绝：${submitResult.errorText || result.code}`,
        "warn",
      );

      if (attempt >= maxSubmitAttempts) {
        throw new Error(
          `步骤 ${step}：验证码连续失败，已达到 ${maxSubmitAttempts} 次重试上限。`,
        );
      }

      nextFilterAfterTimestamp = await requestVerificationCodeResend(step, {
        waitBeforeResendMs: timing.preResendDelayMs,
        requestedAt: result.requestedAt || nextFilterAfterTimestamp,
        waitLogPrefix: "提交失败后等待冷却，重新发送验证码",
      });
      resendBeforeFirstPoll = false;
      await addLog(
        `步骤 ${step}：提交失败后已请求新验证码（${attempt + 1}/${maxSubmitAttempts}）...`,
        "warn",
      );
      continue;
    }

    throwIfVerificationManuallyContinued(step);
    await setState({
      lastEmailTimestamp: result.emailTimestamp,
      [stateKey]: result.code,
    });

    throwIfVerificationManuallyContinued(step);
    await completeStepFromBackground(step, {
      emailTimestamp: result.emailTimestamp,
      code: result.code,
    });
    return;
  }
}

async function executeStep4(state) {
  const mail = await getMailConfig(state);
  if (mail.error) throw new Error(mail.error);
  await addLog(`步骤 4：正在打开${mail.label}...`);

  if (mail.mode !== "api") {
    // For mail tabs, only create if not alive — don't navigate (preserves login session)
    const alive = await isTabAlive(mail.source);
    if (alive) {
      if (mail.navigateOnReuse) {
        await reuseOrCreateTab(mail.source, mail.url, {
          inject: mail.inject,
          injectSource: mail.injectSource,
        });
      } else {
        const tabId = await getTabId(mail.source);
        await chrome.tabs.update(tabId, { active: true });
      }
    } else {
      await reuseOrCreateTab(mail.source, mail.url, {
        inject: mail.inject,
        injectSource: mail.injectSource,
      });
    }
  }

  await resolveVerificationStep(4, state, mail);
  return;
}

// ============================================================
// Step 5: Fill Name & Birthday (via signup-page.js)
// ============================================================

async function executeStep5(state) {
  const { firstName, lastName } = generateRandomName();
  const { year, month, day } = generateRandomBirthday();

  await addLog(
    `步骤 5：已生成姓名 ${firstName} ${lastName}，生日 ${year}-${month}-${day}`,
  );

  await sendToContentScript("signup-page", {
    type: "EXECUTE_STEP",
    step: 5,
    source: "background",
    payload: { firstName, lastName, year, month, day },
  });
}

// ============================================================
// Step 6: Login ChatGPT (Background opens tab, chatgpt.js handles login)
// ============================================================

async function executeStep6(state) {
  if (!state.oauthUrl) {
    throw new Error("缺少 OAuth 链接，请先完成步骤 1。");
  }
  if (!state.email) {
    throw new Error("缺少邮箱地址，请先完成步骤 3。");
  }

  const authState = await getSignupPageAuthState();
  if (authState.step8Ready) {
    await completeDirectConsentSkipSteps(state, authState, [6, 7]);
    return;
  }

  await addLog("步骤 6：正在打开用于登录的 OAuth 链接...");
  // Always open a fresh auth tab to avoid carrying stale OpenAI state across runs.
  await openFreshTrackedTab("signup-page", state.oauthUrl);

  // signup-page.js will inject (same auth.openai.com domain) and handle login
  await sendToContentScript("signup-page", {
    type: "EXECUTE_STEP",
    step: 6,
    source: "background",
    payload: { email: state.email, password: state.password },
  });
}

// ============================================================
// Step 7: Get Login Verification Code (qq-mail.js polls, then fills in chatgpt.js)
// ============================================================

async function executeStep7(state) {
  const authState = await getSignupPageAuthState();
  if (authState.step8Ready) {
    await completeDirectConsentSkipSteps(state, authState, [6, 7]);
    return;
  }

  const mail = await getMailConfig(state);
  if (mail.error) throw new Error(mail.error);
  const authTabId = await getTabId("signup-page");

  if (authTabId) {
    await chrome.tabs.update(authTabId, { active: true });
  } else {
    if (!state.oauthUrl) {
      throw new Error("缺少 OAuth 链接，请先完成步骤 1。");
    }
    await reuseOrCreateTab("signup-page", state.oauthUrl);
  }

  await addLog("步骤 7：正在准备认证页，必要时切换到一次性验证码登录...");
  const prepareResult = await sendToContentScript("signup-page", {
    type: "PREPARE_LOGIN_CODE",
    step: 7,
    source: "background",
    payload: {},
  });

  if (prepareResult && prepareResult.error) {
    throw new Error(prepareResult.error);
  }

  await addLog(`步骤 7：正在打开${mail.label}...`);

  if (mail.mode !== "api") {
    const alive = await isTabAlive(mail.source);
    if (alive) {
      if (mail.navigateOnReuse) {
        await reuseOrCreateTab(mail.source, mail.url, {
          inject: mail.inject,
          injectSource: mail.injectSource,
        });
      } else {
        const tabId = await getTabId(mail.source);
        await chrome.tabs.update(tabId, { active: true });
      }
    } else {
      await reuseOrCreateTab(mail.source, mail.url, {
        inject: mail.inject,
        injectSource: mail.injectSource,
      });
    }
  }

  await resolveVerificationStep(7, state, mail);
  return;
}

/**
 * broadcastVerificationStop 只中止验证码相关内容脚本，不触发全局停止
 *
 * 参数:
 *   - step number: 当前验证码步骤
 *   - mailSource string: 当前邮箱来源脚本标识
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 为手动继续场景单独中断验证码脚本，避免误伤整条流程。
 */
async function broadcastVerificationStop(step, mailSource) {
  const sources = new Set(["signup-page"]);
  if (mailSource) {
    sources.add(mailSource);
  }

  for (const source of sources) {
    const tabId = await getTabId(source);
    if (!tabId) continue;

    try {
      await chrome.tabs.sendMessage(tabId, {
        type: "STOP_FLOW",
        step,
        source: "background",
        payload: { reason: "manual-continue" },
      });
    } catch {}
  }
}

/**
 * handleManualContinueStep 处理验证码步骤的手动继续
 *
 * 参数:
 *   - step number: 当前验证码步骤
 *
 * 元数据:
 *   - 作者: VitaHuang
 *   - 创建时间: 2026-04-07
 *   - 更新时间: 2026-04-07
 *   - 更新内容: 支持步骤 4/7 在用户手动输对验证码后跳过自动收码并继续。
 */
async function handleManualContinueStep(step) {
  const nextStep = getManualContinueNextStep(step);
  const state = await getState();
  const currentStatus = state.stepStatuses?.[step] || "pending";
  const stepWasRunning = currentStatus === "running";
  const autoModeActive = autoRunActive;
  const abortWaitPromise =
    stepWasRunning && !autoModeActive
      ? waitForVerificationManualContinueAbort(step)
      : null;
  const manualContinueError = createManualContinueError(step);
  const mail = await getMailConfig(state);

  markVerificationManualContinue(step);
  await addLog(
    `步骤 ${step}：用户已手动完成验证码，已跳过自动收码并继续后续步骤。`,
    "warn",
  );
  await completeStepFromBackground(step, {
    manualContinue: true,
    continuedStep: nextStep,
  });

  cancelPendingCommands(manualContinueError.message);
  await cancelPendingSleeps(manualContinueError.message);
  await broadcastVerificationStop(step, mail.error ? null : mail.source);

  if (!stepWasRunning) {
    clearVerificationManualContinue(step);
  }

  if (!autoModeActive) {
    if (abortWaitPromise) {
      await abortWaitPromise;
    }
    continueFlowFromStep(nextStep).catch((err) => {
      if (isStopError(err) || isManualContinueError(err)) return;
      console.error(
        LOG_PREFIX,
        `Manual continue follow-up step ${nextStep} failed:`,
        err,
      );
    });
  }

  return { ok: true, continuedStep: nextStep };
}

// ============================================================
// Step 8: Complete OAuth (auto click + localhost listener)
// ============================================================

let webNavListener = null;

async function executeStep8(state, options = {}) {
  if (!state.oauthUrl) {
    throw new Error("缺少 OAuth 链接，请先完成步骤 1。");
  }
  const loginRecoveryCount = Number(options.loginRecoveryCount || 0);

  await addLog("步骤 8：正在监听 localhost 回调地址...");

  // Register webNavigation listener (scoped to this step)
  return new Promise((resolve, reject) => {
    let resolved = false;
    let resolveCaptureWait = null;
    const captureWait = new Promise((resolveCapture) => {
      resolveCaptureWait = resolveCapture;
    });

    const cleanupListener = () => {
      if (webNavListener) {
        chrome.webNavigation.onBeforeNavigate.removeListener(webNavListener);
        webNavListener = null;
      }
    };

    const timeout = setTimeout(() => {
      cleanupListener();
      reject(
        new Error(
          "120 秒内未捕获到 localhost 回调跳转，步骤 8 的点击可能被拦截了。",
        ),
      );
    }, 120000);

    webNavListener = (details) => {
      if (details.url.startsWith("http://localhost")) {
        console.log(LOG_PREFIX, `Captured localhost redirect: ${details.url}`);
        resolved = true;
        cleanupListener();
        clearTimeout(timeout);
        if (resolveCaptureWait) resolveCaptureWait(details.url);

        setState({ localhostUrl: details.url }).then(() => {
          addLog(`步骤 8：已捕获 localhost 地址：${details.url}`, "ok");
          setStepStatus(8, "completed");
          notifyStepComplete(8, { localhostUrl: details.url });
          broadcastDataUpdate({ localhostUrl: details.url });
          resolve();
        });
      }
    };

    chrome.webNavigation.onBeforeNavigate.addListener(webNavListener);

    // After step 7, the auth page shows a consent screen ("使用 ChatGPT 登录到 Codex")
    // with a "继续" button. Prefer the in-page click path first and only use
    // the debugger as a fallback when the content script could not click it.
    (async () => {
      try {
        const requestStep8Click = async () => {
          const result = await sendToContentScript("signup-page", {
            type: "STEP8_FIND_AND_CLICK",
            source: "background",
            payload: {},
          });

          if (result?.error) {
            throw new Error(result.error);
          }

          return result || {};
        };

        let signupTabId = await getTabId("signup-page");
        if (signupTabId) {
          await chrome.tabs.update(signupTabId, { active: true });
          await addLog("步骤 8：已切回认证页，正在准备授权确认点击...");
        } else {
          signupTabId = await reuseOrCreateTab("signup-page", state.oauthUrl);
          await addLog("步骤 8：已重新打开认证页，正在准备授权确认点击...");
        }

        let clickResult = await requestStep8Click();

        if (clickResult?.addPhonePage) {
          await addLog(
            `步骤 8：检测到当前仍停在手机号页面（${clickResult.url || "未知地址"}），将关闭旧认证页并重新打开 OAuth 链接重试...`,
            "warn",
          );
          signupTabId = await openFreshTrackedTab(
            "signup-page",
            state.oauthUrl,
          );
          await addLog("步骤 8：已重新打开 OAuth 链接，正在重新检测授权页...");

          if (resolved) {
            return;
          }

          clickResult = await requestStep8Click();
          if (clickResult?.addPhonePage) {
            throw new Error(
              `重新打开 OAuth 链接后仍停在手机号页面，无法继续授权。URL: ${clickResult.url || "未知地址"}`,
            );
          }
        }

        if (clickResult?.loginPage) {
          if (loginRecoveryCount >= 1) {
            throw new Error(
              `重新登录后仍停在登录页，无法继续授权。URL: ${clickResult.url || "未知地址"}`,
            );
          }

          await addLog(
            `步骤 8：检测到当前回到了登录页（${clickResult.url || "未知地址"}），将从步骤 6 重新执行登录流程...`,
            "warn",
          );
          clearTimeout(timeout);
          cleanupListener();

          await executeStepAndWait(6, getStepDelayAfter(6));
          await executeStepAndWait(7, getStepDelayAfter(7));

          const latestState = await getState();
          await executeStep8(latestState, {
            loginRecoveryCount: loginRecoveryCount + 1,
          });
          resolve();
          return;
        }

        if (!resolved && clickResult?.clicked) {
          await addLog(
            "步骤 8：页面内点击“继续”已触发，正在等待 localhost 跳转...",
          );
        } else if (!resolved) {
          await clickWithDebugger(signupTabId, clickResult?.rect);
          await addLog("步骤 8：已发送调试器点击，正在等待跳转...");
        }
      } catch (err) {
        clearTimeout(timeout);
        cleanupListener();
        reject(err);
      }
    })();
  });
}

// ============================================================
// Step 9: CPA Verify (via vps-panel.js)
// ============================================================

async function executeStep9(state) {
  if (!state.localhostUrl) {
    throw new Error("缺少 localhost 回调地址，请先完成步骤 8。");
  }
  if (!state.vpsUrl) {
    throw new Error("尚未选择 CPA 地址，请先在侧边栏下拉选择。");
  }
  const resolvedVpsUrl = resolveVpsOAuthManagementUrl(state.vpsUrl);

  await addLog("步骤 9：正在打开 CPA 面板...");
  await reuseOrCreateTab("vps-panel", resolvedVpsUrl, {
    inject: ["content/utils.js", "content/vps-panel.js"],
  });

  await addLog("步骤 9：正在填写回调地址...");
  await sendToContentScript("vps-panel", {
    type: "EXECUTE_STEP",
    step: 9,
    source: "background",
    payload: {
      localhostUrl: state.localhostUrl,
      vpsPassword: state.vpsPassword,
      vpsUrl: resolvedVpsUrl,
    },
  });
}

// ============================================================
// Open Side Panel on extension icon click
// ============================================================

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
