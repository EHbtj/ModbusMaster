const functions = [
  ["read_coils", "01 コイル読み出し"],
  ["read_discrete_inputs", "02 離散入力読み出し"],
  ["read_holding_registers", "03 保持レジスタ読み出し"],
  ["read_input_registers", "04 入力レジスタ読み出し"],
  ["write_single_coil", "05 単一コイル書き込み"],
  ["write_single_register", "06 単一レジスタ書き込み"],
  ["write_multiple_coils", "15 複数コイル書き込み"],
  ["write_multiple_registers", "16 複数レジスタ書き込み"],
];

const readFunctions = new Set(functions.slice(0, 4).map(([id]) => id));
const registerReads = new Set(["read_holding_registers", "read_input_registers"]);
const registerFormats = [
  ["uint16", "16ビット 符号なし (DEC)"],
  ["int16", "16ビット 符号付き (DEC)"],
  ["hex16", "16ビット (HEX)"],
  ["uint32", "32ビット 符号なし (DEC)"],
  ["int32", "32ビット 符号付き (DEC)"],
  ["hex32", "32ビット (HEX)"],
  ["float32", "32ビット 浮動小数点"],
];
const registerWordOrders = [["high_first", "上位ワード先行"], ["low_first", "下位ワード先行"]];
const resultFormats = new Map();
let activeConnectionKey = null;
let api = null;
let state = {
  config: { connection: {}, log_interval_sec: 1, log_points: [] },
  connected: false,
  console: [],
  serialPorts: [],
};
let mode = "tcp";
let pollTimer = null;
let pollIntervalMs = null;
let refreshingRuntime = false;
let monitorRevision = 0;
let connectionRevision = 0;
let autoSaveTimer = null;
let isApplyingConfig = false;
let isChangingConnection = false;
let noticeTimer = null;
let currentAddressBase = 0;

const $ = (id) => document.getElementById(id);

function setStatus(text, isError = false) {
  showNotice(text, isError ? "warning" : "info");
}

function showNotice(message, type = "info") {
  const bar = $("notice-bar");
  bar.className = `notice-bar notice-${type}`;
  bar.innerHTML = `
    <i class="fa-solid ${noticeIcon(type)}"></i>
    <span>${escapeHtml(message)}</span>
    <button type="button" id="noticeCloseBtn" class="notice-close" aria-label="閉じる">
      <i class="fa-solid fa-xmark"></i>
    </button>`;
  $("noticeCloseBtn").addEventListener("click", hideNotice);
  clearTimeout(noticeTimer);
  if (type !== "warning" && type !== "error") {
    noticeTimer = setTimeout(hideNotice, 4500);
  }
}

function hideNotice() {
  clearTimeout(noticeTimer);
  $("notice-bar").classList.add("hidden");
}

function noticeIcon(type) {
  if (type === "success") return "fa-circle-check";
  if (type === "warning" || type === "error") return "fa-triangle-exclamation";
  return "fa-circle-info";
}

function updateConnectionSummary(text) {
  $("connectionSummary").textContent = text;
}

function init() {
  $("functionSelect").innerHTML = functions.map(([id, label]) => `<option value="${id}">${label}</option>`).join("");
  document.querySelectorAll(".tab").forEach((button) => {
    button.addEventListener("click", () => {
      setMode(button.dataset.mode);
      scheduleAutoSave();
    });
  });
  document.querySelectorAll("[data-close-settings]").forEach((el) => el.addEventListener("click", closeSettings));
  $("settingsBtn").addEventListener("click", openSettings);
  $("connectBtn").addEventListener("click", () => connect());
  $("connectDemoBtn").addEventListener("click", () => connect(true));
  $("disconnectBtn").addEventListener("click", disconnect);
  $("executeBtn").addEventListener("click", execute);
  $("addPointBtn").addEventListener("click", addPoint);
  $("clearMonitorBtn").addEventListener("click", clearMonitor);
  window.addEventListener("resize", () => renderTrend());
  $("clearConsoleBtn").addEventListener("click", clearConsole);
  $("functionSelect").addEventListener("change", syncWriteFields);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeSettings();
  });
  bindAutoSave();
  bindPanelToggles();
  syncWriteFields();
  waitForApi();
}

