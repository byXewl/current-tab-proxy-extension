// 架构说明：MV3 后台服务负责代理配置 CRUD、目标标签页绑定，以及活动标签页变化时的代理切换。
// 功能说明：Chrome 代理能力是浏览器级别配置，本文件通过“前台标签页匹配”尽量实现仅当前标签页走代理。

const STORAGE_KEY = "currentTabProxyState";
const SYNC_KEY = "currentTabProxyProfiles";

const DEFAULT_PROXY = {
  id: "default-local",
  name: "本地 HTTP 代理",
  scheme: "http",
  host: "127.0.0.1",
  port: 7890,
  bypassList: "localhost,127.0.0.1,<local>"
};

const DEFAULT_STATE = {
  enabled: false,
  targetTabId: null,
  selectedProxyId: DEFAULT_PROXY.id,
  activeProxyId: null,
  proxies: [DEFAULT_PROXY],
  lastAppliedMode: "direct"
};

const VALID_SCHEMES = new Set(["http", "https", "socks4", "socks5"]);

function createId() {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `proxy-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizeBypassList(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .join(",");
}

function normalizeProxyInput(input, existing = {}) {
  const scheme = String(input?.scheme || existing.scheme || DEFAULT_PROXY.scheme).toLowerCase();
  const name = String(input?.name || existing.name || "").trim();
  const host = String(input?.host || existing.host || "").trim();
  const port = Number(input?.port || existing.port);
  const bypassList = normalizeBypassList(
    input?.bypassList ?? existing.bypassList ?? DEFAULT_PROXY.bypassList
  );

  if (!name) {
    throw new Error("代理名称不能为空");
  }
  if (!VALID_SCHEMES.has(scheme)) {
    throw new Error("不支持的代理协议");
  }
  if (!host) {
    throw new Error("代理主机不能为空");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("代理端口必须是 1-65535 的整数");
  }

  return {
    id: existing.id || input?.id || createId(),
    name,
    scheme,
    host,
    port,
    bypassList
  };
}

function normalizeState(rawState = {}) {
  const migratedProxy = rawState.proxy
    ? normalizeProxyInput({ name: "已迁移代理", ...rawState.proxy }, { id: DEFAULT_PROXY.id })
    : DEFAULT_PROXY;
  const rawProxies = Array.isArray(rawState.proxies) && rawState.proxies.length > 0
    ? rawState.proxies
    : [migratedProxy];
  const proxies = rawProxies.map((proxy, index) => normalizeProxyInput(proxy, {
    id: proxy.id || (index === 0 ? DEFAULT_PROXY.id : createId())
  }));
  const selectedProxyId = proxies.some((proxy) => proxy.id === rawState.selectedProxyId)
    ? rawState.selectedProxyId
    : proxies[0].id;
  const activeProxyId = proxies.some((proxy) => proxy.id === rawState.activeProxyId)
    ? rawState.activeProxyId
    : null;

  return {
    ...DEFAULT_STATE,
    ...rawState,
    proxies,
    selectedProxyId,
    activeProxyId,
    proxy: undefined
  };
}

async function readState() {
  const [localData, syncData] = await Promise.all([
    chrome.storage.local.get(STORAGE_KEY),
    chrome.storage.sync.get(SYNC_KEY)
  ]);
  const syncProfiles = syncData[SYNC_KEY] || {};
  const rawState = {
    ...(localData[STORAGE_KEY] || {}),
    ...syncProfiles
  };
  const state = normalizeState(rawState);

  if (!localData[STORAGE_KEY] && syncProfiles.proxies) {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
    console.log("[当前标签页代理] 已从同步存储恢复代理配置");
  }

  return state;
}

async function writeState(patch) {
  const current = await readState();
  const next = normalizeState({
    ...current,
    ...patch
  });
  await Promise.all([
    chrome.storage.local.set({ [STORAGE_KEY]: next }),
    chrome.storage.sync.set({
      [SYNC_KEY]: {
        proxies: next.proxies,
        selectedProxyId: next.selectedProxyId
      }
    })
  ]);
  return next;
}

function findProxyOrThrow(state, proxyId) {
  const proxy = state.proxies.find((item) => item.id === proxyId);
  if (!proxy) {
    throw new Error("未找到选中的代理配置");
  }
  return proxy;
}

async function updateBadge(isActive) {
  await chrome.action.setBadgeText({ text: isActive ? "ON" : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
}

function buildPacScript(proxy) {
  const bypassList = normalizeBypassList(proxy.bypassList).split(",").filter(Boolean);
  const pacProtocol = proxy.scheme === "socks5"
    ? "SOCKS5"
    : proxy.scheme === "socks4"
      ? "SOCKS"
      : proxy.scheme === "https"
        ? "HTTPS"
        : "PROXY";
  const proxyRule = `${pacProtocol} ${proxy.host}:${proxy.port}`;

  return `
const bypassList = ${JSON.stringify(bypassList)};
function shExpMatchAny(host, rules) {
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (rule === "<local>" && isPlainHostName(host)) {
      return true;
    }
    if (rule && shExpMatch(host, rule)) {
      return true;
    }
  }
  return false;
}
function FindProxyForURL(url, host) {
  if (shExpMatchAny(host, bypassList)) {
    return "DIRECT";
  }
  return "${proxyRule}; DIRECT";
}
`;
}

async function applyDirect() {
  await chrome.proxy.settings.clear({ scope: "regular" });
  await updateBadge(false);
  await writeState({ lastAppliedMode: "direct" });
  console.log("[当前标签页代理] 已释放代理控制权");
}

async function applyProxy(proxy) {
  await chrome.proxy.settings.set({
    value: {
      mode: "pac_script",
      pacScript: {
        data: buildPacScript(proxy)
      }
    },
    scope: "regular"
  });
  await updateBadge(true);
  await writeState({ lastAppliedMode: "proxy" });
  console.log(`[当前标签页代理] 已启用代理：${proxy.name} ${proxy.host}:${proxy.port}`);
}

async function getActiveTabId(windowId) {
  const query = { active: true };
  if (typeof windowId === "number") {
    query.windowId = windowId;
  } else {
    query.lastFocusedWindow = true;
  }
  const tabs = await chrome.tabs.query(query);
  return tabs[0]?.id ?? null;
}

async function refreshProxyForActiveTab(windowId) {
  const state = await readState();
  if (!state.enabled || !state.targetTabId || !state.activeProxyId) {
    await applyDirect();
    return;
  }

  const activeTabId = await getActiveTabId(windowId);
  if (activeTabId === state.targetTabId) {
    await applyProxy(findProxyOrThrow(state, state.activeProxyId));
    return;
  }

  await applyDirect();
}

async function getPopupState() {
  const state = await readState();
  const activeTabId = await getActiveTabId();
  return {
    ...state,
    isCurrentTabTarget: Boolean(state.enabled && activeTabId === state.targetTabId)
  };
}

async function createProxy(proxyInput) {
  const state = await readState();
  const proxy = normalizeProxyInput(proxyInput);
  return writeState({
    proxies: [...state.proxies, proxy],
    selectedProxyId: proxy.id
  });
}

async function updateProxy(proxyId, proxyInput) {
  const state = await readState();
  const existing = findProxyOrThrow(state, proxyId);
  const updated = normalizeProxyInput(proxyInput, existing);
  const proxies = state.proxies.map((proxy) => proxy.id === proxyId ? updated : proxy);
  const next = await writeState({ proxies, selectedProxyId: updated.id });

  if (next.enabled && next.activeProxyId === updated.id) {
    await refreshProxyForActiveTab();
  }
  return next;
}

async function deleteProxy(proxyId) {
  const state = await readState();
  findProxyOrThrow(state, proxyId);
  const proxies = state.proxies.filter((proxy) => proxy.id !== proxyId);
  if (proxies.length === 0) {
    throw new Error("至少保留一个代理配置");
  }

  const selectedProxyId = state.selectedProxyId === proxyId ? proxies[0].id : state.selectedProxyId;
  const isActiveDeleted = state.activeProxyId === proxyId;
  const next = await writeState({
    proxies,
    selectedProxyId,
    activeProxyId: isActiveDeleted ? null : state.activeProxyId,
    enabled: isActiveDeleted ? false : state.enabled,
    targetTabId: isActiveDeleted ? null : state.targetTabId
  });

  if (isActiveDeleted) {
    await applyDirect();
  }
  return next;
}

async function selectProxy(proxyId) {
  const state = await readState();
  findProxyOrThrow(state, proxyId);
  return writeState({ selectedProxyId: proxyId });
}

async function enableCurrentTab(proxyId) {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const activeTab = tabs[0];
  if (!activeTab?.id) {
    throw new Error("未找到当前活动标签页");
  }

  const state = await readState();
  const selectedProxyId = proxyId || state.selectedProxyId;
  findProxyOrThrow(state, selectedProxyId);
  const nextState = await writeState({
    enabled: true,
    targetTabId: activeTab.id,
    selectedProxyId,
    activeProxyId: selectedProxyId
  });

  await refreshProxyForActiveTab(activeTab.windowId);
  return nextState;
}

async function disableProxy() {
  const state = await writeState({
    enabled: false,
    targetTabId: null,
    activeProxyId: null
  });
  await applyDirect();
  return state;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("proxy-refresh", { periodInMinutes: 1 });
  refreshProxyForActiveTab().catch((error) => {
    console.error("[当前标签页代理] 初始化失败", error);
  });
});

chrome.runtime.onStartup.addListener(() => {
  refreshProxyForActiveTab().catch((error) => {
    console.error("[当前标签页代理] 启动同步失败", error);
  });
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  refreshProxyForActiveTab(activeInfo.windowId).catch((error) => {
    console.error("[当前标签页代理] 标签页切换处理失败", error);
  });
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    applyDirect().catch((error) => {
      console.error("[当前标签页代理] 窗口失焦恢复直连失败", error);
    });
    return;
  }
  refreshProxyForActiveTab(windowId).catch((error) => {
    console.error("[当前标签页代理] 窗口焦点切换处理失败", error);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  readState()
    .then(async (state) => {
      if (state.targetTabId === tabId) {
        await disableProxy();
      }
    })
    .catch((error) => {
      console.error("[当前标签页代理] 标签页关闭处理失败", error);
    });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "proxy-refresh") {
    refreshProxyForActiveTab().catch((error) => {
      console.error("[当前标签页代理] 定时同步失败", error);
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message?.type === "GET_STATE") {
      return getPopupState();
    }
    if (message?.type === "CREATE_PROXY") {
      return createProxy(message.proxy);
    }
    if (message?.type === "UPDATE_PROXY") {
      return updateProxy(message.proxyId, message.proxy);
    }
    if (message?.type === "DELETE_PROXY") {
      return deleteProxy(message.proxyId);
    }
    if (message?.type === "SELECT_PROXY") {
      return selectProxy(message.proxyId);
    }
    if (message?.type === "ENABLE_CURRENT_TAB") {
      return enableCurrentTab(message.proxyId);
    }
    if (message?.type === "DISABLE") {
      return disableProxy();
    }
    throw new Error("未知操作");
  })()
    .then((result) => sendResponse({ ok: true, data: result }))
    .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));

  return true;
});
