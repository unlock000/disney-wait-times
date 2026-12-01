"use strict";
/* ディズニー 待ち時間表（静的版）
   カレンダー集計は assets/day-stats.js、日別明細は assets/data/disney-{land,sea}-YYYY-MM.json を遅延読み込み。
   混雑予想は day-stats の日平均からブラウザ側で動的計算する（スペース版と同一の核ロジック）。 */
const STATS = window.DAY_STATS;
const PARKS = STATS.parks;
const FIRST = "2023-12-01";
const LAST = STATS.meta.last.land; // land/sea とも同じ最終日
const STAGE_NAMES = ["空いている", "普通", "やや混雑", "混雑", "激混み"];
const STAGE_SHORT = ["空", "普通", "やや混", "混み", "激混み"];
/* 表示色（スペース版と同一）：STAGE_COLORS=バッジ用の濃色、STAGE_BG=セル・チップ地色のパステル */
const STAGE_COLORS = ["var(--ss0)", "var(--ss1)", "var(--ss2)", "var(--ss3)", "var(--ss4)"];
const STAGE_BG = ["var(--s0)", "var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)"];
/* 日別表の数値セルの地色（スペース版 cellColor と同じ段階） */
function cellColor(n) {
  if (n <= 20) return "#b7e4c7";
  if (n <= 40) return "#e9f5a8";
  if (n <= 60) return "#ffe066";
  if (n <= 90) return "#ffa94d";
  return "#ff8787";
}
const THRESHOLDS = [60, 85, 110, 140];
const PARK_LABEL = { land: "ランド", sea: "シー" };
let park = "land";
let viewYear, viewMonth;
let selectedDate = null;

/* ---------------- date utils ---------------- */
function pad(n) { return String(n).padStart(2, "0"); }
function fmt(y, m, d) { return `${y}-${pad(m)}-${pad(d)}`; }
function parseDS(ds) { const [y, m, d] = ds.split("-").map(Number); return new Date(y, m - 1, d); }
function toDS(dt) { return fmt(dt.getFullYear(), dt.getMonth() + 1, dt.getDate()); }
function addDays(ds, n) { const dt = parseDS(ds); dt.setDate(dt.getDate() + n); return toDS(dt); }
function dowOf(ds) { return parseDS(ds).getDay(); }

/* ---------------- Japanese holidays (スペース factors.ts と同方式の近似) ---------------- */
const _holCache = {};
function jpHolidays(year) {
  if (_holCache[year]) return _holCache[year];
  const h = new Set();
  const add = (m, d) => h.add(fmt(year, m, d));
  [[1, 1], [2, 11], [2, 23], [4, 29], [5, 3], [5, 4], [5, 5], [8, 11], [11, 3], [11, 23]]
    .forEach(([m, d]) => add(m, d));
  const nthMonday = (m, n) => {
    const first = new Date(year, m - 1, 1);
    const firstMon = 1 + ((1 - first.getDay() + 7) % 7);
    return fmt(year, m, firstMon + 7 * (n - 1));
  };
  h.add(nthMonday(1, 2)); h.add(nthMonday(7, 3)); h.add(nthMonday(9, 3)); h.add(nthMonday(10, 2));
  add(3, 20); add(9, 23);
  for (const ds of [...h]) {
    const mid = addDays(ds, 1);
    const md = parseDS(mid);
    if (md.getFullYear() === year && md.getDay() >= 1 && md.getDay() <= 5 &&
        !h.has(mid) && h.has(addDays(ds, 2))) h.add(mid);
  }
  for (const ds of [...h].sort()) {
    if (parseDS(ds).getDay() === 0) {
      let sub = addDays(ds, 1);
      while (h.has(sub)) sub = addDays(sub, 1);
      if (parseDS(sub).getFullYear() === year) h.add(sub);
    }
  }
  _holCache[year] = h;
  return h;
}
function isHoliday(ds) { return jpHolidays(Number(ds.slice(0, 4))).has(ds); }
function isOffDay(ds) { const w = dowOf(ds); return w === 0 || w === 6 || isHoliday(ds); }
const _runCache = {};
function offRunLength(ds) {
  if (ds in _runCache) return _runCache[ds];
  if (!isOffDay(ds)) { _runCache[ds] = 0; return 0; }
  let len = 1;
  let cur = ds;
  while (isOffDay(addDays(cur, -1))) { cur = addDays(cur, -1); len++; }
  cur = ds;
  while (isOffDay(addDays(cur, 1))) { cur = addDays(cur, 1); len++; }
  _runCache[ds] = len;
  return len;
}
/* 日の分類（優先順位：年末＞祝日＞連休） */
function dayCategory(ds) {
  const mo = Number(ds.slice(5, 7)), dd = Number(ds.slice(8, 10));
  if (mo === 12 && dd >= 24) return "nenmatsu";
  if (isHoliday(ds)) return "holiday";
  if (isOffDay(ds) && offRunLength(ds) >= 3) return "renkyu";
  return "ordinary";
}
const CAT_LABEL = { nenmatsu: "年末（12/24〜31）", holiday: "祝日", renkyu: "連休" };