function bindPanelToggles() {
  document.querySelectorAll(".panel[data-panel]").forEach((panel) => {
    const button = panel.querySelector(".panel-toggle");
    if (!button) return;
    button.addEventListener("click", () => {
      const collapsed = panel.classList.toggle("panel-collapsed");
      button.setAttribute("aria-expanded", String(!collapsed));
      if (!collapsed && panel.dataset.panel === "trend") renderTrend();
    });
  });
}

function bindAutoSave() {
  const ids = ["host", "port", "serialPort", "baudrate", "bytesize", "parity", "stopbits", "slave", "addressBase", "timeout", "logInterval"];
  ids.forEach((id) => {
    $(id).addEventListener("input", scheduleAutoSave);
    $(id).addEventListener("change", scheduleAutoSave);
  });
  $("addressBase").addEventListener("input", rebaseVisibleAddresses);
  $("points").addEventListener("input", scheduleAutoSave);
  $("points").addEventListener("change", scheduleAutoSave);
  $("points").addEventListener("change", (event) => {
    const row = event.target.closest(".point-row");
    if (row) syncPointFormat(row);
  });
}

function waitForApi() {
  if (window.pywebview?.api) {
    api = window.pywebview.api;
    loadState();
    return;
  }
  if (location.hash !== "#desktop=1") {
    setStatus("ブラウザプレビュー中です。デスクトップ起動時に実機通信できます。");
    return;
  }
}

window.addEventListener("pywebviewready", waitForApi);
document.addEventListener("DOMContentLoaded", init);

async function call(name, ...args) {
  if (!api) throw new Error("pywebview API が未接続です。");
  return await api[name](...args);
}

async function loadState() {
  const response = await call("get_state");
  if (!response.ok) return setStatus(response.error || "状態取得に失敗しました。", true);
  state = response;
  applyConfig(state.config);
  await refreshSerialPorts();
  renderPoints();
  renderConsole(state.console || []);
  renderMonitor(response);
  updateButtons();
  updateConnectionSummary(connectionSummaryText());
  updateRuntimePolling();
}

function updateRuntimePolling() {
  const intervalMs = Math.min(700, Math.round((state.config.log_interval_sec ?? 1) * 1000));
  if (pollIntervalMs === intervalMs) return;
  clearInterval(pollTimer);
  pollTimer = setInterval(refreshRuntimeState, intervalMs);
  pollIntervalMs = intervalMs;
}

async function refreshRuntimeState() {
  if (!api || refreshingRuntime) return;
  refreshingRuntime = true;
  const revision = monitorRevision;
  const connection = connectionRevision;
  try {
    const response = await call("get_state");
    if (!response.ok) return;
    if (connection === connectionRevision && !isChangingConnection) {
      state.connected = response.connected;
      state.demo = response.demo;
    }
    state.console = response.console || [];
    if (revision === monitorRevision) renderMonitor(response);
    renderConsole(state.console);
    updateButtons();
    updateConnectionSummary(connectionSummaryText());
  } finally {
    refreshingRuntime = false;
  }
}

function applyConfig(config) {
  isApplyingConfig = true;
  const c = config.connection || {};
  mode = c.mode || "tcp";
  setMode(mode);
  $("host").value = c.host ?? "127.0.0.1";
  $("port").value = c.port ?? 502;
  renderSerialPorts(c.serial_port ?? "COM1");
  $("baudrate").value = c.baudrate ?? 9600;
  $("bytesize").value = c.bytesize ?? 8;
  $("parity").value = c.parity ?? "N";
  $("stopbits").value = c.stopbits ?? 1;
  $("slave").value = c.slave ?? 1;
  $("timeout").value = c.timeout ?? 3;
  currentAddressBase = Number(config.address_base ?? 0);
  $("addressBase").value = currentAddressBase;
  if ($("address").value === "0" && currentAddressBase !== 0) {
    $("address").value = currentAddressBase;
  }
  $("logInterval").value = config.log_interval_sec ?? 1;
  state.config.log_points = config.log_points || [];
  updateAddressHints();
  isApplyingConfig = false;
}

