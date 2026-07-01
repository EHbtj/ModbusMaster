let api = null;
let samples = [];
let pollTimer = null;
const seriesPane = new Map(); // 系列名 -> グラフ番号 (0 = 非表示)
let legendKey = "";

const MAX_PANES = 6;
const SERIES_COLORS = ["#14766e", "#8f3f71", "#b65d1b", "#2f5f9f", "#68742a", "#9f2f4a", "#1b7fb6"];

const $ = (id) => document.getElementById(id);

function init() {
  $("clearPlotBtn").addEventListener("click", clearPlot);
  window.addEventListener("resize", () => drawPlot(samples));
  waitForApi();
}

function waitForApi() {
  if (window.pywebview?.api) {
    api = window.pywebview.api;
    if (!pollTimer) pollTimer = setInterval(refresh, 700);
    refresh();
  }
}

window.addEventListener("pywebviewready", waitForApi);
document.addEventListener("DOMContentLoaded", init);

async function refresh() {
  if (!api) return;
  try {
    const response = await api.get_state();
    if (!response || !response.ok) return;
    samples = response.samples || [];
    drawPlot(samples);
  } catch (err) {
    /* ウィンドウ終了時などは無視 */
  }
}

async function clearPlot() {
  if (api) await api.clear_samples();
  samples = [];
  drawPlot(samples);
}

function numericRows(rows) {
  return rows
    .map((row, i) => ({ i, name: row.name, value: Number(String(row.value).split(",")[0]), time: row.timestamp }))
    .filter((row) => Number.isFinite(row.value));
}

function ensureDefaultPanes(names) {
  names.forEach((name, i) => {
    if (!seriesPane.has(name)) seriesPane.set(name, Math.min(i + 1, MAX_PANES));
  });
}

function drawPlot(samples) {
  const area = $("plotArea");
  area.className = "plot-area panes";
  area.innerHTML = "";

  const numeric = numericRows(samples);
  const allNames = [...new Set(numeric.map((row) => row.name))];
  const colorMap = new Map(allNames.map((name, i) => [name, SERIES_COLORS[i % SERIES_COLORS.length]]));
  ensureDefaultPanes(allNames);
  renderLegend(allNames, colorMap);

  const byName = groupByName(numeric);
  const panes = new Map(); // グラフ番号 -> [系列名]
  allNames.forEach((name) => {
    const pane = seriesPane.get(name) || 0;
    if (pane <= 0) return;
    if (!panes.has(pane)) panes.set(pane, []);
    panes.get(pane).push(name);
  });
  const paneNumbers = [...panes.keys()].sort((a, b) => a - b);

  const hasData = paneNumbers.some((pane) =>
    panes.get(pane).some((name) => (byName.get(name) || []).length >= 2)
  );
  if (!paneNumbers.length || !hasData) {
    const empty = document.createElement("div");
    empty.className = "plot-empty";
    empty.textContent = allNames.length
      ? "表示するデータを凡例で「グラフ1〜」に割り当ててください。"
      : "ロギング開始後、数値データがここに表示されます。";
    area.appendChild(empty);
    renderSampleTable(samples);
    return;
  }

  paneNumbers.forEach((pane) => {
    const names = panes.get(pane);
    const seriesEntries = names
      .map((name) => [name, byName.get(name) || []])
      .filter(([, rows]) => rows.length);
    if (!seriesEntries.length) return;

    const card = document.createElement("div");
    card.className = "plot-card";
    card.innerHTML = `<div class="plot-card-title">グラフ${pane}</div>`;
    const canvas = document.createElement("canvas");
    card.appendChild(canvas);
    area.appendChild(card);

    const view = prepareCanvas(canvas);
    const allRows = seriesEntries.flatMap(([, rows]) => rows);
    drawPlotCanvas(view, allRows, seriesEntries, colorMap);
  });
  renderSampleTable(samples);
}

