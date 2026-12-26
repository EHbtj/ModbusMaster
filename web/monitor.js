const MAX_TREND_PANES = 6;
const TREND_COLORS = ["#14766e", "#8f3f71", "#b65d1b", "#2f5f9f", "#68742a", "#9f2f4a", "#1b7fb6"];
const trendAssignments = new Map();
const statisticNumber = new Intl.NumberFormat("ja-JP", { maximumFractionDigits: 6, useGrouping: false });
let trendSamples = [];
let trendLegendKey = "";

function renderMonitor({ currentValues = [], statistics = [], samples = [] }) {
  renderMonitorTable("currentValues", currentValues.map((row) => [
    row.name, readFunctionLabel(row.function), row.address, (row.display_value ?? row.value) || "—",
    row.timestamp.split("T")[1], row.status === "ok" ? "正常" : row.status,
  ]));
  renderMonitorTable("statistics", statistics.map((row) => [
    row.name, readFunctionLabel(row.function), row.address, row.count,
    ...[row.min, row.max, row.mean].map((value) =>
      value !== 0 && Math.abs(value) < 1e-6 ? value.toExponential(6) : statisticNumber.format(value)
    ),
  ]));
  trendSamples = samples;
  renderTrend();
}

function readFunctionLabel(id) {
  return functions.find(([value]) => value === id)?.[1] ?? id;
}

function renderMonitorTable(id, rows) {
  $(id).innerHTML = rows.map((cells) =>
    `<tr>${cells.map((value) => `<td>${escapeHtml(value)}</td>`).join("")}</tr>`
  ).join("");
  $(id + "Empty").classList.toggle("hidden", rows.length > 0);
}

function trendSeries(samples) {
  const series = new Map();
  const byPoint = new Map();
  for (const row of samples) {
    const time = Date.parse(row.timestamp);
    if (!Number.isFinite(time)) continue;
    const pointKey = JSON.stringify([row.point_id, row.function]);
    if (!byPoint.has(pointKey)) byPoint.set(pointKey, new Map());
    const addresses = byPoint.get(pointKey);
    row.numeric_values.forEach((value, offset) => {
      const address = row.address + offset;
      if (value === null || addresses.has(address)) return;
      const key = JSON.stringify([pointKey, address]);
      if (!trendAssignments.has(key)) {
        trendAssignments.set(key, {
          pane: Math.min(trendAssignments.size + 1, MAX_TREND_PANES),
          color: TREND_COLORS[trendAssignments.size % TREND_COLORS.length],
        });
      }
      const entry = { key, label: "", points: [], style: trendAssignments.get(key) };
      addresses.set(address, entry);
      series.set(key, entry);
    });
    for (const [address, entry] of addresses) {
      const offset = address - row.address;
      if (offset < 0) continue;
      entry.label = `${row.name} · ${readFunctionLabel(row.function).slice(0, 2)} / ${address}`;
      entry.points.push({ time, value: row.numeric_values[offset] ?? null });
    }
  }
  return [...series.values()];
}

function renderTrend() {
  const area = $("trendArea");
  if (area.closest(".panel-collapsed")) return;

  const series = trendSeries(trendSamples);
  renderTrendLegend(series);
  const panes = new Map();
  for (const entry of series) {
    const { pane } = entry.style;
    if (pane === 0) continue;
    if (!panes.has(pane)) panes.set(pane, []);
    panes.get(pane).push(entry);
  }

  area.replaceChildren();
  if (!panes.size) {
    const empty = document.createElement("p");
    empty.className = "trend-empty";
    empty.textContent = series.length
      ? "凡例で表示するグラフ番号を選択してください。"
      : "接続後、数値データがここに表示されます。";
    area.appendChild(empty);
    return;
  }

  for (const pane of [...panes.keys()].sort((a, b) => a - b)) {
    const card = document.createElement("div");
    card.className = "trend-card";
    const title = document.createElement("h3");
    title.textContent = `グラフ${pane}`;
    const canvas = document.createElement("canvas");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `グラフ${pane}の時系列データ`);
    card.append(title, canvas);
    area.appendChild(card);
    drawTrendCanvas(canvas, panes.get(pane));
  }
}

function renderTrendLegend(series) {
  const key = JSON.stringify(series.map(({ key, label }) => [key, label]));
  if (key === trendLegendKey) return;
  trendLegendKey = key;

  const legend = $("trendLegend");
  legend.replaceChildren();
  legend.classList.toggle("hidden", !series.length);
  for (const entry of series) {
    const item = document.createElement("label");
    item.className = "legend-item";
    const swatch = document.createElement("span");
    swatch.className = "legend-swatch";
    swatch.style.backgroundColor = entry.style.color;
    const select = document.createElement("select");
    select.className = "legend-pane";
    select.add(new Option("非表示", "0"));
    for (let pane = 1; pane <= MAX_TREND_PANES; pane++) {
      select.add(new Option(`グラフ${pane}`, String(pane)));
    }
    select.value = String(entry.style.pane);
    select.addEventListener("change", () => {
      entry.style.pane = Number(select.value);
      renderTrend();
    });
    item.append(swatch, document.createTextNode(entry.label), select);
    legend.appendChild(item);
  }
}

function drawTrendCanvas(canvas, series) {
  const { width, height } = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.font = "12px 'Yu Gothic UI', Meiryo, sans-serif";

  let start = Infinity;
  let end = -Infinity;
  let min = Infinity;
  let max = -Infinity;
  for (const { points } of series) {
    for (const { time, value } of points) {
      start = Math.min(start, time);
      end = Math.max(end, time);
      if (value !== null) {
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
    }
  }
  const left = 86;
  const right = width - 20;
  const top = 16;
  const bottom = height - 26;
  const xAt = (time) => start === end ? (left + right) / 2 : left + (time - start) / (end - start) * (right - left);
  const yAt = (value) => min === max ? (top + bottom) / 2 : bottom - (value - min) / (max - min) * (bottom - top);

  ctx.fillStyle = "#52616b";
  ctx.strokeStyle = "#d5dee5";
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const yTicks = min === max ? [min] : Array.from({ length: 5 }, (_, i) => min + i * (max - min) / 4);
  for (const value of yTicks) {
    const y = yAt(value);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.fillText(String(Number(value.toPrecision(7))), left - 8, y, left - 12);
  }

  ctx.textBaseline = "alphabetic";
  const xTicks = start === end ? [start] : Array.from({ length: 5 }, (_, i) => start + i * (end - start) / 4);
  const timeFormat = new Intl.DateTimeFormat("ja-JP", {
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    ...(end - start < 10000 ? { fractionalSecondDigits: 3 } : {}),
  });
  xTicks.forEach((time, index) => {
    ctx.textAlign = xTicks.length === 1 ? "center" : index === 0 ? "left" : index === xTicks.length - 1 ? "right" : "center";
    ctx.fillText(timeFormat.format(time), xAt(time), height - 6);
  });

  for (const { points, style } of series) {
    ctx.fillStyle = ctx.strokeStyle = style.color;
    ctx.lineWidth = 2;
    let previous = null;
    for (const point of points) {
      if (point.value === null) {
        previous = null;
        continue;
      }
      const x = xAt(point.time);
      const y = yAt(point.value);
      ctx.beginPath();
      if (previous) {
        ctx.moveTo(xAt(previous.time), yAt(previous.value));
        ctx.lineTo(x, y);
        ctx.stroke();
      } else {
        ctx.arc(x, y, 2.5, 0, 2 * Math.PI);
        ctx.fill();
      }
      previous = point;
    }
  }
}