function collectConfig() {
  return {
    connection: {
      mode,
      host: $("host").value.trim(),
      port: Number($("port").value),
      serial_port: $("serialPort").value,
      baudrate: Number($("baudrate").value),
      bytesize: Number($("bytesize").value),
      parity: $("parity").value,
      stopbits: Number($("stopbits").value),
      slave: $("slave").value.trim(),
      timeout: Number($("timeout").value),
    },
    address_base: $("addressBase").value.trim(),
    log_interval_sec: Number($("logInterval").value),
    log_points: collectPoints(),
  };
}

function setMode(nextMode) {
  mode = nextMode;
  document.querySelectorAll(".tab").forEach((button) => button.classList.toggle("active", button.dataset.mode === mode));
  document.querySelectorAll(".tcp-field").forEach((el) => el.classList.toggle("hidden", mode !== "tcp"));
  document.querySelectorAll(".rtu-field").forEach((el) => el.classList.toggle("hidden", mode !== "rtu"));
}

function parseInteger(text) {
  const value = String(text ?? "").trim().replaceAll("_", "");
  if (!value) return NaN;
  return Number(value);
}

function updateAddressHints() {
  const base = parseInteger($("addressBase").value);
  const validBase = Number.isInteger(base) && base >= 0;
  const shownBase = validBase ? base : 0;
  $("addressLabel").textContent = `アドレス（ベース ${shownBase}）`;
  $("address").placeholder = shownBase === 0 ? "例: 10 / 0x0A" : `例: ${shownBase}`;
  $("address").title = `入力値からベース ${shownBase} を引いて通信します。`;
  document.querySelectorAll('[data-field="address"]').forEach((input) => {
    input.placeholder = `例: ${shownBase}`;
    input.title = `入力値からベース ${shownBase} を引いて通信します。`;
  });
}

function rebaseVisibleAddresses() {
  const nextBase = parseInteger($("addressBase").value);
  if (!Number.isInteger(nextBase) || nextBase < 0 || nextBase > 2147418112) return;
  const delta = nextBase - currentAddressBase;
  if (delta === 0) return;
  const inputs = [$("address"), ...document.querySelectorAll('[data-field="address"]')];
  inputs.forEach((input) => {
    const address = parseInteger(input.value);
    if (Number.isInteger(address)) input.value = address + delta;
  });
  currentAddressBase = nextBase;
  updateAddressHints();
}

function openSettings() {
  $("settingsModal").classList.remove("hidden");
  refreshSerialPorts();
  const firstVisible = [...$("settingsModal").querySelectorAll("input, select")]
    .find((el) => el.offsetParent !== null);
  firstVisible?.focus();
}

async function refreshSerialPorts() {
  if (!api) return;
  const response = await call("list_serial_ports");
  if (!response.ok) {
    setStatus(response.error || "COMポートの取得に失敗しました。", true);
    return;
  }
  state.serialPorts = response.ports || [];
  renderSerialPorts($("serialPort").value || state.config.connection?.serial_port || "COM1");
}

function renderSerialPorts(selected) {
  const ports = state.serialPorts || [];
  const exists = ports.some((port) => port.device === selected);
  const options = ports.map((port) => {
    const description = cleanSerialDescription(port.description, port.device);
    const label = description && description !== port.device
      ? `${port.device}（${description}）`
      : port.device;
    return `<option value="${escapeHtml(port.device)}">${escapeHtml(label)}</option>`;
  });
  if (!ports.length) {
    options.push(`<option value="${escapeHtml(selected || "COM1")}">有効なCOMポートが見つかりません</option>`);
  } else if (selected && !exists) {
    options.unshift(`<option value="${escapeHtml(selected)}">${escapeHtml(selected)} - 現在の設定</option>`);
  }
  $("serialPort").innerHTML = options.join("");
  $("serialPort").value = selected || ports[0]?.device || "COM1";
}

function cleanSerialDescription(description, device) {
  const text = String(description || "").trim();
  if (!text) return "";
  const escapedDevice = String(device || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text
    .replace(new RegExp(`\\s*[（(]\\s*${escapedDevice}\\s*[）)]\\s*$`, "i"), "")
    .trim();
}

async function closeSettings() {
  await saveConfig({ quiet: true });
  $("settingsModal").classList.add("hidden");
}

function scheduleAutoSave() {
  if (isApplyingConfig || !api) return;
  $("settingsHint").textContent = "保存待ち...";
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => saveConfig({ quiet: true }), 450);
}