function renderLegend(names, colorMap) {
  const legend = $("plotLegend");
  const key = names.join("|");
  if (key === legendKey) return;
  legendKey = key;
  legend.innerHTML = "";
  if (!names.length) {
    legend.classList.add("hidden");
    return;
  }
  legend.classList.remove("hidden");
  names.forEach((name) => {
    const item = document.createElement("div");
    item.className = "legend-item";

    const swatch = document.createElement("span");
    swatch.className = "legend-swatch";
    swatch.style.background = colorMap.get(name);

    const label = document.createElement("span");
    label.className = "legend-name";
    label.textContent = name;

    const select = document.createElement("select");
    select.className = "legend-pane";
    select.add(new Option("非表示", "0"));
    for (let pane = 1; pane <= MAX_PANES; pane++) {
      select.add(new Option(`グラフ${pane}`, String(pane)));
    }
    select.value = String(seriesPane.get(name) ?? 1);
    select.addEventListener("change", () => {
      seriesPane.set(name, Number(select.value));
      drawPlot(samples);
    });

    item.appendChild(swatch);
    item.appendChild(label);
    item.appendChild(select);
    legend.appendChild(item);
  });
}

function prepareCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.round(rect.width));
  const height = Math.max(1, Math.round(rect.height));
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, width, height };
}

function renderSampleTable(samples) {
  const rows = (samples || []).slice(-6).reverse();
  $("sampleTable").innerHTML = rows
    .map((row) => `${formatTime(row.timestamp)} ${escapeHtml(row.name)}: ${escapeHtml(row.value)} (${escapeHtml(row.status)})`)
    .join("<br>");
}

function formatTime(timestamp) {
  const text = String(timestamp);
  return text.includes("T") ? text.split("T")[1] : text;
}

function formatAxisTime(timestamp) {
  return formatTime(timestamp).split(".")[0];
}

function drawPlotCanvas({ ctx, width, height }, numeric, seriesEntries, colorMap) {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#fbfcfd";
  ctx.fillRect(0, 0, width, height);
  ctx.font = "12px 'Yu Gothic UI', Meiryo, sans-serif";
  ctx.textBaseline = "alphabetic";

  ctx.strokeStyle = "#d5dee5";
  ctx.lineWidth = 1;
  for (let i = 0; i < 6; i++) {
    const y = 24 + i * ((height - 48) / 5);
    ctx.beginPath();
    ctx.moveTo(42, y);
    ctx.lineTo(width - 14, y);
    ctx.stroke();
  }

  const min = Math.min(...numeric.map((row) => row.value));
  const max = Math.max(...numeric.map((row) => row.value));
  const span = max === min ? 1 : max - min;

  let reference = [];
  for (const [name, rows] of seriesEntries) {
    const color = colorMap.get(name) || SERIES_COLORS[0];
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    const points = rows.slice(-150);
    if (points.length > reference.length) reference = points;
    points.forEach((row, rowIndex, arr) => {
      const x = 42 + rowIndex * ((width - 62) / Math.max(1, arr.length - 1));
      const y = height - 26 - ((row.value - min) / span) * (height - 56);
      if (rowIndex === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  ctx.fillStyle = "#66737d";
  ctx.fillText(String(max), 8, 30);
  ctx.fillText(String(min), 8, height - 26);

  if (reference.length >= 2) {
    const tickCount = Math.min(5, reference.length);
    const baseY = height - 26;
    ctx.strokeStyle = "#c4cfd7";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#66737d";
    for (let t = 0; t < tickCount; t++) {
      const rowIndex = Math.round((t * (reference.length - 1)) / (tickCount - 1));
      const x = 42 + rowIndex * ((width - 62) / Math.max(1, reference.length - 1));
      ctx.beginPath();
      ctx.moveTo(x, baseY);
      ctx.lineTo(x, baseY + 4);
      ctx.stroke();
      ctx.textAlign = t === 0 ? "left" : t === tickCount - 1 ? "right" : "center";
      ctx.fillText(formatAxisTime(reference[rowIndex].time), x, height - 8);
    }
    ctx.textAlign = "left";
  }
}

function groupByName(rows) {
  const map = new Map();
  rows.forEach((row) => {
    if (!map.has(row.name)) map.set(row.name, []);
    map.get(row.name).push(row);
  });
  return map;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