/* ---------------- stages ---------------- */
function stageOf(value) {
  for (let i = 0; i < THRESHOLDS.length; i++) if (value <= THRESHOLDS[i]) return i;
  return 4;
}

/* ---------------- daily average ---------------- */
function parkAvg(p, ds) {
  const e = PARKS[p][ds];
  return e ? e.avg : null;
}

/* ---------------- forecast core (2026-11-28 決定の新ロジック) ---------------- */
function mean(vals) { return vals.reduce((a, b) => a + b, 0) / vals.length; }
function trimmedMean(vals) {
  if (vals.length >= 5) {
    const s = [...vals].sort((a, b) => a - b).slice(1, -1);
    return mean(s);
  }
  return mean(vals);
}
/* 同じ曜日を遡って26件集める（祝日・12/24〜31のサンプルは除外） */
function collectSamples(avgFn, target) {
  const out = [];
  let k = 1;
  while (k <= 260 && out.length < 26) {
    const ds = addDays(target, -7 * k);
    k++;
    if (ds < FIRST) break;
    if (isHoliday(ds)) continue;
    const dt = parseDS(ds);
    if (dt.getMonth() === 11 && dt.getDate() >= 24) continue;
    const v = avgFn(ds);
    if (v != null) out.push(v);
  }
  return out;
}
/* 勢い補正：直近14日（D-14..D-1）平均 ÷ その前14日（D-28..D-15）平均、0.90〜1.10 に制限 */
function momentum(avgFn, target) {
  const recent = [], prev = [];
  for (let k = 1; k <= 14; k++) { const v = avgFn(addDays(target, -k)); if (v != null) recent.push(v); }
  for (let k = 15; k <= 28; k++) { const v = avgFn(addDays(target, -k)); if (v != null) prev.push(v); }
  if (recent.length < 10 || prev.length < 10) return { factor: 1, raw: null };
  const raw = mean(recent) / mean(prev);
  return { factor: Math.max(0.9, Math.min(1.1, raw)), raw };
}
/* 補正係数：過去の実績から種別ごとの平均 ÷ 普段の日の平均（1.0〜1.6 に制限） */
const _factorCache = {};
function correctionFactor(p, cat) {
  const cacheKey = p + "|" + cat;
  if (cacheKey in _factorCache) return _factorCache[cacheKey];
  const sums = {}, cnts = {};
  for (const ds of Object.keys(PARKS[p])) {
    const c = dayCategory(ds);
    const v = PARKS[p][ds].avg;
    if (v == null) continue;
    sums[c] = (sums[c] || 0) + v;
    cnts[c] = (cnts[c] || 0) + 1;
  }
  let factor = 1;
  if (cnts[cat] && cnts.ordinary) {
    factor = Math.max(1.0, Math.min(1.6, (sums[cat] / cnts[cat]) / (sums.ordinary / cnts.ordinary)));
  }
  _factorCache[cacheKey] = factor;
  return factor;
}
const _fcCache = {};
function forecast(ds) {
  const key = park + "|" + ds;
  if (key in _fcCache) return _fcCache[key];
  const avgFn = d => parkAvg(park, d);
  const samples = collectSamples(avgFn, ds);
  if (samples.length < 4) { _fcCache[key] = null; return null; }
  const core = trimmedMean(samples);
  const mom = momentum(avgFn, ds);
  const cat = dayCategory(ds);
  const factor = cat === "ordinary" ? 1 : correctionFactor(park, cat);
  const value = core * mom.factor * factor;
  const result = {
    value, display: Math.round(value * 10) / 10, stage: stageOf(value),
    core, momentum: mom.factor, momentumRaw: mom.raw, nSamples: samples.length,
    cat, factor,
  };
  _fcCache[key] = result;
  return result;
}