async function saveConfig(options = {}) {
  if (!api) return;
  const response = await call("save_config", collectConfig());
  if (!response.ok) {
    $("settingsHint").textContent = response.error;
    setStatus(response.error, true);
    return;
  }
  state.config = response.config;
  updateRuntimePolling();
  currentAddressBase = Number(response.config.address_base ?? 0);
  updateAddressHints();
  $("settingsHint").textContent = "保存済み";
  if (!options.quiet) showNotice("設定を保存しました。", "success");
}

async function connect(demo = false) {
  if (!api || state.connected || isChangingConnection) return;
  isChangingConnection = true;
  connectionRevision++;
  updateButtons();
  try {
    clearTimeout(autoSaveTimer);
    const config = collectConfig();
    const saved = await call("save_config", config);
    if (!saved.ok) return setStatus(saved.error, true);
    state.config = saved.config;
    updateRuntimePolling();
    $("settingsHint").textContent = "保存済み";
    const response = demo ? await call("connect_demo") : await call("connect", config.connection);
    if (!response.ok) return setStatus(response.error, true);
    state.connected = true;
    state.demo = demo;
    const connection = saved.config.connection;
    activeConnectionKey = demo ? ["demo"] : [
      connection.mode, connection.slave,
      ...(connection.mode === "tcp" ? [connection.host, connection.port] :
        [connection.serial_port, connection.baudrate, connection.bytesize, connection.parity, connection.stopbits]),
    ];
    if (demo) $("settingsModal").classList.add("hidden");
    updateConnectionSummary(demo ? connectionSummaryText() : response.message);
    showNotice(demo ? "デモ接続しました。" : "接続しました。", "success");
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    isChangingConnection = false;
    updateButtons();
  }
}

async function disconnect() {
  if (!api || !state.connected || isChangingConnection) return;
  isChangingConnection = true;
  connectionRevision++;
  updateButtons();
  try {
    const response = await call("disconnect");
    if (!response.ok) return setStatus(response.error, true);
    state.connected = false;
    state.demo = false;
    updateConnectionSummary("未接続");
    showNotice("切断しました。", "success");
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    isChangingConnection = false;
    updateButtons();
  }
}

async function execute() {
  const request = {
    function: $("functionSelect").value,
    address: $("address").value.trim(),
    count: Number($("count").value),
    values: $("values").value,
  };
  const readKey = JSON.stringify([
    activeConnectionKey, state.config.address_base, request.function, parseInteger(request.address), request.count,
  ]);
  const response = await call("execute", request);
  if (response.ok) {
    showNotice("実行しました。", "success");
    renderExecuteResult(request, response.result, readKey);
  } else {
    setStatus(response.error, true);
    renderExecuteResult(request, null);
  }
  await refreshRuntimeState();
}

function formatOptions(options, selected, allowWide = true) {
  return options.map(([value, label]) =>
    `<option value="${value}" ${value === selected ? "selected" : ""} ${!allowWide && value.endsWith("32") ? "disabled" : ""}>${label}</option>`
  ).join("");
}

function registerDisplay(words, index, format, wordOrder) {
  const wide = format.endsWith("32");
  const bits = wide ? 32 : 16;
  let raw = words[index];
  if (wide) {
    const [first, second] = words.slice(index, index + 2);
    raw = wordOrder === "low_first" ? second * 65536 + first : first * 65536 + second;
  }
  if (format.startsWith("hex")) return "0x" + raw.toString(16).toUpperCase().padStart(bits / 4, "0");
  if (format === "float32") {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, raw);
    const value = view.getFloat32(0);
    return Number.isFinite(value) ? String(Number(value.toPrecision(9))) : String(value);
  }
  return String(format.startsWith("int") && raw >= 2 ** (bits - 1) ? raw - 2 ** bits : raw);
}

