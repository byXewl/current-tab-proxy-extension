// 架构说明：弹窗脚本负责代理列表 CRUD 表单交互，所有持久化和代理切换都交给后台服务。
// 功能说明：用户可选择已保存代理，并把选中的代理绑定到当前活动标签页。

const elements = {
  proxySelect: document.getElementById("proxySelect"),
  name: document.getElementById("name"),
  scheme: document.getElementById("scheme"),
  host: document.getElementById("host"),
  port: document.getElementById("port"),
  bypassList: document.getElementById("bypassList"),
  createButton: document.getElementById("createButton"),
  saveButton: document.getElementById("saveButton"),
  deleteButton: document.getElementById("deleteButton"),
  enableButton: document.getElementById("enableButton"),
  disableButton: document.getElementById("disableButton"),
  statusText: document.getElementById("statusText"),
  statusDot: document.getElementById("statusDot"),
  message: document.getElementById("message")
};

let currentState = null;

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!response?.ok) {
        reject(new Error(response?.error || "操作失败"));
        return;
      }
      resolve(response.data);
    });
  });
}

function readFormProxy() {
  return {
    name: elements.name.value.trim(),
    scheme: elements.scheme.value,
    host: elements.host.value.trim(),
    port: Number(elements.port.value),
    bypassList: elements.bypassList.value.trim()
  };
}

function fillForm(proxy = {}) {
  elements.name.value = proxy.name || "";
  elements.scheme.value = proxy.scheme || "http";
  elements.host.value = proxy.host || "127.0.0.1";
  elements.port.value = proxy.port || 7890;
  elements.bypassList.value = proxy.bypassList || "localhost,127.0.0.1,<local>";
}

function getSelectedProxy() {
  const selectedId = elements.proxySelect.value || currentState?.selectedProxyId;
  return currentState?.proxies?.find((proxy) => proxy.id === selectedId) || null;
}

function setBusy(isBusy) {
  [
    elements.proxySelect,
    elements.createButton,
    elements.saveButton,
    elements.deleteButton,
    elements.enableButton,
    elements.disableButton
  ].forEach((element) => {
    element.disabled = isBusy;
  });

  if (!isBusy && currentState?.proxies?.length <= 1) {
    elements.deleteButton.disabled = true;
  }
}

function setMessage(text, isError = false) {
  elements.message.textContent = text;
  elements.message.classList.toggle("error", isError);
}

function renderProxyOptions(state) {
  elements.proxySelect.textContent = "";
  state.proxies.forEach((proxy) => {
    const option = document.createElement("option");
    option.value = proxy.id;
    option.textContent = `${proxy.name} (${proxy.scheme}://${proxy.host}:${proxy.port})`;
    elements.proxySelect.appendChild(option);
  });
  elements.proxySelect.value = state.selectedProxyId;
}

function renderStatus(state) {
  elements.statusDot.classList.toggle("active", Boolean(state.isCurrentTabTarget));

  if (state.isCurrentTabTarget) {
    const currentProxy = state.proxies.find((proxy) => proxy.id === state.currentTabProxyId);
    elements.statusText.textContent = `当前标签页正在走代理：${currentProxy?.name || "未知代理"}`;
    elements.enableButton.textContent = "更新当前标签页代理";
    elements.disableButton.textContent = "关闭当前页代理";
    return;
  }

  if (state.boundTabCount > 0) {
    elements.statusText.textContent = `当前为直连，已有 ${state.boundTabCount} 个标签页绑定代理`;
    elements.enableButton.textContent = "开启当前标签页代理";
    elements.disableButton.textContent = "关闭当前页代理";
    return;
  }

  elements.statusText.textContent = "当前为直连";
  elements.enableButton.textContent = "开启当前标签页代理";
  elements.disableButton.textContent = "关闭当前页代理";
}

function renderState(state) {
  currentState = state;
  renderProxyOptions(state);
  fillForm(getSelectedProxy());
  renderStatus(state);
  elements.deleteButton.disabled = state.proxies.length <= 1;
}

async function reloadState(message = "") {
  const state = await sendMessage({ type: "GET_STATE" });
  renderState(state);
  setMessage(message);
}

async function runAction(action) {
  setBusy(true);
  try {
    await action();
  } catch (error) {
    setMessage(error.message, true);
  } finally {
    setBusy(false);
  }
}

async function selectProxy() {
  await runAction(async () => {
    const selectedId = elements.proxySelect.value;
    const state = await sendMessage({ type: "SELECT_PROXY", proxyId: selectedId });
    renderState(state);
    setMessage("已选择代理。");
  });
}

async function createProxy() {
  await runAction(async () => {
    const state = await sendMessage({ type: "CREATE_PROXY", proxy: readFormProxy() });
    renderState(state);
    setMessage("已新增代理。");
  });
}

async function saveProxy() {
  await runAction(async () => {
    const selectedProxy = getSelectedProxy();
    if (!selectedProxy) {
      throw new Error("请先选择要修改的代理");
    }
    const state = await sendMessage({
      type: "UPDATE_PROXY",
      proxyId: selectedProxy.id,
      proxy: readFormProxy()
    });
    renderState(state);
    setMessage("已保存修改。");
  });
}

async function deleteProxy() {
  await runAction(async () => {
    const selectedProxy = getSelectedProxy();
    if (!selectedProxy) {
      throw new Error("请先选择要删除的代理");
    }
    const state = await sendMessage({ type: "DELETE_PROXY", proxyId: selectedProxy.id });
    renderState(state);
    setMessage("已删除代理。");
  });
}

async function enableForCurrentTab() {
  await runAction(async () => {
    const selectedProxy = getSelectedProxy();
    if (!selectedProxy) {
      throw new Error("请先选择一个代理");
    }
    const state = await sendMessage({
      type: "ENABLE_CURRENT_TAB",
      proxyId: selectedProxy.id
    });
    renderState(state);
    setMessage("已为当前标签页启用代理；其他已绑定标签页不受影响。");
  });
}

async function disableProxy() {
  await runAction(async () => {
    const state = await sendMessage({ type: "DISABLE" });
    renderState(state);
    setMessage("已关闭当前标签页代理。");
  });
}

elements.proxySelect.addEventListener("change", selectProxy);
elements.createButton.addEventListener("click", createProxy);
elements.saveButton.addEventListener("click", saveProxy);
elements.deleteButton.addEventListener("click", deleteProxy);
elements.enableButton.addEventListener("click", enableForCurrentTab);
elements.disableButton.addEventListener("click", disableProxy);

runAction(() => reloadState());