const LAST_DT = parseDS(LAST);
const FORECAST_END = fmt(LAST_DT.getFullYear() + (LAST_DT.getMonth() === 11 ? 1 : 0), 12, 31);
function isForecastDate(ds) { return ds > LAST && ds <= FORECAST_END; }

/* ---------------- calendar ---------------- */
const grid = document.getElementById("calGrid");
const monthSelect = document.getElementById("monthSelect");
const detailEl = document.getElementById("detail");

function monthList() {
  const out = [];
  let y = Number(FIRST.slice(0, 4)), m = Number(FIRST.slice(5, 7));
  const ey = Number(FORECAST_END.slice(0, 4)), em = Number(FORECAST_END.slice(5, 7));
  while (y < ey || (y === ey && m <= em)) {
    out.push([y, m]);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}
function renderMonthOptions() {
  monthSelect.innerHTML = monthList()
    .map(([y, m]) => `<option value="${y}-${m}">${y}年${m}月</option>`).join("");
}
function clampView() {
  const list = monthList();
  const cur = viewYear * 100 + viewMonth;
  const first = list[0][0] * 100 + list[0][1];
  const last = list[list.length - 1][0] * 100 + list[list.length - 1][1];
  if (cur < first) { viewYear = list[0][0]; viewMonth = list[0][1]; }
  if (cur > last) { viewYear = list[list.length - 1][0]; viewMonth = list[list.length - 1][1]; }
}
function shiftMonth(delta) {
  viewMonth += delta;
  while (viewMonth < 1) { viewMonth += 12; viewYear--; }
  while (viewMonth > 12) { viewMonth -= 12; viewYear++; }
  clampView();
  renderCalendar();
}
function cellHTML(ds) {
  const dt = parseDS(ds);
  const dnumCls = dt.getDay() === 0 ? "dnum sun" : dt.getDay() === 6 ? "dnum sat" : "dnum";
  const head = `<span class="${dnumCls}">${dt.getDate()}</span>`;
  const e = PARKS[park][ds];
  if (isForecastDate(ds)) {
    const fc = forecast(ds);
    if (!fc) return `<div class="cell fc" data-date="${ds}">${head}<span class="note">予想なし</span></div>`;
    return `<div class="cell fc" data-date="${ds}" style="background:${STAGE_BG[fc.stage]}">${head}<span class="kari">仮</span>` +
      `<span class="badge" style="background:${STAGE_COLORS[fc.stage]}">${STAGE_SHORT[fc.stage]}</span>` +
      `<span class="avg">${Math.round(fc.display)}分</span></div>`;
  }
  if (!e) return `<div class="cell closed" data-date="${ds}">${head}<span class="closedlab">データなし</span></div>`;
  const st = stageOf(e.avg);
  if (e.rating) {
    return `<div class="cell" data-date="${ds}" style="background:${STAGE_BG[st]}">${head}` +
      `<span class="badge" style="background:${STAGE_COLORS[st]}">${STAGE_SHORT[st]}</span>` +
      `<span class="avg">${Math.round(e.avg)}分</span><span class="note">評価のみ</span></div>`;
  }
  return `<div class="cell" data-date="${ds}" style="background:${STAGE_BG[st]}">${head}` +
    `<span class="badge" style="background:${STAGE_COLORS[st]}">${STAGE_SHORT[st]}</span>` +
    `<span class="avg">${Math.round(e.avg)}分</span></div>`;
}
function renderCalendar() {
  clampView();
  monthSelect.value = `${viewYear}-${viewMonth}`;
  const firstDow = new Date(viewYear, viewMonth - 1, 1).getDay();
  const daysInMonth = new Date(viewYear, viewMonth, 0).getDate();
  let html = "";
  for (let i = 0; i < firstDow; i++) html += `<div class="cell blank"></div>`;
  for (let d = 1; d <= daysInMonth; d++) html += cellHTML(fmt(viewYear, viewMonth, d));
  grid.innerHTML = html;
  grid.querySelectorAll(".cell[data-date]").forEach(c => {
    if (c.dataset.date === selectedDate) c.classList.add("sel");
    c.addEventListener("click", () => selectDate(c.dataset.date));
  });
  const list = monthList();
  const cur = viewYear * 100 + viewMonth;
  document.getElementById("navPrevMonth").disabled = cur <= list[0][0] * 100 + list[0][1];
  document.getElementById("navPrevYear").disabled = cur - 100 < list[0][0] * 100 + list[0][1];
  document.getElementById("navNextMonth").disabled = cur >= list[list.length - 1][0] * 100 + list[list.length - 1][1];
  document.getElementById("navNextYear").disabled = cur + 100 > list[list.length - 1][0] * 100 + list[list.length - 1][1];
}

/* ---------------- today (live) ----------------
   GitHub Actions が1時間ごとに assets/data/today-{land,sea}.json を更新する。
   表示日が「今日」のときだけ取得を試み、失敗・データなしなら従来表示にフォールバック。 */
function todayLocal() { return toDS(new Date()); }
const _todayCache = {};
function loadToday(p) {
  if (!_todayCache[p]) {
    _todayCache[p] = fetch(`assets/data/today-${p}.json?t=${Date.now()}`)
      .then(r => { if (!r.ok) throw new Error("load failed"); return r.json(); })
      .catch(() => null);
  }
  return _todayCache[p];
}
/* 日別表のセル描画（表示専用）：数値は値ごとのパステル地色、文字列はステータス表示 */
function dayCells(row, times) {
  return times.map(t => {
    const v = row[t];
    if (v === undefined || v === null) return `<td class="dim">·</td>`;
    if (typeof v === "number") return `<td class="num" style="background:${cellColor(v)}">${v}</td>`;
    return `<td class="status">${v}</td>`;
  }).join("");
}
function renderToday(ds, day) {
  const s = day.stats;
  const chips = s
    ? `<span class="chip stage" style="background:${STAGE_BG[stageOf(s.avg)]}">${STAGE_NAMES[stageOf(s.avg)]}</span>` +
      `<span class="chip">人気機種 平均 ${Math.round(s.avg)}分・最大 ${s.max}分</span>`
    : "";
  const order = STATS.meta.attractions[park].filter(a => day.rows[a]);
  const head = `<tr><th class="attr">アトラクション</th>${day.times.map(t => `<th>${t}</th>`).join("")}</tr>`;
  const body = order.map(a => {
    const row = day.rows[a];
    const cells = dayCells(row, day.times);
    return `<tr><td class="attr">${a}</td>${cells}</tr>`;
  }).join("");
  const fetched = day.fetched_at ? `（${day.fetched_at.slice(11, 16)} 取得）` : "";
  detailEl.innerHTML =
    `<h2>${jpDate(ds)} の待ち時間（${PARK_LABEL[park]}）</h2><div class="chips">${chips}</div>` +
    `<div class="tblwrap"><table class="day">${head}${body}</table></div>` +
    `<p class="sub" style="margin-top:8px">本日のライブデータ${fetched}。確定記録は翌日以降に反映されます。「·」は記録なし／運休・案内終了など。数値は分（公式アプリと数分ずれる場合があります）。</p>`;
  detailEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/* ---------------- detail ---------------- */
const _monthCache = {};
function loadMonth(p, month) {
  const key = p + "-" + month;
  if (!_monthCache[key]) {
    _monthCache[key] = fetch(`assets/data/disney-${p}-${month}.json`)
      .then(r => { if (!r.ok) throw new Error("load failed"); return r.json(); })
      .catch(() => null);
  }
  return _monthCache[key];
}
function jpDate(ds) {
  const dt = parseDS(ds);
  return `${dt.getFullYear()}年${dt.getMonth() + 1}月${dt.getDate()}日（${"日月火水木金土"[dt.getDay()]}）`;
}
async function selectDate(ds) {
  selectedDate = ds;
  grid.querySelectorAll(".cell").forEach(c => c.classList.toggle("sel", c.dataset.date === ds));
  if (ds === todayLocal()) {
    const t = await loadToday(park);
    if (selectedDate !== ds) return;
    const tday = t && t[ds];
    if (tday && tday.rows && Object.keys(tday.rows).length) { renderToday(ds, tday); return; }
  }
  const e = PARKS[park][ds];
  if (isForecastDate(ds)) {
    const fc = forecast(ds);
    if (!fc) { detailEl.innerHTML = `<h2>${jpDate(ds)}</h2><p class="msg">この日の予想は計算できませんでした。</p>`; return; }
    detailEl.innerHTML =
      `<h2>${jpDate(ds)} の混雑予想（${PARK_LABEL[park]}）</h2>` +
      `<div class="chips"><span class="chip stage" style="background:${STAGE_BG[fc.stage]}">${STAGE_NAMES[fc.stage]}</span>` +
      `<span class="chip">平均 ${Math.round(fc.display)}分（予想）</span></div>` +
      `<p class="sub">内訳：同じ曜日 ${fc.nSamples}件の最大・最小を除いた平均 ${fc.core.toFixed(1)}分 × 勢い補正 ${fc.momentum.toFixed(2)}` +
      (fc.cat !== "ordinary" ? ` × ${CAT_LABEL[fc.cat]}の補正係数 ${fc.factor.toFixed(2)}` : "") +
      `。あくまで過去の実績からの推定です。</p>`;
    detailEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
    return;
  }
  if (!e) { detailEl.innerHTML = `<h2>${jpDate(ds)}</h2><p class="msg">この日のデータはありません（元データに値がない日です）。</p>`; return; }
  if (e.rating) {
    const st = stageOf(e.avg);
    detailEl.innerHTML =
      `<h2>${jpDate(ds)}（${PARK_LABEL[park]}）</h2>` +
      `<div class="chips"><span class="chip stage" style="background:${STAGE_BG[st]}">${STAGE_NAMES[st]}</span>` +
      `<span class="chip">平均 ${Math.round(e.avg)}分</span></div>` +
      `<p class="msg">この日は評価のみの期間（2023年12月〜2025年9月）のため、時間帯別の表データがありません。平均は公開されていた混雑指標を人気機種平均の尺度に換算した値です。</p>`;
    return;
  }
  detailEl.innerHTML = `<h2>${jpDate(ds)}（${PARK_LABEL[park]}）</h2><p class="msg">読み込み中…</p>`;
  const data = await loadMonth(park, ds.slice(0, 7));
  if (selectedDate !== ds) return;
  const day = data && data[ds];
  if (!day) { detailEl.innerHTML = `<h2>${jpDate(ds)}（${PARK_LABEL[park]}）</h2><p class="msg">明細データを読み込めませんでした。</p>`; return; }
  const st = stageOf(e.avg);
  const chips = `<span class="chip stage" style="background:${STAGE_BG[st]}">${STAGE_NAMES[st]}</span>` +
    `<span class="chip">人気機種 平均 ${Math.round(e.avg)}分・最大 ${e.max}分</span>`;
  const order = STATS.meta.attractions[park].filter(a => day.rows[a]);
  const head = `<tr><th class="attr">アトラクション</th>${day.times.map(t => `<th>${t}</th>`).join("")}</tr>`;
  const body = order.map(a => {
    const row = day.rows[a];
    const cells = dayCells(row, day.times);
    return `<tr><td class="attr">${a}</td>${cells}</tr>`;
  }).join("");
  detailEl.innerHTML =
    `<h2>${jpDate(ds)} の待ち時間（${PARK_LABEL[park]}）</h2><div class="chips">${chips}</div>` +
    `<div class="tblwrap"><table class="day">${head}${body}</table></div>` +
    `<p class="sub" style="margin-top:8px">「·」は記録なし／運休・案内終了など。数値は分（公式アプリと数分ずれる場合があります）。</p>`;
}

/* ---------------- init ---------------- */
document.getElementById("metaLine").textContent =
  `ランド・シー各 ${STATS.meta.days.land.toLocaleString()}日分（2023年12月〜${LAST.replace(/-/g, "/")} の実績＋${FORECAST_END.slice(0, 4)}年12月31日までの混雑予想）。日付タップで時間帯別の表が見られます。`;
document.querySelectorAll(".tabs button").forEach(b => {
  b.addEventListener("click", () => {
    park = b.dataset.park;
    document.querySelectorAll(".tabs button").forEach(x => x.classList.toggle("on", x === b));
    renderCalendar();
    if (selectedDate) selectDate(selectedDate);
  });
});
document.getElementById("navPrevYear").addEventListener("click", () => shiftMonth(-12));
document.getElementById("navPrevMonth").addEventListener("click", () => shiftMonth(-1));
document.getElementById("navNextMonth").addEventListener("click", () => shiftMonth(1));
document.getElementById("navNextYear").addEventListener("click", () => shiftMonth(12));
monthSelect.addEventListener("change", () => {
  const [y, m] = monthSelect.value.split("-").map(Number);
  viewYear = y; viewMonth = m;
  renderCalendar();
});
const TODAY = todayLocal();
const INIT_DATE = TODAY >= FIRST && TODAY <= FORECAST_END ? TODAY : LAST;
viewYear = Number(INIT_DATE.slice(0, 4));
viewMonth = Number(INIT_DATE.slice(5, 7));
renderMonthOptions();
renderCalendar();
selectDate(INIT_DATE);