function renderExecuteResult(request, result, readKey) {
  const box = $("executeResult");
  const values = result && Array.isArray(result.values) ? result.values : null;
  if (!values) {
    box.classList.add("hidden");
    box.innerHTML = "";
    return;
  }
  const display = (v) => (typeof v === "boolean" ? (v ? "1" : "0") : String(v));
  if (readFunctions.has(request.function)) {
    const start = parseInteger(request.address);
    const isRegister = registerReads.has(request.function);
    const saved = resultFormats.get(readKey) || new Map();
    const cards = values.map((value, index) => {
      const address = Number.isFinite(start) ? start + index : index;
      if (isRegister) {
        const allowWide = index + 1 < values.length;
        const preferred = saved.get(index);
        const format = !allowWide && preferred?.format.endsWith("32") ? "uint16" : preferred?.format ?? "uint16";
        const order = preferred?.order ?? "high_first";
        const wide = format.endsWith("32");
        return `<li class="result-card">
          <span class="result-address">アドレス ${address}${wide ? `–${address + 1}` : ""}</span>
          <strong class="result-value">${escapeHtml(registerDisplay(values, index, format, order))}</strong>
          <select class="result-format" aria-label="アドレス ${address} の表示形式">${formatOptions(registerFormats, format, allowWide)}</select>
          <select class="result-order${wide ? "" : " hidden"}" aria-label="アドレス ${address} のワード順">${formatOptions(registerWordOrders, order)}</select>
        </li>`;
      }
      return `<li class="result-card">
        <span class="result-address">アドレス ${address}</span>
        <strong class="result-value">${escapeHtml(display(value))}</strong>
      </li>`;
    }).join("");
    box.innerHTML = `
      <div class="result-heading"><h3>読み出し結果</h3><span>${values.length}点</span></div>
      ${cards ? `<ul class="result-grid" aria-label="読み出した値" tabindex="0">${cards}</ul>` : ""}
    `;
    if (isRegister) {
      box.querySelectorAll(".result-card").forEach((card, index) => {
        const format = card.querySelector(".result-format");
        const order = card.querySelector(".result-order");
        card.addEventListener("change", () => {
          saved.set(index, { format: format.value, order: order.value });
          resultFormats.set(readKey, saved);
          const wide = format.value.endsWith("32");
          const address = start + index;
          card.querySelector(".result-address").textContent = `アドレス ${address}${wide ? `–${address + 1}` : ""}`;
          card.querySelector(".result-value").textContent = registerDisplay(values, index, format.value, order.value);
          order.classList.toggle("hidden", !wide);
        });
      });
    }
  } else {
    const written = escapeHtml(values.map(display).join(", "));
    box.innerHTML = `
      <div class="result-heading"><h3><i class="fa-solid fa-circle-check" aria-hidden="true"></i> 書き込み完了</h3></div>
      ${written ? `<div class="result-written"><span>書き込み値</span><strong class="result-value">${written}</strong></div>` : ""}
    `;
  }
  box.classList.remove("hidden");
}

function syncWriteFields() {
  const isRead = readFunctions.has($("functionSelect").value);
  $("values").disabled = isRead;
  $("count").disabled = !isRead && !$("functionSelect").value.includes("multiple");
  if (isRead && Number($("count").value) < 1) $("count").value = 1;
}

function renderPoints() {
  const points = state.config.log_points || [];
  $("points").innerHTML = points.map(pointTemplate).join("");
  $("points").querySelectorAll(".point-row").forEach(syncPointFormat);
  $("points").querySelectorAll("[data-remove]").forEach((button) => {
    button.addEventListener("click", () => {
      state.config.log_points = collectPoints().filter((point) => point.id !== button.dataset.remove);
      renderPoints();
      scheduleAutoSave();
    });
  });
  updateAddressHints();
}

function syncPointFormat(row) {
  const isRegister = registerReads.has(row.querySelector('[data-field="function"]').value);
  const format = row.querySelector('[data-field="display_format"]');
  format.classList.toggle("hidden", !isRegister);
  row.querySelector('[data-field="word_order"]').classList.toggle("hidden", !isRegister || !format.value.endsWith("32"));
}

function pointTemplate(point) {
  const options = functions.slice(0, 4).map(([id, label]) => `<option value="${id}" ${id === point.function ? "selected" : ""}>${label}</option>`).join("");
  return `
    <div class="point-row" data-id="${escapeHtml(point.id)}">
      <input data-field="enabled" type="checkbox" ${point.enabled ? "checked" : ""} title="有効" />
      <input data-field="name" value="${escapeHtml(point.name)}" />
      <select data-field="function">${options}</select>
      <input data-field="address" value="${point.address}" />
      <input data-field="count" type="number" min="1" value="${point.count}" placeholder="例: 1" title="指定アドレスから連続して読み出す点数" />
      <input data-field="scale" type="number" step="any" value="${point.scale ?? 1}" placeholder="例: 0.1" title="読み出した数値に掛ける係数。例: 123 x 0.1 = 12.3" />
      <div class="point-format">
        <select data-field="display_format" aria-label="表示形式">${formatOptions(registerFormats, point.display_format ?? "uint16")}</select>
        <select data-field="word_order" aria-label="ワード順">${formatOptions(registerWordOrders, point.word_order ?? "high_first")}</select>
      </div>
      <button class="secondary icon-btn" data-remove="${escapeHtml(point.id)}" title="削除"><i class="fa-solid fa-trash-can"></i></button>
    </div>`;
}

function collectPoints() {
  return [...$("points").querySelectorAll(".point-row")].map((row) => ({
    id: row.dataset.id,
    enabled: row.querySelector('[data-field="enabled"]').checked,
    name: row.querySelector('[data-field="name"]').value.trim() || row.dataset.id,
    function: row.querySelector('[data-field="function"]').value,
    address: row.querySelector('[data-field="address"]').value.trim(),
    count: Number(row.querySelector('[data-field="count"]').value),
    scale: Number(row.querySelector('[data-field="scale"]').value || 1),
    display_format: row.querySelector('[data-field="display_format"]').value,
    word_order: row.querySelector('[data-field="word_order"]').value,
  }));
}

function addPoint() {
  state.config.log_points = collectPoints();
  const id = `p${Date.now()}`;
  const addressBase = parseInteger($("addressBase").value);
  state.config.log_points.push({ id, enabled: true, name: `ポイント${state.config.log_points.length + 1}`, function: "read_holding_registers", address: Number.isInteger(addressBase) ? addressBase : 0, count: 1, scale: 1 });
  renderPoints();
  scheduleAutoSave();
}

async function clearMonitor() {
  if (!api) return;
  const button = $("clearMonitorBtn");
  button.disabled = true;
  try {
    const response = await call("clear_samples");
    if (!response.ok) return setStatus(response.error, true);
    monitorRevision++;
    renderMonitor({});
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    button.disabled = false;
  }
}

async function clearConsole() {
  if (api) await call("clear_console");
  state.console = [];
  renderConsole([]);
}

let lastConsoleSig = null;

function renderConsole(rows) {
  rows = rows || [];
  const sig = rows.map((row) => `${row.time}${row.kind}${row.message}`).join("");
  if (sig === lastConsoleSig) return;
  lastConsoleSig = sig;
  const box = $("consoleBox");
  const wasBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  box.innerHTML = (rows || []).map((row) => {
    const kindClass = String(row.kind || "").toLowerCase();
    return `<div class="console-line ${kindClass}"><span>${escapeHtml(row.time)}</span><span class="kind">${escapeHtml(row.kind)}</span><span>${escapeHtml(row.message)}</span></div>`;
  }).join("");
  if (wasBottom) box.scrollTop = box.scrollHeight;
}

function updateButtons() {
  $("connectBtn").disabled = state.connected || isChangingConnection;
  $("connectDemoBtn").disabled = state.connected || isChangingConnection;
  $("disconnectBtn").disabled = !state.connected || isChangingConnection;
  $("executeBtn").disabled = !state.connected || isChangingConnection;
}

function connectionSummaryText() {
  if (!state.connected) return "未接続";
  if (state.demo) return "デモ接続中";
  const c = state.config?.connection || {};
  if (c.mode === "rtu") return `RTU ${c.serial_port || "COM"} / Slave ${c.slave ?? 1}`;
  return `TCP ${c.host || "127.0.0.1"}:${c.port || 502} / Slave ${c.slave ?? 1}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
