// 曲谱 v5 的演出界面：和两 Deck 的演出页（live.js）同一套东西，排成四台 Deck。
//
// 自上而下：全场位置 / 主速 / 当前场景 / 暂停、跳转 → 场景条 → 整首曲子（每台 Deck 一行：它现在放的、或者下一段要放的
// 那首原曲的整首波形，标出这套谱要放的那一段、hot cue、播放头；点哪从哪放）→ 每台 Deck 的滚动波形（播放头在正中）
// → 调音台（旋钮、推子、电平，拖动 = 手动接管）+ 现在的 EQ 操作 + 接下来的动作
// → 每台 Deck 的 EQ / Filter / 推子曲线（谱，带场景和全场小节的标尺、缩放）→ 当前场景的策略。
//
// - 波形是原曲的波形（蓝 = 低频、绿 = 中频、白 = 高频，wavedraw.js），片段放到哪、loop 转几圈，波形就照那样摆。
// - 旋钮、推子、电平、Deck 的状态、动作做完没有，全部来自引擎报的状态和回执；曲线是谱（编译出的 chart）。
//   游标在两次状态之间按速度外推（只有游标）。
// - 旋钮、推子、电平表就是 live.js 里那几个部件；这里只管四 Deck 的排法和全场小节轴。

import { drawTriBand, drawStack, overviewColumns, WAVE_COLORS, OVERVIEW_DIM } from "./wavedraw.js";
import { Knob, Fader, Meter, meterScale, BAND_HEX, FX_HEX, drawSeekHover, clockText } from "./live.js";
import {
  PARAM_ZH, BEATS, posText, posTextFine, barOf, durText, sceneAt, tempoAt, fmtBpm, clipAt, clipById, srcAt, laneAt, lanePoints,
  sceneRoles, EQ_CUT,
} from "./chart5.js";

const DECK_HEX = { 1: "#3d8bea", 2: "#dc7526", 3: "#27ae60", 4: "#9c7cec" };
const ZOOMS = [8, 16, 32, "scene", "ho"];
const ZOOM_ZH = { 8: "8 小节", 16: "16 小节", 32: "32 小节", scene: "整个场景", ho: "整个交接" };
const ZOOM_TIP = {
  scene: "一页 = 游标所在的那个场景，整个压进一页，前面带着上一个场景的最后几小节；下一个场景开始前几小节就提前翻过去（谱里场景怎么切，这里就怎么翻页；没写场景的那一段按交接分）",
  ho: "一页 = 一次主要的交接，从下一首进来到上一首走完，整个压进一页，前面带几小节；下一首进来之前几小节就提前翻过去（不管谱里场景怎么切）；两次交接之间的那一段自己一页",
};
// 「整个场景」「整个交接」是把一整段压进一页：一小节最窄压到这么宽（1440 宽的屏放得下 160 小节左右）；再长才分页。
// 用户要的：交接要一眼看全，小节压一压没关系
const MIN_BAR_PX = 5;
const CH_W = 74; // 调音台一个通道的宽（定宽：读数、效果的名字变了不撑开）
const LEAD_IN = 8; // 开演前留两小节（装载、摆旋钮）
const SPAN_S = 7; // 每台 Deck 的滚动波形：播放头两侧各 7 秒（音乐里的时间），四台同一比例
const STRATEGY = ["作用", "保留", "前景", "LOW", "MID/HIGH"];
const DECK_H = 68; // 每台 Deck 的滚动波形那一条的高
const TRACK_H = 72; // 整首曲子那一行的高
const TRACK_TOP = 16; // 整首波形上面留给字的一条（起播 / 停 / 选用哪一段）；波形最高画到这里
const TRACK_STRIP = 13; // 波形底边下面的一条（和 Prime 4 的概览一样）：hot cue 的小旗、最底下是播放进度的白线
const ARR = { left: 40, scene: 26, ho: 26, row: 28, gap: 3, time: 22 }; // 整套 set 的安排：场景一行 + 主要的交接一行 + 每台 Deck 一行 + 最底下一条时间刻度和进度条
const HO_HEX = "#f2b84b"; // 主要的交接（主线上一首接一首）
const LN = { ruler: 22, head: 20, row: 24, gap: 2, group: 7, band: 17 }; // 曲线每一行的高
const GRID_FADER = "#d3d8e2"; // 格子图上推子的线：浅灰的虚线（不用 Deck 的颜色——D1 的蓝和 LOW 的蓝分不开）
const GR = { src: 11, row: 13, max: 30, key: 15, filter: 22 }; // 元素格子图：最上面一条写原曲的小节号，下面一行一个声部（13–30 像素高：这一页上台数少就高一点）；key = 左边图例一行的高；filter = 底下 Filter 那一行的高
const LINE = { w: 4.5, edge: 8.5, thin: 3.5, dash: [11, 6] }; // 旋钮线的粗细：叠在格子上的（w，下面垫一道黑边 edge）、一行一条的（thin）；推子是虚线
// 亮着的格子的颜色：琥珀色的灯（像鼓机上亮着的那一步）。不用白 / 灰——HIGH 的线是白的、推子的线是浅灰的，压在白格子上分不出来；
// 蓝、绿是 LOW、MID 的线，紫是 Filter：琥珀和这几条线都不撞
const CELL_RGB = "224,160,44";
const STIPPLE = { tile: 4, dot: 1, rgba: "rgba(226,231,240,.46)" }; // 麻点：原曲里有这个声部、现在被切掉了（4 像素见方里对角两个 1 像素的点）
// 曲线各行的尺寸。一屏时（LN_ALL）和以前一样；两屏时的主屏（LN_MAIN）：标尺、组头、效果的带子加高，带子上的字加大，
// 格子可以长到更高，每台在这一页上有片段的 Deck 多一行「正在 / 下一步」（say；放不下就不要这一行，见 mainFit）
export const LN_ALL = { ...LN, say: 0, fxFont: 11, rulerFont: 10, rowMax: GR.max };
// 主屏上格子的高跟着窗口走：最高 rowMax；这一页展开的 Deck 多、放不下时可以压到 rowFloor（宁可压扁也要一眼看全，不滚动）；
// 压到 rowSay 以下就先把「正在 / 下一步」那几行让出来。这一页上没有片段的 Deck 组头只留一条细的（headOff）
export const LN_MAIN = { ...LN, ruler: 24, head: 27, headOff: 20, band: 23, say: 30, fxFont: 13, rulerFont: 12, rowMax: 44, rowFloor: 7, rowSay: 11 };
const MIXER_H = 428; // 调音台本来的高（style.css：.l5-midleft > .l5-mixer）
const MIXER_ZOOM_MAX = 1.7; // 两屏时主屏上的调音台最多放大到几倍（旋钮、推子、字一起）
const MIXER_SHARE = 0.36; // ……并且最多占窗口这么宽（剩下的给曲线）
const MAIN_PAD = 26; // 主屏：曲线那块面板的下边 + 页面的下边
const KEY_PARAMS = ["hi", "mid", "lo", "vol"]; // 叠在格子上的四条线（左边图例从上到下的顺序）
// 效果的带子按怎么接进去分三种颜色（左边组头里有图例）：发送（Echo / Delay / Reverb）、处理（插在通道 / 组 / 总输出上的）、采样
const FXC = { send: { rgb: "240,192,80", ink: "#f6dfa2", zh: "发送" }, proc: { rgb: "238,134,198", ink: "#f8cfe8", zh: "处理" }, sample: { rgb: "79,209,197", ink: "#c2f1ec", zh: "采样" } };
export const fxCat = (f) => (f.kind === "sample" ? "sample" : f.route === "send" ? "send" : "proc");
const PAGE_AHEAD = 0.25; // 一页的最后四分之一是「下一页的开头」：游标走到那里就翻页，所以后面至少四分之一页要做的事一直看得到
const LANE_PARAMS = ["hi", "mid", "lo", "filter", "vol"]; // 和调音台上从上到下一样
const LANE_ZH = { hi: "HIGH", mid: "MID", lo: "LOW", filter: "FILTER", vol: "推子" };
const BG = "#0b0d11";
const STATE_ZH = {
  idle: "没在放", preparing: "准备中：装载、摆旋钮", prerun: "准备中：静音预运行", running: "", pausing: "暂停中…", paused: "已暂停",
  stopping: "停止中…", done: "整场放完了",
};

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "style") e.style.cssText = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  put(e, kids);
  return e;
}

// append 的空值安全版：数组摊平，null / false 跳过（原生 append 会把它们写成字）
function put(node, ...kids) {
  for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : document.createTextNode(String(c)));
}

// 内容没变就不碰 DOM
function setText(node, text) {
  if (node._t !== text) { node._t = text; node.textContent = text; }
}
function setClass(node, cls) {
  if (node._c !== cls) { node._c = cls; node.className = cls; }
}

function chip(d) { return el("span", { class: `l5-chip d${d}` }, String(d)); }

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ------------------------------------------------------------------ 单位（谱上的单位 ↔ 旋钮的钟点位 ↔ Mixxx 的原生值）

// EQ：谱上是 dB（-25 = 7 点，全切；0 = 12 点；+6 = 5 点），钟点位和 live.js 的 eqHours 是同一条曲线
export const eqHours = (db) => (db <= EQ_CUT ? -5 : db >= 0 ? Math.min(5, (db / 6) * 5) : -5 * Math.min(1, Math.pow(db / -25, 1 / 1.56)));
export const eqDb = (h) => (h <= -4.97 ? EQ_CUT : h >= 0 ? (Math.min(5, h) / 5) * 6 : -25 * Math.pow(-h / 5, 1.56));
// 曲线行里的纵坐标 0..1 = 旋钮转角（7 点在下、12 点在中间、5 点在上；Filter 中线 = 关；推子 = 推子位置）——和两 Deck 的时间线一样
export function laneFrac(param, v) {
  if (param === "vol") return clamp(v, 0, 1);
  if (param === "filter") return clamp((v + 1) / 2, 0, 1);
  return (eqHours(v) + 5) / 10;
}
// 谱上的单位 → live.js 的旋钮 / 推子吃的原生值（拖动时先照手上的值画，引擎报回来再换成实际的）
export function nativeOf(param, v) {
  if (param === "vol") return v <= 0 ? 0 : v >= 1 ? 1 : (Math.pow(10, v - 1) - 0.1) / 0.9;
  if (param === "filter") return 0.5 + clamp(v, -1, 1) / 2;
  return v <= EQ_CUT ? Math.pow(10, EQ_CUT / 20) : Math.pow(10, v / 20);
}
const laneColor = (param, d) => (param === "vol" ? DECK_HEX[d] : param === "filter" ? "#c9a6ff" : BAND_HEX[param]);

// ------------------------------------------------------------------ 波形：全场第 g 拍这台 Deck 读到原曲哪里

// 原曲第 src 拍在文件的第几秒
const srcSec = (clip, src) => (clip.t0 || 0) + (src * 60) / clip.bpm;

// 全场 [g0, g1) 这一小段对应的波形（三段各取最大）；没有声音的地方（片段外、文件外）= null
export function waveCol(clip, wf, g0, g1) {
  if (g0 < clip.start - 1e-9 || g0 >= clip.stop) return null;
  const s = srcAt(clip, g0);
  if (s === null) return null;
  const ta = srcSec(clip, s), tb = ta + ((g1 - g0) * 60) / clip.bpm;
  let ia = Math.floor(ta * wf.rate), ib = Math.max(ia + 1, Math.floor(tb * wf.rate));
  ia = Math.max(0, ia); ib = Math.min(wf.n, ib);
  if (ia >= ib) return null;
  let lo = 0, mi = 0, hi = 0;
  for (let i = ia; i < ib; i++) {
    if (wf.low[i] > lo) lo = wf.low[i];
    if (wf.mid[i] > mi) mi = wf.mid[i];
    if (wf.high[i] > hi) hi = wf.high[i];
  }
  return [lo / 255, mi / 255, hi / 255];
}

// 一段里原曲的小节线落在全场哪些拍上：cb(全场拍, 原曲小节号, 是不是这一圈 / 这一段的头)
export function eachSrcBar(clip, gA, gB, cb, unit = BEATS) {
  for (const s of clip.segs || []) {
    if (!(s.g1 > s.g0) || s.g1 < gA || s.g0 > gB) continue;
    const laps = s.loop > 0 ? Math.ceil((s.g1 - s.g0) / s.loop - 1e-9) : 1;
    const j0 = s.loop > 0 ? Math.max(0, Math.floor((gA - s.g0) / s.loop)) : 0;
    for (let j = j0; j < laps; j++) {
      const lg0 = s.g0 + j * (s.loop || 0), lg1 = s.loop > 0 ? Math.min(s.g1, lg0 + s.loop) : s.g1;
      if (lg0 > gB) break;
      // 这一圈里原曲的第 k 个单位（小节 / 拍）：src = s.src + (g - lg0)
      const k0 = Math.ceil((s.src + Math.max(0, gA - lg0)) / unit - 1e-9);
      for (let k = k0; ; k++) {
        const g = lg0 + (k * unit - s.src);
        if (g > lg1 - 1e-9 || g > gB) break;
        if (g >= lg0 - 1e-9) cb(g, k, Math.abs(g - lg0) < 1e-9);
      }
    }
  }
}

// 全场第 beat 拍是开演后第几秒（音乐里的时间）。速度图：BPM 对全场拍的分段直线，同一拍两个点 = 一下换速；
// 匀速变速的一段按积分算（和编译器的 TempoMap.sec_at 是同一个公式）
export function secAt(tempo, beat) {
  const pts = tempo && tempo.length ? tempo : [{ at: 0, bpm: 120 }];
  const x = Math.max(0, beat);
  const seg = (v0, v1, L, u) => { // 这一段长 L 拍、速度从 v0 匀速变到 v1：走到第 u 拍用了几秒
    if (u <= 0) return 0;
    if (Math.abs(v1 - v0) < 1e-9 || L <= 0) return (u * 60) / v0;
    const k = (v1 - v0) / L;
    return (60 / k) * Math.log((v0 + k * u) / v0);
  };
  if (x <= pts[0].at) return (x * 60) / pts[0].bpm;
  let t = (pts[0].at * 60) / pts[0].bpm;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1], L = b.at - a.at;
    if (L <= 0) continue;
    if (x <= b.at) return t + seg(a.bpm, b.bpm, L, x - a.at);
    t += seg(a.bpm, b.bpm, L, L);
  }
  const last = pts[pts.length - 1];
  return t + ((x - last.at) * 60) / last.bpm;
}

// 秒 → 「3:12」（一小时以上「1:03:12」）
export function clock(sec) {
  const s = Math.max(0, Math.floor(sec + 1e-6)), m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`;
}

// 原曲第 src 拍在这个片段里第一次放到是全场第几拍（这套谱不放这一段 = null）。loop：圈里的位置按第一圈算
export function globalOfSrc(clip, src) {
  for (const s of clip.segs || []) {
    if (!(s.g1 > s.g0)) continue;
    let g;
    if (s.loop > 0) {
      if (src < s.lsrc - 1e-9 || src >= s.lsrc + s.loop - 1e-9) continue;
      g = src >= s.src - 1e-9 ? s.g0 + (src - s.src) : s.g0 + (s.lsrc + s.loop - s.src) + (src - s.lsrc); // 从圈中间起播的：圈头要等转回来
    } else {
      if (src < s.src - 1e-9) continue;
      g = s.g0 + (src - s.src);
    }
    if (g < s.g1 - 1e-9) return Math.max(s.g0, g);
  }
  return null;
}

// 片段在原曲上用到的那几段（原曲的拍）：直放的一段、loop 的那一圈
export function clipSpans(clip) {
  const out = [];
  for (const s of clip.segs || []) {
    if (!(s.g1 > s.g0)) continue;
    out.push(s.loop > 0 ? { a: s.lsrc, b: s.lsrc + s.loop, loop: true, id: s.id, len: s.loop, g0: s.g0, laps: (s.g1 - s.g0) / s.loop }
      : { a: s.src, b: s.src + (s.g1 - s.g0), loop: false, id: s.id, kind: s.kind, g0: s.g0 });
  }
  return out;
}

// 这个片段要原曲的哪些元素（三个频段）：on = 一直在；off = 从头到尾切着（7 点）；in / out = 先切着后来放进来 / 先在后来切掉
export function clipBands(clip) {
  const out = {};
  for (const b of ["lo", "mid", "hi"]) {
    const pts = (clip.lanes || {})[b] || [];
    const cut = pts.map((p) => p.v <= EQ_CUT + 1e-6);
    out[b] = !pts.length || cut.every((c) => !c) ? "on" : cut.every((c) => c) ? "off" : cut[0] ? "in" : "out";
  }
  return out;
}

// 片段选用了原曲的哪一段（原曲的拍）：放到的最前面到最后面（直放的、loop 的那一圈都算）
export function clipPick(clip) {
  const sp = clipSpans(clip);
  if (!sp.length) return null;
  return { a: Math.min(...sp.map((x) => x.a)), b: Math.max(...sp.map((x) => x.b)) };
}

// ---- 元素格子图（谱上的元素表，曲谱规范 v5 第 14 节）：每个声部过完旋钮还剩多少，旋钮的线叠在格子上 ----

// 叠在格子上的旋钮线用的纵轴：按旋钮的钟点位匀着排——7 点（切）在最下面，12 点在 GRID_NOON 的高度，5 点（+6 dB）到顶；
// 推子 10 和 12 点在同一条线上（都是「全放过去」）
export const GRID_NOON = 0.82;
export function overlayFrac(param, v) {
  if (param === "vol") return clamp(v, 0, 1) * GRID_NOON;
  const h = eqHours(v);
  return h <= 0 ? GRID_NOON * (1 + h / 5) : GRID_NOON + (1 - GRID_NOON) * (h / 5);
}

// 格子图里一条线画在多高：r = 那一行（y、h），f = overlayFrac 的 0..1。四条线上下各错开一点（HIGH 最上、推子最下，
// 和左边图例的顺序一样），上下各留出错开的余量；param = null 取不错开的位置（右边的刻度用）
const GRID_SHIFT = { hi: -1.5, mid: -0.5, lo: 0.5, vol: 1.5 };
export function gridY(r, param, f) {
  const step = LINE.w + 1, pad = 1.5 * step + LINE.w / 2;
  const top = r.y + GR.src + pad, h = r.h - GR.src - 2 - 2 * pad;
  return top + (1 - f) * h + (param ? GRID_SHIFT[param] * step : 0);
}

// 原曲第 bar 小节（从 0 数）这个声部有多满（没有 = 0）。spans = [[从, 到（不含）, 0–1], …]
export function elemLevel(spans, bar) {
  for (const [a, b, lv] of spans || []) if (bar >= a && bar < b) return lv;
  return 0;
}

// Filter 放过去多少：[LOW, MID, HIGH]。往右拧（高通）先吃掉低频，拧过一半开始吃中频；往左拧（低通）先吃掉高频
export function filterPass(f) {
  const a = Math.abs(clamp(f, -1, 1));
  if (a < 0.02) return [1, 1, 1];
  const first = 1 - Math.min(1, a * 2), second = 1 - Math.max(0, a - 0.5) * 1.6;
  return f > 0 ? [first, second, 1] : [1, second, first];
}

// 旋钮放过去多少（0..1，不管这个声部本来有多满）= 三个频段的份额 × 那个频段过 EQ、Filter 以后剩多少，加起来，再乘推子那一道门。
// w = [LOW, MID, HIGH] 的份额；g = { lo, mid, hi：dB；filter：-1..1；vol：推子位置 0..1 }。
export function passThrough(w, g) {
  const pass = (db) => (db <= EQ_CUT ? 0 : Math.min(1, Math.pow(10, db / 20))); // 12 点以上 = 全放过去
  const fp = filterPass(g.filter || 0);
  const through = w[0] * pass(g.lo) * fp[0] + w[1] * pass(g.mid) * fp[1] + w[2] * pass(g.hi) * fp[2];
  return clamp(through * faderGate(g.vol), 0, 1);
}

// 推子对亮灭只是一道门：亮不亮主要看 EQ 和 Filter（EQ 全开的格子就该是亮的，推子在 6 还是 10 都一样）；
// 推子快拉到底才暗下来——门在 4 以上全开、0.5 以下全关；过完灯的那条曲线（LAMP），EQ 全开时推子 3 以上全亮、2 半亮、1 以下灭
export const FADER_GATE = { off: 0.05, full: 0.4 };
export function faderGate(v) {
  const x = clamp((clamp(v, 0, 1) - FADER_GATE.off) / (FADER_GATE.full - FADER_GATE.off), 0, 1);
  return x * x * (3 - 2 * x);
}

// 一个格子画成什么样：高 = 这个声部在原曲里有多满（满 / 中 / 弱）；亮 = 旋钮放过去多少。
// 原曲里有的格子都先铺一层麻点；放得过去的再盖上实心的灯——EQ 全开 = 实心亮，LOW 没开 = kick、bass 只剩麻点
// （原曲里有，现在听不到），开到一半 = 半透的灯底下还透着麻点。两样分开画，「原曲里弱」和「被切掉」不会看混。
// 亮度像一盏带调光的灯，不是照比例：剩不到两成算灭（kick 切掉 LOW 只剩一点「嗒」，算没有了），剩八成以上就全亮，中间渐变。
// 返回 { h：占这一行的多少（0..1）, a：灯的不透明度（灭 = 0）, lit：亮着没有 }
export const LAMP = { off: 0.2, full: 0.8 };
export function cellLook(level, through) {
  const x = clamp((clamp(through, 0, 1) - LAMP.off) / (LAMP.full - LAMP.off), 0, 1), s = x * x * (3 - 2 * x);
  const lit = s > 0.01;
  return { h: 0.2 + 0.8 * clamp(level, 0, 1), a: lit ? 0.3 + 0.7 * s : 0, lit };
}

// 整套 set 的时间刻度：隔一会儿一个（一分钟；长的 set 两分钟、五分钟），每个刻度是全场第几拍（变速的地方照速度图）。
// 返回 [{ beat, text }]，不含开头和结尾
export function timeTicks(chart) {
  const len = chart.length || 0, total = chart.duration || secAt(chart.tempo, len);
  if (!(len > 0) || !(total > 0)) return [];
  const step = total <= 16 * 60 ? 60 : total <= 40 * 60 ? 120 : 300;
  const out = [];
  for (let t = step; t < total - step * 0.25; t += step) {
    let a = 0, b = len;
    for (let i = 0; i < 40; i++) { const m = (a + b) / 2; if (secAt(chart.tempo, m) < t) a = m; else b = m; }
    out.push({ beat: (a + b) / 2, text: clock(t) });
  }
  return out;
}

// 「整个场景」「整个交接」这两档里，全场第 beat 拍所在的那一段（一页显示的就是它）。返回 { start, end, kind }：
// - mode "scene"：这一拍所在的场景（kind "scene"）；这里没写场景，就按交接分（同下），但不伸进旁边的场景；
// - mode "ho"：这一拍所在的主要交接——从下一首进来到上一首走完，几次叠着的并成一段（kind "ho"）；
//   不在交接里 = 上一次交接完到下一次交接开始的那一段（kind "gap"）。
// 直接接上的交接（零长度）不算一段，只当分界。
export function sectionAt(chart, beat, mode = "scene") {
  const len = chart.length || 0, b = Math.max(0, Math.min(beat, Math.max(0, len - 1e-6)));
  if (mode === "scene") {
    const s = sceneAt(chart, b);
    if (s) return { start: s.start, end: s.end, kind: "scene" };
  }
  const all = chart.handovers || [], hos = all.filter((h) => h.end > h.start);
  const inside = hos.filter((h) => b >= h.start && b < h.end);
  if (inside.length) {
    let a = Math.min(...inside.map((h) => h.start)), e = Math.max(...inside.map((h) => h.end));
    for (let grew = true; grew;) { // 和它叠着的也并进来
      grew = false;
      for (const h of hos) if (h.start < e && h.end > a && (h.start < a || h.end > e)) { a = Math.min(a, h.start); e = Math.max(e, h.end); grew = true; }
    }
    return { start: a, end: e, kind: "ho" };
  }
  let a = 0, e = len;
  for (const h of all) { if (h.end <= b) a = Math.max(a, h.end); if (h.start > b) e = Math.min(e, h.start); }
  if (mode === "scene") for (const s of chart.scenes || []) { if (s.end <= b) a = Math.max(a, s.end); if (s.start > b) e = Math.min(e, s.start); }
  return { start: a, end: Math.max(e, a + BEATS), kind: "gap" };
}

// 「整个场景」「整个交接」这两档里一页显示什么：游标所在的那一段，往前多带 lead 拍（上一段的最后几小节）。
// 翻页是提前的：游标走到「下一段开头前 lead 拍」，页面就换成下一段的——新曲子进来之前画面已经换好，
// 游标从左边走进交接，而不是走到最右边、新曲子进来的那一拍才突然跳（用户要的：给进曲留出空间，交接在画面中间）。
// lead 跟着那一段的长短走：24 小节以下 4 小节，96 小节以上 16 小节，中间 8 小节。
// 返回 { start, end, lead, sec }：start 可能在这一段开头之前（最早到第 0 拍）
export function sectionLead(sec) {
  const bars = (sec.end - sec.start) / BEATS;
  return (bars >= 96 ? 16 : bars >= 24 ? 8 : 4) * BEATS;
}
export function pageSection(chart, beat, mode = "scene") {
  const len = chart.length || 0;
  let sec = sectionAt(chart, beat, mode);
  for (let i = 0; i < 8 && sec.end < len - 1e-6; i++) { // 很短的一段后面紧跟着长的一段：一步翻到长的那一页，不连翻两次
    const nx = sectionAt(chart, sec.end + 1e-3, mode);
    if (!(nx.start >= sec.end - 1e-6 && beat >= nx.start - sectionLead(nx))) break;
    sec = nx;
  }
  const lead = sectionLead(sec);
  return { start: Math.max(0, sec.start - lead), end: sec.end, lead: Math.min(lead, sec.start), sec };
}

// 曲线一页一页地看：第 beat 拍落在哪一页（返回这一页左边是第几拍）。一页 span 拍，游标只在前 (1 - PAGE_AHEAD) 里走，
// 走到最后那一截就翻页，新的一页从游标这里开始——所以一页里的线不动，后面至少 PAGE_AHEAD 页要做的事一直看得到。
// base = 从哪一拍开始数页（全场 = 0；按场景看而场景比一页长 = 场景的开头）
// 两屏时主屏上放不放得下文字提示。avail：不放「场景的思路」那一条时，曲线那张图能有多高；logicH：那一条要占多高；
// needBusy：图上带着每台 Deck 的「正在 / 下一步」、三台 Deck 展开（格子压到还看得清的高）最少要多高；needEasy：两台展开、格子不压时。
// 先保 EQ 图，再保「正在 / 下一步」，最后才是场景的思路：忙的页上也都放得下，三样都放；
// 只在松的页上放得下，放「正在 / 下一步」（忙的页上这一行自己让出来）；再不够，文字提示只在第二屏上看。返回 { logic, says, h：图铺多高 }
export function mainFit(avail, logicH, needBusy, needEasy) {
  if (avail - logicH >= Math.max(needBusy, needEasy)) return { logic: true, says: true, h: avail - logicH };
  if (avail >= needEasy) return { logic: false, says: true, h: avail };
  return { logic: false, says: false, h: Math.max(0, avail) };
}

// 曲线的行从上到下排一遍。decks：用到的 Deck；packs：每台 Deck（0 = 进主输出的）的效果错开了几层（{ items, n }）；nEl：元素表里几个声部（0 = 没写元素表）；
// L：各行的尺寸（LN_ALL / LN_MAIN）；on：这一页上有片段的 Deck（格子图：别的只留组头）；rh：格子一行多高；sayH：「正在 / 下一步」那一行多高（0 = 不要）；
// thin(d)：这台不在这一页上的 Deck 组头能不能只留一条细的（主屏）。返回 { rows, y：排到多高, full：每台都展开、格子最矮时多高, rowMin, body }
export function layRows(decks, packs, nEl, L, on, rh, sayH, thin) {
  const rowMin = nEl ? Math.max(GR.row, Math.ceil((KEY_PARAMS.length * GR.key) / nEl)) : GR.row; // 声部少的谱：格子高一点，左边图例的四行要放得下
  const body = GR.src + nEl * rowMin + 2 + L.gap + GR.filter + L.gap; // 一台 Deck 展开时组头下面占多高（格子最矮时）
  let y = L.ruler + L.gap, full = y;
  const rows = [{ kind: "ruler", y: 0, h: L.ruler }];
  for (const d of [...decks, 0]) {
    const fx = packs.get(d);
    if (!d && !fx.items.length) continue;
    if (rows.length > 1) { y += L.group; full += L.group; }
    const off = !!d && nEl > 0 && !on.has(d); // 这一页没有它的片段：只留组头
    const hh = off && thin && thin(d) ? L.headOff : Math.max(L.head, 4 + fx.n * L.band);
    rows.push({ kind: "head", deck: d, y, h: hh, fx });
    y += hh + L.gap;
    full += hh + L.gap + (d && nEl ? body : 0);
    if (!d || off) continue;
    if (sayH) { rows.push({ kind: "say", deck: d, y, h: sayH }); y += sayH + L.gap; }
    if (nEl) {
      const gh = GR.src + nEl * rh + 2;
      rows.push({ kind: "grid", deck: d, y, h: gh, rh });
      y += gh + L.gap;
      rows.push({ kind: "param", deck: d, param: "filter", y, h: GR.filter });
      y += GR.filter + L.gap;
    } else for (const p of LANE_PARAMS) { rows.push({ kind: "param", deck: d, param: p, y, h: L.row }); y += L.row + L.gap; }
  }
  return { rows, y, full, rowMin, body };
}

export function pageStart(beat, span, base = 0) {
  const step = span * (1 - PAGE_AHEAD);
  return base + Math.floor(Math.max(0, beat - base) / step + 1e-9) * step;
}

// 游标匀着走：上一帧画在 shown，过了 dt 毫秒，引擎说现在该在 target（拍），速度 rate 拍 / 毫秒 → 这一帧画在哪。
// 引擎的拍是一块一块音频报上来的，每次和游标差几十毫秒：按速度往前走，再把差的慢慢补上（不一顿一跳）；
// 差得多了（卡住了）才直接过去。永远不往回走
export function glide(shown, target, dt, rate) {
  const b = shown + Math.max(0, Math.min(250, dt)) * rate;
  const err = target - b;
  if (Math.abs(err) > Math.max(1, 300 * rate)) return Math.max(shown, target);
  return Math.max(shown, b + err * (1 - Math.exp(-Math.max(0, dt) / 400)));
}

function fitText(g, text, maxW) {
  if (maxW <= 6) return "";
  if (g.measureText(text).width <= maxW) return text;
  let t = text;
  while (t.length > 1 && g.measureText(t + "…").width > maxW) t = t.slice(0, -1);
  return t.length > 1 ? t + "…" : "";
}

// 深色底上的小标签
function tag(g, text, x, y, color, right = false) {
  const tw = g.measureText(text).width;
  const lx = right ? x - tw - 6 : x + 4;
  g.fillStyle = "rgba(11,13,17,.82)";
  g.fillRect(lx - 3, y - 10, tw + 6, 13);
  g.fillStyle = color;
  g.fillText(text, lx, y);
}

const pixelRatio = () => Math.max(1, Math.min(3, window.devicePixelRatio || 1));

function sizeCanvas(c, w, h) {
  const dpr = pixelRatio();
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); c.style.height = `${h}px`;
  }
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return g;
}

export class Live5View {
  constructor(root, opts = {}) {
    this.root = root;
    root.classList.add("live5", "live");
    this.api = opts.api;
    this.onSeek = opts.onSeek || null;
    this.toast = opts.toast || (() => {});
    this.loadTrack = opts.loadTrack || null; // 曲库里的 id → Promise<波形>
    this.waves = new Map(); // 曲库 id → 波形（null = 还在下 / 没有）
    this.chart = null;
    this.engine = null;
    this.progress = null;
    this.zoom = "scene"; // 默认一页 = 一个场景：这一页整段不动，换场景才翻
    try {
      const z = localStorage.getItem("djs.l5.zoom");
      if (z) this.zoom = z === "scene" || z === "ho" ? z : ZOOMS.includes(+z) ? +z : "scene";
    } catch { /* 无痕窗口 */ }
    this.b0 = -LEAD_IN;
    this.ppb = 20;
    this.W = 0; // 曲线那张图的宽：一屏几拍按它算
    this.restBeat = 0; // 没在放的时候游标停在哪
    this.shown = null;
    this.decks = [1, 2]; // 这份谱用到的 Deck
    this.pending = {}; // 接管：每个旋钮最后要发的值（节流）
    this.localManual = {}; // 刚拖过、引擎还没报回来的
    this.localValue = {}; // 刚拖到的值（引擎报回来之前旋钮先照它画）
    this.returning = {};
    this.showPast = false;
    this.onScreen = opts.onScreen || null; // 「分两屏 / 合成一屏」按钮：开窗口、关窗口由外面（app.js）管
    this.screen = "all"; // 这个窗口显示哪一部分：all = 一屏全在这；main = 两屏时的主屏；second = 第二屏
    this.ln = LN_ALL;
    this.fitH = 0; // 主屏：曲线那张图铺多高（跟着窗口的高）
    this.saysOn = false; // 主屏：曲线里要不要每台 Deck 的「正在 / 下一步」那一行
    this.mz = 1;
    this._frame = this._frame.bind(this);
    this._build();
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(this.lplot);
    this._onDocDown = (ev) => { if (this.bubble && !this.bubble.contains(ev.target) && !ev.target.closest(".l5-jump")) this._closeBubble(); };
    this._onKey = (ev) => { if (ev.key === "Escape") this._closeBubble(); };
    document.addEventListener("pointerdown", this._onDocDown);
    document.addEventListener("keydown", this._onKey);
    this._onWin = () => { if (this.screen === "main") this._resize(true); }; // 主屏的版面跟着窗口的高走
    window.addEventListener("resize", this._onWin);
  }

  destroy() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this._ro.disconnect();
    document.removeEventListener("pointerdown", this._onDocDown);
    document.removeEventListener("keydown", this._onKey);
    window.removeEventListener("resize", this._onWin);
    for (const p of Object.values(this.pending)) clearTimeout(p.timer);
    this.root.innerHTML = "";
    this.root.classList.remove("live5", "live");
  }

  // ---------------------------------------------------------------- 搭 DOM

  _build() {
    const R = this.root;
    R.innerHTML = "";
    const stat = (label, cls) => {
      const v = el("b", { class: cls });
      return [el("span", { class: "l5-stat" }, el("span", { class: "l5-lab" }, label), v), v];
    };
    // 头：现在在哪（全场第几小节、第几分钟、多快、哪个场景的第几小节）+ 暂停 / 跳转
    const [posBox, pos] = stat("全场位置", "l5-pos");
    const [timeBox, time] = stat("Set 时间", "l5-time");
    this.timeEl = time;
    this.leftEl = el("span", { class: "l5-speed dim l5-left" });
    put(timeBox, this.leftEl);
    timeBox.title = "这套 set 放到第几分几秒 / 一共多长（音乐里的时间：倍速时走得比墙上的钟快）";
    const [bpmBox, bpm] = stat("主速", "l5-bpm");
    const [sceneBox, scene] = stat("场景", "l5-scene-name");
    this.posEl = pos; this.bpmEl = bpm; this.sceneEl = scene;
    this.speedEl = el("span", { class: "l5-speed dim hidden" });
    put(bpmBox, this.speedEl);
    this.sceneProg = el("span", { class: "l5-speed dim l5-sceneprog" });
    this.draftEl = el("span", { class: "badge warn hidden" }, "草稿");
    put(sceneBox, this.sceneProg, this.draftEl);
    sceneBox.classList.add("grow");
    this.stageEl = el("span", { class: "l5-stage" });
    this.pauseBtn = el("button", { class: "l5-pause", onclick: () => this._pauseResume() }, "⏸ 暂停");
    this.jumpBtn = el("button", { class: "l5-jump", onclick: () => this._askSeek(null, this.jumpBtn, true) }, "跳转…");
    // 分两屏：这个窗口只留 Set 安排图和 EQ / 效果（放大），其余的开到第二个窗口（拖到另一台显示器上）；再按一下合回一屏
    this.splitBtn = el("button", { class: "l5-split" + (this.onScreen ? "" : " hidden"), onclick: () => this.onScreen && this.onScreen(this.screen === "all" ? "split" : "merge") });
    this.lateEl = el("span", { class: "l5-late hidden" });
    this.toolsEl = el("span", { class: "l5-xtools" }); // 外面放进来的按钮（setTools）：两屏时主屏上的「停止 / 继续」挪到这一行，省一条的高
    // 整套 set 的安排（一张小图）+ 主要的交接（一行字，定高、不换行：字变长变短画面不跟着跳）
    put(R, el("div", { class: "panel l5-head" },
      el("div", { class: "l5-row l5-toprow" }, posBox, timeBox, bpmBox, sceneBox, this.stageEl, this.lateEl, this.toolsEl, this.pauseBtn, this.jumpBtn, this.splitBtn),
      this.arrEl = el("div", { class: "l5-arr" },
        this.arr = el("canvas", { class: "l5-arrc", role: "img", "aria-label": "整套 set 的安排：场景、主要的交接和每台 Deck 的片段。鼠标放上去看那一段的说明，点一下从那里放" }),
        this.atip = el("div", { class: "l5-tip l5-atip hidden" })),
      el("div", { class: "l5-horow" }, el("span", { class: "l5-kind main" }, "主要的交接"), this.hoEl = el("span", { class: "l5-ho" }))));

    // 整首曲子：每台 Deck 一行——它现在放的（或者下一段要放的）那首原曲的整首波形
    const legend = el("span", { class: "ho-legend", title: "Denon（Engine DJ）三频段波形：三段各自的音量叠在一起" }, "波形：",
      [["lo", "低频 LOW"], ["mid", "中频 MID"], ["hi", "高频 HIGH"]].map(([b, name]) => el("span", {}, el("i", { style: `background:${WAVE_COLORS[b]}` }), name)));
    this.tracksEl = el("div", { class: "l5-tracks" });
    this.ttip = el("div", { class: "l5-tip l5-atip hidden" });
    put(R, el("div", { class: "handoff l5-ov" },
      el("div", { class: "ho-head" }, el("b", {}, "整首曲子"),
        el("span", { class: "dim l5-ovhint" }, "框 = 选用的那一段 · 小旗 = hot cue · 亮 = 还没放 · 鼠标放上去看说明，点波形从那里放"),
        el("span", { class: "grow" }), legend),
      this.tracksEl, this.ttip));

    // 播放区：四台 Deck 的滚动波形（现在读到原曲哪里）。这里地方大，谱上写的「为什么这么排、EQ 为什么这么动」都写在这里：
    // 最上面一条是这个场景的思路（两行，定高）；每台 Deck 自己那一块写它的角色、说明、正在做什么、下一步做什么和为什么
    this.logicEl = el("div", { class: "l5-logic" });
    this.decksEl = el("div", { class: "live-decks" });
    put(R, this.logicEl, this.decksEl);

    // 调音台和 EQ / Filter / 推子的曲线并排：旋钮在左，它们的线在右（看着线，手边就是那个旋钮）。
    // 曲线（谱）一页一页地看——这一页不动，游标从左走到右，走到头翻下一页
    this.zoomBtns = {};
    // 曲线只显示正在放的那一页（不能用鼠标挪）：这一页不动，游标从左往右走；走到最后四分之一页（整个场景：走完这个场景）翻到下一页
    const tools = el("span", { class: "l5-tools" }, el("span", { class: "l5-lab", title: "曲线只显示正在放的那一页：这一页不动，游标从左往右走；走到最后四分之一页（「整个场景」：走完这个场景）自动翻到下一页" }, "一页"),
      ZOOMS.map((z) => (this.zoomBtns[z] = el("button", { class: "small", title: ZOOM_TIP[z] || null, onclick: () => this._setZoom(z) }, ZOOM_ZH[z]))));
    this.lnWhere = el("span", { class: "tl-where mono l5-lnwhere" });
    this.lgutter = el("div", { class: "l5-gutter l5-lgutter" });
    this.lcanvas = el("canvas", { class: "l5-canvas l5-lcanvas", role: "img", "aria-label": "每台 Deck 的 EQ、Filter、推子曲线（谱上写的），只显示正在放的那一页。点一下从那一小节放" });
    this.ltip = el("div", { class: "l5-tip hidden" });
    this.lplot = el("div", { class: "l5-plot" }, this.lcanvas, this.ltip);
    this.saysEl = el("div", { class: "l5-says" }); // 主屏：每台 Deck 的「正在 / 下一步」，一行压在曲线里它那一组的组头下面
    const lanes = this.lanesEl = el("div", { class: "timeline-live l5-lanes" },
      el("div", { class: "tl-head" }, el("b", {}, "EQ / Filter / 推子"),
        this.lnLegend = el("span", { class: "l5-lnlegend hidden" },
          el("span", {}, el("i", { class: "cell on" }), "亮 = 听得到"), el("span", {}, el("i", { class: "cell cut" }), "麻点 = 被切掉"),
          el("span", {}, el("i", { class: "cell low" }), "矮 = 原曲里弱")),
        this.lnHint = el("span", { class: "dim l5-lnhint" }, ""),
        el("span", { class: "grow" }), tools, this.lnWhere),
      this.lgridEl = el("div", { class: "l5-grid l5-lgrid" }, this.lgutter, this.lplot, this.saysEl));
    // 左边一列：调音台（实际的旋钮、推子、电平，拖动 = 接管），底下是接下来的动作和回执（补齐到和曲线一样高）。
    // 这一列定宽（跟着有几台 Deck 走，在 _buildDecks 里定）：字多字少不把曲线挤窄
    this.mixerEl = el("div", { class: "mixer l5-mixer", title: "旋钮 / 推子 / 电平都是从引擎读回的实际值。拖旋钮 / 推子 = 手动接管（只有它不再跟谱）；双击 = 下一拍回谱" });
    this.actsEl = el("div", { class: "l5-acts" });
    this.nowEl = el("span", { class: "l5-nowpos" });
    this.pastBtn = el("button", { class: "small", onclick: () => { this.showPast = !this.showPast; this._actSig = ""; this._renderActions(); } }, "回看更早的");
    this.midLeft = el("div", { class: "l5-midleft" }, this.mixerEl,
      el("div", { class: "panel l5-next" }, el("div", { class: "l5-h" }, "接下来", el("span", { class: "dim" }, "全场的动作 · 做完没有按回执"), el("span", { class: "grow" }), this.pastBtn), this.actsEl));
    put(R, el("div", { class: "l5-mid" }, this.midLeft, lanes));

    this._bindPlot(this.lcanvas);
    this.arr.addEventListener("mousemove", (ev) => { const r = this.arr.getBoundingClientRect(); this.arrHover = { x: ev.clientX - r.left, y: ev.clientY - r.top }; this._showArrTip(); this._kick(true); });
    this.arr.addEventListener("mouseleave", () => { this.arrHover = null; this.atip.classList.add("hidden"); this._kick(true); });
    this.arr.addEventListener("click", (ev) => {
      if (!this.chart || !this.onSeek) return;
      const r = this.arr.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
      const beat = this._arrBeatAt(x);
      if (beat === null) return;
      const sc = y < ARR.scene ? sceneAt(this.chart, beat) : null; // 点场景那一行：从场景的开头放
      const ho = y >= ARR.scene && y < ARR.scene + ARR.ho ? this._handoverAt(beat) : null; // 点交接那一行：从交接开始的地方放
      if (sc) this._askSeek(sc.start, { el: this.arr, x, y }, false, `场景 ${sc.no}${sc.name ? "「" + sc.name + "」" : ""}`);
      else if (ho) this._askSeek(ho.start, { el: this.arr, x, y }, false, `交接 ${ho.n}（${ho.from} → ${ho.to}）`);
      else this._askSeek(beat, { el: this.arr, x, y });
    });
    this._syncTools();
    this._syncSplit();
  }

  // 用到哪几台 Deck，就摆哪几台：滚动波形、调音台的通道
  _buildDecks() {
    // 整首曲子：每台 Deck 一行（标签 + 整首波形），和两 Deck 的交接概览同一个样子
    this.tracksEl.innerHTML = "";
    this.ov = {};
    for (const d of this.decks) {
      const r = { d, hoverX: null, clip: null, kind: el("span", { class: "l5-kind" }), name: el("span", { class: "ho-name" }),
        bar: el("span", {}), need: el("div", { class: "l5-need" }), canvas: el("canvas", { class: "ho-wave l5-twave" }) };
      r.canvas.addEventListener("mousemove", (ev) => { r.hoverX = ev.clientX - r.canvas.getBoundingClientRect().left; this._showTrackTip(r, "wave", ev); this._kick(true); });
      r.canvas.addEventListener("mouseleave", () => { r.hoverX = null; this.ttip.classList.add("hidden"); this._kick(true); });
      r.canvas.addEventListener("click", (ev) => {
        const x = ev.clientX - r.canvas.getBoundingClientRect().left;
        const g = this._trackBeatAt(r, x);
        if (g !== null) this._askSeek(g, { el: r.canvas, x, y: TRACK_H }, false, r.clip ? `${r.clip.id} 原曲第 ${Math.floor(this._trackSrcAt(r, x) / BEATS) + 1} 小节` : "");
      });
      r.label = el("div", { class: "ho-label" }, el("div", { class: "ho-title" }, el("span", { class: "deck-no", style: `background:${DECK_HEX[d]}` }, String(d)), r.kind, r.name),
        el("div", { class: "ho-bar mono" }, r.bar), r.need);
      r.label.addEventListener("mousemove", (ev) => this._showTrackTip(r, "label", ev)); // 名字、备注写不下的：鼠标放上去看全的
      r.label.addEventListener("mouseleave", () => this.ttip.classList.add("hidden"));
      r.root = el("div", { class: "ho-row l5-track" }, r.label, r.canvas);
      this.ov[d] = r;
      put(this.tracksEl, r.root);
    }
    this.trackImg = new Map(); // 整首波形的底图（素材 + 宽度 → 离屏 canvas），不用每帧重画
    this._deckGen = (this._deckGen || 0) + 1; // 换了谱 / 换了 Deck：各张图存着的那一层都作废
    this._strip = null;
    this._arrSig = "";

    this.decksEl.innerHTML = "";
    this.dp = {};
    for (const d of this.decks) {
      const o = { d, hoverX: null,
        title: el("span", { class: "deck-title" }, "（空）"), state: el("span", { class: "l5-dstate" }),
        role: el("span", { class: "l5-role hidden" }), note: el("span", { class: "l5-dnote" }),
        now: el("span", { class: "l5-dtxt" }), next: el("span", { class: "l5-dtxt" }), nextWhen: el("b", { class: "l5-dwhen" }),
        quiet: el("span", { class: "l5-quiet hidden", title: "这台 Deck 在放，但现在没出声（推子在底 / 被切掉了）" }, "没出声"),
        barEl: el("span", { class: "deck-bar" }, "–"), dots: [0, 1, 2, 3].map(() => el("i")), phrase: el("span", { class: "deck-phrase" }),
        bpm: el("span", { class: "deck-bpm" }, "–"), pitch: el("span", { class: "deck-pitch" }), time: el("span", { class: "deck-time" }),
        canvas: el("canvas", { class: "live-wave l5-wave" }) };
      o.canvas.addEventListener("mousemove", (ev) => { o.hoverX = ev.clientX - o.canvas.getBoundingClientRect().left; this._kick(true); });
      o.canvas.addEventListener("mouseleave", () => { o.hoverX = null; this._kick(true); });
      o.canvas.addEventListener("click", (ev) => {
        const r = o.canvas.getBoundingClientRect();
        const g = this._zoomBeatAt(ev.clientX - r.left, r.width);
        if (g !== null && g >= 0 && g < (this.chart.length || 0)) this._askSeek(g, { el: o.canvas, x: ev.clientX - r.left, y: r.height });
      });
      o.root = el("div", { class: `deck-live l5-deck d${d}` },
        el("div", { class: "deck-head" },
          el("span", { class: "deck-no", style: `background:${DECK_HEX[d]}` }, String(d)), o.title, o.state, o.quiet, o.role, o.note, el("span", { class: "grow" }),
          el("span", { class: "deck-beat" }, o.barEl, el("span", { class: "dots" }, o.dots), o.phrase),
          el("span", { class: "deck-tempo", title: "这份素材原曲的 BPM · 现在放得比原曲快 / 慢多少（现在的速度 = 头上的主速）" }, o.bpm, o.pitch), o.time),
        // 正在做什么、下一步做什么（谱上这一行写的为什么也在里面）。一行、定高，写不下的鼠标放上去看全的
        o.doing = el("div", { class: "l5-doing" },
          o.nowBox = el("span", { class: "l5-dseg" }, el("span", { class: "l5-dk" }, "正在"), o.now),
          o.nextBox = el("span", { class: "l5-dseg" }, el("span", { class: "l5-dk" }, "下一步"), o.nextWhen, o.next)),
        o.canvas);
      this.dp[d] = o;
      put(this.decksEl, o.root);
    }

    // 调音台：通道在两边、主输出在中间（两台时 CH MASTER CH；四台时 CH CH MASTER CH CH）
    const M = this.mixerEl;
    M.innerHTML = "";
    this.ch = {};
    const strips = [];
    for (const d of this.decks) strips.push(this._buildChannel(d));
    this.mvu = new Meter();
    this.overLamp = el("span", { class: "l5-over", title: "主输出超过了满刻度（几首叠着放、再加上回声这类效果）。声音引擎最后有限幅器压着，不会削破；一直亮着说明这一段排得太满，把推子 / EQ 让一让" }, "过载");
    this.overCount = el("div", { class: "l5-overn off" });
    this.masterDb = el("div", { class: "kv" }, "–");
    const master = el("div", { class: "master" }, el("div", { class: "ch-name" }, "MASTER"), el("div", { class: "kl" }, "主输出 dBFS"), this.overLamp, this.overCount,
      el("div", { class: "vu-wrap" }, meterScale(), this.mvu.root), this.masterDb);
    strips.splice(Math.ceil(this.decks.length / 2), 0, master);
    this.mixHint = el("div", { class: "l5-mixhint" }, el("div", {}, "拖旋钮 / 推子 = 手动接管"), el("div", {}, "只有拖的那一个不再跟谱 · 双击 = 下一拍回谱"));
    put(M, el("div", { class: "mixer-chs l5-chs", style: `grid-template-columns:${strips.map((s) => (s === master ? "50px" : `${CH_W}px`)).join(" ")}` }, strips), this.mixHint);
    // 左边这一列的宽 = 调音台的宽（每个通道 CH_W、主输出 50、中间的缝、两边的边）；只有两台 Deck 时不窄过 300（底下的字要放得下）
    this.midLeft.style.width = `${Math.max(300, this.decks.length * (CH_W + 4) + 50 + 18)}px`;
  }

  _buildChannel(d) {
    const col = DECK_HEX[d];
    const c = { d,
      k: { hi: new Knob("HIGH", "hi", BAND_HEX.hi, false, BAND_HEX.hi), mid: new Knob("MID", "mid", BAND_HEX.mid, false, BAND_HEX.mid),
        lo: new Knob("LOW", "lo", BAND_HEX.lo, false, BAND_HEX.lo), filter: new Knob("FILTER", "filter", "#c9a6ff") },
      fxA: new Knob("ECHO", "echo", FX_HEX, true), fxB: new Knob("REVERB", "reverb", FX_HEX, true),
      vu: new Meter(), fader: new Fader(col),
      clip: el("div", { class: "ch-gain" }), live: el("div", { class: "l5-chfx" }),
      back: el("div", { class: "l5-back off" }) };
    c.fxA.set(0); c.fxB.set(0);
    c.manualEl = el("span", { class: "l5-backlab" });
    put(c.back, c.manualEl,
      c.beatBtn = el("button", { class: "small", title: "下一拍起，用一拍回到谱上的位置", onclick: () => this._giveBack(d, null, "beat") }, "下一拍回谱"),
      c.barBtn = el("button", { class: "small", title: "下一小节起，用一拍回到谱上的位置", onclick: () => this._giveBack(d, null, "bar") }, "下一小节回谱"));
    for (const p of ["hi", "mid", "lo", "filter"]) this._dragKnob(c.k[p], d, p);
    this._dragFader(c.fader, d);
    c.root = el("div", { class: `channel l5-ch ch${d}` },
      el("div", { class: "ch-name", style: `color:${col}` }, `CH ${d}`, c.clip),
      el("div", { class: "ch-body" },
        el("div", { class: "ch-knobs" }, c.k.hi.root, c.k.mid.root, c.k.lo.root, c.k.filter.root),
        el("div", { class: "fader-row" }, c.vu.root, c.fader.root)),
      el("div", { class: "fx-row" }, c.fxA.root, c.fxB.root), // 发送的两个小旋钮放在通道底下（不撑宽旋钮那一列）
      c.live, c.back);
    this.ch[d] = c;
    return c.root;
  }

  // 总览 / 曲线左边的行头
  _buildGutters() {
    const L = this.lgutter;
    L.innerHTML = "";
    this.gLane = {};
    this.gHead = {};
    this.gKey = {};  // 图例上的读数：「deck.参数」→ 那个 span
    this.gLamp = {}; // 声部名旁边的小灯：deck → 每个声部一个
    const grid = this.elemRows.length > 0;
    // 图例的一条：一小段线（颜色、粗细、虚实和画在图上的一样）+ 名字 + 游标这一拍的读数
    const key = (d, p) => {
      const dash = grid && p === "vol", col = dash ? GRID_FADER : laneColor(p, d);
      const val = (this.gKey[`${d}.${p}`] = el("span", { class: "l5-kv" }, "–"));
      return el("span", { class: "l5-key" }, el("i", { class: "l5-kline" + (dash ? " dash" : ""), style: `color:${col}` }), el("span", { class: "l5-kn", style: `color:${col}` }, LANE_ZH[p]), val);
    };
    for (const r of this.lnRows) {
      const cell = el("div", { class: `l5-g l5-g-${r.kind}`, style: `top:${r.y}px;height:${r.h}px` });
      if (r.kind === "ruler") put(cell, el("span", { class: "dim" }, "全场小节"));
      else if (r.kind === "grid") { // 格子图：左边一列是四条线的图例，右边一列是声部名（最上面一条 = 原曲的小节号），名字后面一盏小灯
        const lamps = (this.gLamp[r.deck] = []);
        if (this.screen === "main") { // 主屏：字跟着格子的高走（格子高了字大，压扁了字小）
          cell.style.setProperty("--l5-kh", `${clamp(Math.floor((r.h - GR.src - 4) / KEY_PARAMS.length), 12, 20)}px`);
          cell.style.setProperty("--l5-eh", `${clamp(r.rh - 1, 7, 13.5)}px`);
        }
        put(cell, el("div", { class: "l5-gkeys", style: `top:${GR.src}px;height:${r.h - GR.src - 2}px` }, KEY_PARAMS.map((p) => key(r.deck, p))),
          el("span", { class: "l5-gsrc", style: `top:0;height:${GR.src}px` }, "原曲小节"),
          this.elemRows.map((e, i) => {
            const lamp = el("i", { class: "l5-lamp" });
            lamps.push(lamp);
            return el("span", { class: "l5-gel", style: `top:${GR.src + i * r.rh}px;height:${r.rh}px` }, e.name, lamp);
          }));
      }
      else if (r.kind === "say") cell.classList.add("l5-g-sayk"); // 「正在 / 下一步」那一行：字横跨行头和图（在 saysEl 里），这里空着
      else if (r.kind === "head") { // 组头：这一行画的是效果的带子——用到哪几种，后面各给一个色块
        const o = { who: el("span", { class: "l5-lwho" }) };
        const cats = new Set(r.fx.items.map((i) => fxCat(i.f)));
        put(cell, el("b", { style: r.deck ? `color:${DECK_HEX[r.deck]}` : "" }, r.deck ? `CH ${r.deck}` : "MASTER"), o.who,
          el("span", { class: "l5-fxkeys" }, Object.keys(FXC).filter((k) => cats.has(k)).map((k) =>
            el("span", { class: "l5-fxkey", style: `color:${FXC[k].ink}`, title: `${FXC[k].zh}效果的带子（淡的那一截 = 关掉以后的尾音）` }, el("i", { style: `background:rgb(${FXC[k].rgb})` }), FXC[k].zh))));
        this.gHead[r.deck] = o;
      } else {
        const o = { man: el("span", { class: "l5-vm hidden", title: "手动接管中" }, "手"), cell };
        put(cell, key(r.deck, r.param), o.man);
        this.gLane[`${r.deck}.${r.param}`] = o;
      }
      put(L, cell);
    }
    L.style.height = `${this.lnH}px`;
    // 主屏：每台 Deck 的「正在 / 下一步」（字和播放区每台 Deck 信息条上的是同一句，这里放大）
    this.saysEl.innerHTML = "";
    this.say = {};
    for (const r of this.lnRows) {
      if (r.kind !== "say") continue;
      const o = { now: el("span", { class: "l5-dtxt" }), next: el("span", { class: "l5-dtxt" }), nextWhen: el("b", { class: "l5-dwhen" }) };
      o.nowBox = el("span", { class: "l5-dseg" }, el("span", { class: "l5-dk" }, "正在"), o.now);
      o.nextBox = el("span", { class: "l5-dseg" }, el("span", { class: "l5-dk" }, "下一步"), o.nextWhen, o.next);
      o.root = el("div", { class: `l5-say d${r.deck}`, style: `top:${r.y}px;height:${r.h}px` }, o.nowBox, o.nextBox);
      this.say[r.deck] = o;
      put(this.saysEl, o.root);
    }
    for (const d of this.decks) if (this.dp && this.dp[d]) this.dp[d]._doSig = null; // 字下一帧重新写一遍（新搭的那几行还是空的）
    this._eqAt = 0; // 读数、小灯下一帧就写
  }

  // 左边图例上的读数（游标这一拍每条线在哪）和声部名旁边的小灯（这个声部现在过完旋钮还剩多少：亮 = 听得到，
  // 灭 = 被 EQ / Filter / 推子切掉了，空心 = 原曲这一小节没有它）。引擎在放、报了实际的旋钮（手动接管时和谱不一样）就按实际的
  _renderKeys(beat) {
    if (!this.chart || !this.gKey) return;
    for (const d of this.decks) {
      const c = this._deckClipAt(d, beat), ds = this._deckSt(d);
      const act = c && ds && ds.clip_id === c.id && ds.human ? ds.human : null;
      const g = {};
      for (const p of LANE_PARAMS) {
        const pv = c && laneAt(c, p, beat);
        g[p] = act && act[p] ? act[p].v : pv ? pv.v : null;
        const o = this.gKey[`${d}.${p}`];
        if (o) setText(o, g[p] === null ? "–" : this._say(p, g[p]).replace("7点(切)", "切"));
      }
      const lamps = this.gLamp[d];
      if (!lamps) continue;
      const els = c ? (this.assets[c.asset] || {}).elements || {} : {};
      const sb = c ? Math.floor(srcAt(c, beat) / BEATS + 1e-6) : -1;
      const gains = { lo: g.lo || 0, mid: g.mid || 0, hi: g.hi || 0, filter: g.filter || 0, vol: g.vol === null || g.vol === undefined ? 1 : g.vol };
      this.elemRows.forEach((e, i) => {
        const lv = sb >= 0 ? elemLevel(els[e.id], sb) : 0;
        const look = lv ? cellLook(lv, passThrough(e.w, gains)) : null;
        setClass(lamps[i], "l5-lamp" + (look ? (look.lit ? " on" : " cut") : ""));
        const a = look && look.lit ? look.a.toFixed(2) : "";
        if (lamps[i]._a !== a) { lamps[i]._a = a; lamps[i].style.opacity = a; }
      });
    }
  }

  // ---------------------------------------------------------------- 数据

  setChart(chart) {
    if (chart === this.chart) return;
    this.chart = chart && chart.clips ? chart : null;
    this.hover = null;
    this._actSig = "";
    this._sceneNo = undefined;
    this._tickBeat = undefined; // 换了谱：位置、场景那几个字下一帧重新写（同一个实例在首页和控制台之间搬）
    this._closeBubble();
    if (!this.chart) { this.tracksEl.innerHTML = ""; this.lgutter.innerHTML = ""; return; }
    this.restBeat = 0;
    this.shown = null;
    this.arrTicks = timeTicks(this.chart);
    // 每台 Deck 的片段（按起播排）、落在它身上的效果
    const used = new Set();
    this.deckClips = {};
    for (const c of this.chart.clips) { used.add(c.deck); (this.deckClips[c.deck] = this.deckClips[c.deck] || []).push(c); }
    for (const list of Object.values(this.deckClips)) list.sort((a, b) => a.start - b.start);
    this.decks = [...used].sort((a, b) => a - b);
    if (this.decks.length < 2) this.decks = [...new Set([...this.decks, 1, 2])].sort((a, b) => a - b);
    for (const c of this.chart.clips) this._wave(c);
    this.assets = Object.fromEntries((this.chart.assets || []).map((a) => [a.id, a])); // 整首多长、打击垫 1–8 在哪
    this._buildDecks();
    if (this.screen === "main" && this.W) this._fitMain(); // 换了谱：用几台 Deck、效果几层都可能变了，主屏的版面重新量
    this._relayout();
    this._renderState();
    this._kick(true);
  }

  // 这个片段的原曲波形（第一次要的时候去下，下好了重画）
  _wave(clip) {
    const id = clip.track_id;
    if (!id || !this.loadTrack) return null;
    if (!this.waves.has(id)) {
      this.waves.set(id, null);
      this.loadTrack(id).then((wf) => { if (wf && wf.n) { this.waves.set(id, wf); this._deckGen = (this._deckGen || 0) + 1; this._kick(true); } }).catch(() => {});
    }
    return this.waves.get(id);
  }

  _deckClipAt(d, g) {
    for (const c of this.deckClips[d] || []) if (g >= c.start && g < c.stop) return c;
    return null;
  }

  update(engine, progress) {
    const e = engine && engine.v5 && engine.status && (!this.chart || !engine.set || engine.set === this.chart.id) ? engine : null;
    this.progress = progress && progress.v5 ? progress : null;
    if (e) {
      const now = Date.now(), st = e.status, old = this.engine && this.engine.status;
      // 状态说的是哪一刻：引擎给的墙上时间；和这台机器的钟差太多（不是同一台）就按收到的时刻
      this.at = e.at && Math.abs(now - e.at) < 3000 ? e.at : now;
      if (!old || this.engine.from_beat !== e.from_beat || st.beat < old.beat - 0.01 || st.state !== old.state) this.shown = null; // 跳转 / 重新开始：游标直接过去
      // 停下以后引擎回到空闲、拍数归回起点：游标留在停下的地方（放完以后尾音还在走的那几拍不算，停在最后一小节的线上）
      if (st.state !== "idle") this.restBeat = this.chart && this.chart.length ? Math.min(st.beat, this.chart.length) : st.beat;
    }
    this.engine = e;
    this._renderState();
    this._kick(true);
  }

  // 没在放的时候游标该停在哪（「继续」会从这一拍接着放）：正在放时不管
  setRest(beat) {
    if (this._isLive() || typeof beat !== "number" || beat === this.restBeat) return;
    this.restBeat = beat;
    this._actSig = "";
    this._tickBeat = undefined;
    this._renderState();
    this._kick(true);
  }

  _status() { return this.engine ? this.engine.status : null; }
  // 引擎报的拍（不外推）：动作做到哪了按它算；没在放 = 上次停下的地方
  _engineBeat() { const st = this._status(); return st && st.state !== "idle" ? st.beat : this.restBeat; }
  _isLive() { const st = this._status(); return !!st && !["idle", "done"].includes(st.state); }
  _deckSt(d) { const st = this._status(); return (st && (st.decks || []).find((x) => x.deck_id === d)) || null; }

  // 游标现在在全场第几拍：引擎报的拍 + 从那一刻到现在走过的（只在 running 时走）
  _beatNow() {
    const st = this._status();
    if (!st || st.state === "idle") return this.restBeat;
    let b = st.beat;
    if (st.state === "running") {
      const now = Date.now(), rate = ((st.bpm || 0) * (this.engine.speed || 1)) / 60000; // 拍 / 毫秒
      const target = st.beat + Math.max(0, Math.min(1500, now - this.at)) * rate; // 状态断了最多往前推 1.5 秒，不会自己跑下去
      b = this.shown === null ? target : glide(this.shown, target, now - this.shownAt, rate); // 跳转 / 刚开始：直接过去；平时匀着走
      this.shown = b;
      this.shownAt = now;
    }
    return Math.min(b, (this.chart.length || b) + 64);
  }

  // ---------------------------------------------------------------- 尺寸、缩放、滚动

  _resize(force = false) {
    // 第二屏上没有曲线那张图（它在主屏）：给一个宽，翻页、状态照常算，只是不画
    const w = this.screen === "second" ? 1000 : Math.floor(this.lplot.clientWidth);
    if (this.screen === "main" && this.chart && w && this._fitMain()) force = true;
    if (!w || (w === this.W && !force)) { this._kick(true); return; }
    this.W = w;
    if (this.chart) { this._relayout(); this._kick(true); }
  }

  // 这个窗口显示哪一部分：all = 一屏；main = 两屏时的主屏（Set 安排图 + EQ / 效果，放大）；second = 第二屏（其余的）。
  // 两个窗口各连各的服务器，画的是同一份状态；哪些块在哪个窗口里显示由 style.css 的 .scr-main / .scr-second 定
  setScreen(mode) {
    mode = mode === "main" || mode === "second" ? mode : "all";
    if (mode === this.screen) return;
    this.screen = mode;
    const R = this.root;
    R.classList.toggle("scr-main", mode === "main");
    R.classList.toggle("scr-second", mode === "second");
    if (mode !== "main") {
      R.classList.remove("hint-logic");
      R.style.removeProperty("--l5-mz");
      this.fitH = 0; this.saysOn = false; this.mz = 1;
    }
    this._syncSplit();
    this._closeBubble();
    this.W = 0; // 版面换了：重新量、重新排
    this._resize(true);
    this._kick(true);
  }

  // 顶上那一行里放外面给的按钮（没有 = 清空）
  setTools(nodes) {
    this.toolsEl.replaceChildren(...(nodes || []).filter(Boolean));
  }

  _syncSplit() {
    const one = this.screen === "all";
    setText(this.splitBtn, one ? "⧉ 分两屏" : "⧉ 合成一屏");
    this.splitBtn.title = one ? "把演出画面分到两个窗口：这个窗口留 Set 安排图和 EQ / 效果（旋钮、字都放大），整首曲子、滚动波形、接下来的动作开到第二个窗口——把它拖到另一台显示器上"
      : "把第二个窗口关掉，全部回到这一个窗口里";
  }

  // 落在每台 Deck 上的效果错开几层（组头那一行多高跟着它）：换谱时算一次
  _fxPacks() {
    if (this._packs && this._packs.chart === this.chart) return this._packs.by;
    const by = new Map();
    for (const d of [...this.decks, 0]) {
      const list = (this.chart.fx || []).filter((f) => (d ? (f.decks || []).includes(d) : !(f.decks || []).length));
      const ends = [], items = [];
      for (const f of [...list].sort((a, b) => a.start - b.start)) { // 重叠的效果错开几层
        const end = f.end + (f.tail || 0);
        let lane = ends.findIndex((e) => e <= f.start + 1e-6);
        if (lane < 0) lane = ends.length;
        ends[lane] = end;
        items.push({ f, lane });
      }
      by.set(d, { items, n: Math.max(1, ends.length) });
    }
    this._packs = { chart: this.chart, by };
    return by;
  }

  _layRows(L, on, rh, sayH, thin) {
    return layRows(this.decks, this._fxPacks(), (this.chart.elements || []).length, L, on, rh, sayH, thin);
  }

  // 主屏：曲线那张图带着「正在 / 下一步」时最少要多高——n 台 Deck 展开（没写元素表的谱：每台都展开）、格子一行 rh 高，别的只留细的组头
  _plotNeed(n, rh) {
    const nEl = (this.chart.elements || []).length;
    const on = new Set(nEl ? this.decks.slice(0, n) : this.decks);
    const probe = this._layRows(LN_MAIN, on, 0, LN_MAIN.say, () => true);
    return probe.y + on.size * nEl * Math.max(rh, nEl ? 0 : probe.rowMin);
  }

  // 主屏的版面跟着窗口的高走：曲线那张图铺到窗口底；文字提示放不放得下（mainFit）；调音台放大到和曲线那一块一样高。
  // 只在窗口大小变了 / 换了谱 / 换了模式时算，放的时候版面不动。有变化返回 true（要重新排）
  _fitMain() {
    const R = this.root, had = R.classList.contains("hint-logic");
    R.classList.add("hint-logic"); // 量的时候当「场景的思路」那一条在：它在曲线上面，在不在直接决定曲线从哪开始
    const top = this.lgridEl.getBoundingClientRect().top + window.scrollY;
    const logicH = this.logicEl.offsetHeight + 8;
    const headH = top - this.lanesEl.getBoundingClientRect().top - window.scrollY; // 曲线那块面板的标题栏
    if (!had) R.classList.remove("hint-logic");
    const f = mainFit(window.innerHeight - (top - logicH) - MAIN_PAD, logicH, this._plotNeed(3, LN_MAIN.rowSay), this._plotNeed(2, GR.row));
    const h = Math.round(f.h);
    const wide = (MIXER_SHARE * R.clientWidth) / (parseFloat(this.midLeft.style.width) || 380); // 调音台本来多宽：_buildDecks 里按几台 Deck 定的
    const mz = Math.round(clamp(Math.min((h + headH + 12) / MIXER_H, wide), 1, MIXER_ZOOM_MAX) * 100) / 100;
    const changed = h !== this.fitH || f.says !== this.saysOn || f.logic !== had || mz !== this.mz;
    this.fitH = h; this.saysOn = f.says; this.mz = mz;
    R.classList.toggle("hint-logic", f.logic);
    R.style.setProperty("--l5-mz", String(mz));
    return changed;
  }

  // 「整个场景」「整个交接」：这一页显示的那一段（游标所在的那一段 + 前面带的几小节；快到下一段了就是下一段的页）。别的档 = null
  _section(beat) {
    return this.zoom === "scene" || this.zoom === "ho" ? pageSection(this.chart, beat, this.zoom) : null;
  }

  _span() { // 一屏几拍
    const s = this._section(this._beatNow());
    return s ? Math.max(BEATS, s.end - s.start) : this.zoom * BEATS;
  }

  _relayout() {
    if (!this.chart || !this.W) return;
    this.ppb = Math.max(MIN_BAR_PX / BEATS, this.W / this._span());
    this.elemRows = this.chart.elements || []; // 这套谱里出现过的声部（谱上的元素表）：格子图的行
    // 曲线的行：每台 Deck 一组（组头那一行画落在这台 Deck 上的效果），最后是进主输出的（采样、总输出的效果）
    const main = this.screen === "main";
    const L = (this.ln = main ? LN_MAIN : LN_ALL);
    // 格子图：这一页上没有片段的 Deck 只留组头那一行，省下来的高分给有片段的 Deck（格子变高，线看得更清楚）。
    // 一屏时整块的高不变（按「每台都展开、格子最矮」算好的），所以翻页时下面的东西不动；
    // 主屏上整块铺到窗口底（fitH）：格子的高 = 把剩下的高按「这一页有几台展开」分完（放不下就压扁，见 LN_MAIN）
    const nEl = this.elemRows.length;
    const on = this._decksOnPage();
    this._pageKey = [...on].join(",");
    let out;
    if (main) {
      const a = this.b0, b = this.b0 + this.W / this.ppb, packs = this._fxPacks();
      const thin = (d) => !packs.get(d).items.some((i) => i.f.end + (i.f.tail || 0) > a && i.f.start < b); // 它的效果（尾音）也不在这一页上
      const cells = on.size * nEl;
      const fit = (sayH) => (cells ? Math.floor((this.fitH - this._layRows(L, on, 0, sayH, thin).y) / cells) : 0);
      let sayH = this.saysOn ? L.say : 0, rh = fit(sayH);
      if (sayH && cells && rh < L.rowSay) { sayH = 0; rh = fit(0); } // 这一页展开的 Deck 多：先把「正在 / 下一步」让出来（第二屏上有）
      out = this._layRows(L, on, clamp(rh, L.rowFloor, L.rowMax), sayH, thin);
      this.lnH = Math.max(out.y, this.fitH);
    } else {
      const probe = this._layRows(L, on, 0, 0, null), nOff = this.decks.filter((d) => !on.has(d)).length;
      out = this._layRows(L, on, nEl && on.size ? Math.min(Math.max(GR.max, probe.rowMin), probe.rowMin + Math.floor((nOff * probe.body) / (on.size * nEl))) : probe.rowMin, 0, null);
      this.lnH = nEl ? Math.max(out.y, out.full) : out.y;
    }
    this.lnRows = out.rows;
    this._layGen = (this._layGen || 0) + 1; // 行重新排过了：曲线那张图的静态层要重画
    // 每条旋钮线画在哪：一行一条的（param 那种行），或者叠在格子图上的（HIGH / MID / LOW / 推子共用格子那一块的高）
    this.slots = [];
    for (const r of this.lnRows) {
      if (r.kind === "param") this.slots.push({ deck: r.deck, param: r.param, Y: (f) => r.y + 3 + (1 - f) * (r.h - 6), frac: laneFrac });
      else if (r.kind === "grid") for (const p of KEY_PARAMS) this.slots.push({ deck: r.deck, param: p, Y: (f) => gridY(r, p, f), frac: overlayFrac, color: p === "vol" ? GRID_FADER : null });
    }
    setText(this.lnHint, this.elemRows.length ? "" : "线 = 谱 · 游标上的点 = 实际（和谱不一样时两个都画）"); // 格子图：标题栏只留格子的图例（线的图例在左边一列；全的说明鼠标放到图例上看）
    this.lnLegend.title = this.lnHint.title = this.elemRows.length ? "一行一个声部、一格一小节（谱上的元素表）。格子的高 = 这个声部在原曲里有多满；亮 = 过完 EQ / Filter 还听得到多少——EQ 全开是实心亮的，被切掉的只剩麻点（LOW 没开：kick、bass 是麻点），开到一半是半亮；推子快拉到底时整台变暗。格子上面的小字是原曲的小节号；竖的点线 = 打 loop / 跳段的地方。线 = 旋钮：7 点在最下面，12 点和推子 10 在同一个高度（四条线上下错开一点，叠在一起时也分得出来）；哪条线是什么颜色看左边那一列，后面的字是游标这一拍的位置。声部名后面的小灯 = 现在这一拍。游标上的点 = 实际（和谱不一样时两个都画）。这张图只显示正在放的那一页" : "";
    this.lnLegend.classList.toggle("hidden", !this.elemRows.length);
    this._buildGutters();
    this._renderState();
    this._clampView();
  }

  // 这一页（画面上这一段）有片段的 Deck
  _decksOnPage() {
    const a = this.b0, b = this.b0 + this.W / this.ppb;
    return new Set(this.decks.filter((d) => (this.deckClips[d] || []).some((c) => c.stop > a + 1e-6 && c.start < b - 1e-6)));
  }

  _viewRange() {
    const span = this.W / this.ppb;
    const lo = -LEAD_IN, hi = Math.max(lo, (this.chart.length || 0) + BEATS - span);
    return [lo, hi, span];
  }

  _clampView() {
    const [lo, hi] = this._viewRange();
    this.b0 = Math.max(lo, Math.min(hi, this.b0));
  }

  _setZoom(z) {
    if (!this.chart) return;
    this.zoom = z;
    try { localStorage.setItem("djs.l5.zoom", String(z)); } catch { /* 无痕窗口 */ }
    this._relayout();
    this._followTo(this._beatNow());
    this._syncTools();
    this._kick(true);
  }

  // 翻页：曲线那一页是不动的，游标从左往右走；走到最后四分之一页时翻到下一页（一页一页地翻，不是一直往左滑），
  // 新的一页从游标这里开始。「整个场景」而且一屏放得下：这一页就是这个场景，换场景才翻
  _followTo(beat) {
    const [lo, hi, span] = this._viewRange();
    const s = this._section(beat);
    if (s && (s.end - s.start) * this.ppb <= this.W + 1) { this.b0 = Math.max(lo, Math.min(hi, s.start)); return; }
    this.b0 = Math.max(lo, Math.min(hi, pageStart(beat, span, s ? s.start : 0)));
  }

  _syncTools() {
    for (const z of ZOOMS) this.zoomBtns[z].classList.toggle("on", z === this.zoom);
  }

  // ---------------------------------------------------------------- 每帧

  _kick(dirty = false) {
    if (dirty) this.dirty = true;
    if (!this._raf && this.root.isConnected) this._raf = requestAnimationFrame(this._frame);
  }

  _frame() {
    this._raf = 0;
    if (!this.root.isConnected) return; // 页面换走了：停表，下次 update() 再开
    const st = this._status();
    const moving = !!st && st.state === "running";
    if (moving || this.dirty) this._raf = requestAnimationFrame(this._frame);
    if (!this.chart || !this.W || !this.lnRows) return;
    const beat = this._beatNow();
    if (moving || this.dirty) { // 曲线永远停在游标所在的那一页
      const sec = this._section(beat); // 换了一段（场景 / 交接）：一屏的小节数跟着变
      const key = sec ? `${sec.start}:${sec.end}` : "";
      if (key !== this._zoomKey) { this._zoomKey = key; if (sec) this._relayout(); }
      this._followTo(beat);
    }
    if (this.elemRows && this.elemRows.length && this.b0 !== this._drawnB0 && [...this._decksOnPage()].join(",") !== this._pageKey) this._relayout(); // 这一页上有片段的 Deck 变了
    if (!this.dirty && beat === this._drawnBeat && this.b0 === this._drawnB0) return;
    this.dirty = false;
    this._drawnBeat = beat;
    this._drawnB0 = this.b0;
    // 两屏：主屏只有 Set 安排图和曲线，第二屏只有整首曲子和滚动波形（没在这个窗口里的不画）
    if (this.screen !== "second") {
      // Set 安排图一秒最多变十来回（游标走得慢）：隔 80 毫秒看一次要不要重画，鼠标在上面时每帧看
      const now = performance.now();
      if (this.arrHover || this._arrSig === "" || now - (this._arrAt || 0) >= 80) { this._arrAt = now; this._drawArr(beat); }
      this._drawLanes(beat);
    }
    if (this.screen !== "main") { this._drawTracks(beat); this._drawDecks(beat); }
    const whole = Math.floor(beat);
    if (whole !== this._tickBeat) { this._tickBeat = whole; this._tick(beat); }
    const t = performance.now();
    if (!this._eqAt || t - this._eqAt > 250) { this._eqAt = t; this._renderDoing(beat); this._renderTime(beat); this._renderHandover(beat); this._renderKeys(beat); }
  }

  // Set 时间：放到第几分几秒 / 一共多长，还剩多久
  _renderTime(beat) {
    const total = this.chart.duration || secAt(this.chart.tempo, this.chart.length || 0);
    const now = Math.min(total, secAt(this.chart.tempo, Math.min(beat, this.chart.length || beat)));
    setText(this.timeEl, `${clock(now)} / ${clock(total)}`);
    setText(this.leftEl, `还剩 ${clock(Math.max(0, total - now))}`);
  }

  // 竖线：全场的小节线（够宽才画每一小节）
  _barLines(g, X, bA, bB, top, bottom) {
    const barPx = this._curPpb * BEATS;
    const step = barPx >= 14 ? 1 : barPx >= 7 ? 2 : barPx >= 3.5 ? 4 : 8;
    for (let bar = Math.max(0, Math.floor(bA / BEATS)); bar * BEATS <= bB; bar++) {
      if (bar % step) continue;
      const x = Math.round(X(bar * BEATS)) + 0.5;
      g.strokeStyle = bar % 8 === 0 ? "rgba(255,255,255,.13)" : "rgba(255,255,255,.05)";
      g.beginPath(); g.moveTo(x, top); g.lineTo(x, bottom); g.stroke();
    }
  }

  // ---------------------------------------------------------------- 整套 set 的安排（场景 + 每台 Deck 放什么）

  _arrBeatAt(x) {
    const w = this.arr.clientWidth - ARR.left, len = this.chart.length || 0;
    if (!w || !len || x < ARR.left) return null;
    const b = ((x - ARR.left) / w) * len;
    return b >= 0 && b < len ? b : null;
  }

  // 全场第 beat 拍落在哪一次交接里（没有 = null）；零长度的（直接接上）前后各让半小节好点中
  _handoverAt(beat) {
    return (this.chart.handovers || []).find((h) => beat >= h.start - (h.end > h.start ? 0 : 2) && beat < Math.max(h.end, h.start + 2)) || null;
  }

  _drawArr(beat) {
    const c = this.arr, w = c.clientWidth, ch = this.chart, len = ch.length || 1;
    if (!w) return;
    const top = ARR.scene + ARR.ho, rowsH = this.decks.length * (ARR.row + ARR.gap), ty = top + rowsH;
    const H = ty + ARR.time;
    const L = ARR.left, X = (b) => L + (b / len) * (w - L);
    const cur = sceneAt(ch, beat);
    // 这张图上游标走得很慢（整套 set 才走一个画面那么宽）：游标没挪一个屏幕像素、底下的时间（秒）没变、亮着的那几块没变，就不重画
    const dpr = pixelRatio(), hov = this.arrHover;
    const sig = [w, dpr, this._deckGen, Math.round(X(clamp(beat, 0, len)) * dpr), Math.floor(secAt(ch.tempo, clamp(beat, 0, len))), cur ? cur.no : 0,
      (ch.handovers || []).filter((x) => beat >= x.start && beat < x.end).map((x) => x.n).join("+"),
      this.decks.map((d) => (this._deckClipAt(d, beat) || {}).id || "").join(","), hov ? Math.round(hov.x) : ""].join("|");
    if (sig === this._arrSig) return;
    this._arrSig = sig;
    const g = sizeCanvas(c, w, H);
    g.clearRect(0, 0, w, H);
    g.textBaseline = "alphabetic";
    // 场景
    g.font = "bold 12px sans-serif";
    for (const s of ch.scenes || []) {
      const x0 = X(s.start), x1 = X(s.end);
      g.fillStyle = s.no % 2 ? "#1b2740" : "#2a2440";
      g.fillRect(x0, 0, x1 - x0 - 1, ARR.scene - 3);
      if (cur && cur.no === s.no) { g.strokeStyle = "#e8ecf3"; g.lineWidth = 1.5; g.strokeRect(x0 + 0.75, 0.75, x1 - x0 - 2.5, ARR.scene - 4.5); g.lineWidth = 1; }
      g.fillStyle = "#e8ecf3";
      const bar = String(barOf(s.start));
      g.font = "11px ui-monospace, Menlo, monospace";
      const bw = g.measureText(bar).width;
      g.font = "bold 12px sans-serif";
      g.fillText(fitText(g, `${s.no} ${s.name || ""}${s.draft ? "（草稿）" : ""}`, x1 - x0 - 16 - bw), x0 + 6, 16);
      g.fillStyle = "#8a92a3"; g.font = "11px ui-monospace, Menlo, monospace";
      g.fillText(bar, x1 - bw - 6, 16);
      g.font = "bold 12px sans-serif";
    }
    g.fillStyle = "#8a92a3"; g.font = "11px sans-serif";
    g.fillText("场景", 6, 16);
    g.fillText("交接", 6, ARR.scene + 16);
    g.fillText("时间", 6, ty + 15);
    // 主要的交接：橙色的一段 = 下一首进来到上一首交完；蓝线 = 换低频的那一拍。往下贯穿到 Deck 那几行：淡淡的一块，两头各一条细线
    const hoH = ARR.ho - 4;
    g.fillStyle = "rgba(255,255,255,.03)";
    g.fillRect(L, ARR.scene, w - L, hoH);
    for (const h of ch.handovers || []) {
      const x0 = X(h.start), x1 = Math.max(X(h.end), x0 + 4), live = beat >= h.start && beat < h.end;
      g.fillStyle = live ? "rgba(242,184,75,.17)" : "rgba(242,184,75,.09)";
      g.fillRect(x0, top, x1 - x0, rowsH);
      g.fillStyle = "rgba(242,184,75,.5)";
      g.fillRect(Math.round(x0), top, 1, rowsH);
      g.fillRect(Math.round(x1) - 1, top, 1, rowsH);
      g.fillStyle = live ? "rgba(242,184,75,.92)" : "rgba(242,184,75,.5)";
      g.fillRect(x0, ARR.scene, x1 - x0, hoH);
      const swap = h.swap !== null && h.swap !== undefined, xs = swap ? Math.round(X(h.swap)) : 0;
      if (swap) { g.fillStyle = "#5b8cff"; g.fillRect(xs - 1, ARR.scene, 3, ty - ARR.scene); } // 先画蓝线，字压在它上面（不让线把字切断）
      g.fillStyle = live ? "#1a1300" : "#ffe9bd"; g.font = "bold 12px sans-serif";
      const t = fitText(g, `交接 ${h.n}  ${h.from} → ${h.to}`, Math.max(x1 - x0, 0) - 10);
      if (t) g.fillText(t, x0 + 5, ARR.scene + 16);
      else { g.fillStyle = "#ffe2a6"; g.fillText(fitText(g, `交接 ${h.n}`, 70), x1 + 4, ARR.scene + 16); }
      if (swap) {
        const textEnd = t ? x0 + 5 + g.measureText(t).width : x0;
        g.font = "bold 10px sans-serif";
        const sw = g.measureText("换低频").width;
        if (xs + 5 > textEnd + 8 && xs + 5 + sw + 6 < x1) { // 蓝线右边写「换低频」：不压着前面的字、不出这一块
          g.fillStyle = "rgba(11,13,17,.82)";
          g.fillRect(xs + 3, ARR.scene + 4, sw + 6, hoH - 8);
          g.fillStyle = "#9db8ff";
          g.fillText("换低频", xs + 6, ARR.scene + 15);
        }
      }
    }
    // 每台 Deck：粗的色块 = 主线（这一首歌），细的 = 工具（循环、一句人声…）；浅一点的是 loop，底下的小条是效果；正在放的描一圈白边
    this.decks.forEach((d, i) => {
      const y = top + i * (ARR.row + ARR.gap), h = ARR.row;
      g.fillStyle = BG;
      g.fillRect(L, y, w - L, h);
      g.fillStyle = DECK_HEX[d];
      g.fillRect(4, y + 3, L - 10, h - 6);
      g.fillStyle = "#0b0d11"; g.font = "bold 12px sans-serif";
      const name = `D${d}`;
      g.fillText(name, 4 + (L - 10 - g.measureText(name).width) / 2, y + h / 2 + 4.5);
      for (const k of this.deckClips[d] || []) {
        const x0 = X(k.start), x1 = X(k.stop), live = beat >= k.start && beat < k.stop;
        const by = k.main ? y : y + 7, bh = k.main ? h : h - 14, bw = Math.max(2, x1 - x0 - 1);
        g.globalAlpha = live ? 1 : k.main ? 0.6 : 0.45;
        g.fillStyle = DECK_HEX[d];
        g.fillRect(x0, by, bw, bh);
        g.globalAlpha = 1;
        for (const sg of k.segs || []) { // loop：一圈一圈的竖线
          if (!(sg.loop > 0) || !(sg.g1 > sg.g0)) continue;
          g.fillStyle = "rgba(255,255,255,.22)";
          g.fillRect(X(sg.g0), by, X(sg.g1) - X(sg.g0), bh);
          g.fillStyle = "rgba(11,13,17,.55)";
          for (let q = sg.g0; q < sg.g1 - 1e-6; q += sg.loop) g.fillRect(Math.round(X(q)), by, 1, bh);
        }
        if (live && bw > 4) { g.strokeStyle = "rgba(255,255,255,.9)"; g.lineWidth = 1.5; g.strokeRect(x0 + 0.75, by + 0.75, bw - 1.5, bh - 1.5); g.lineWidth = 1; }
        // 色块上不写字（写不全）：粗的 = 主线，细的 = 工具；是哪一段、什么角色，鼠标放上去看
      }
      for (const f of ch.fx || []) {
        if (!(f.decks || []).includes(d)) continue;
        g.fillStyle = `rgb(${FXC[fxCat(f)].rgb})`;
        g.fillRect(X(f.start), y + h - 4, Math.max(2, X(f.end) - X(f.start)), 4);
      }
    });
    // 时间：每隔一会儿一个刻度（setChart 里算好的），底下一条进度条——放过的那一截是亮的
    const barY = ty + ARR.time - 6;
    const xp = X(Math.max(0, Math.min(beat, len))), xr = Math.round(xp);
    const total = ch.duration || secAt(ch.tempo, len);
    const now = clock(Math.min(total, secAt(ch.tempo, Math.max(0, Math.min(beat, len)))));
    g.font = "bold 11px ui-monospace, Menlo, monospace";
    const nw = g.measureText(now).width + 8, nx = xr + 5 + nw > w ? xr - 4 - nw : xr + 5; // 游标旁边写现在的时间：右边放不下就写在左边
    g.font = "10px ui-monospace, Menlo, monospace";
    for (const t of this.arrTicks || []) {
      const x = Math.round(X(t.beat)), tw = g.measureText(t.text).width;
      g.fillStyle = "rgba(255,255,255,.22)";
      g.fillRect(x, ty + 2, 1, ARR.time - 10);
      g.fillStyle = "#8a92a3";
      if (x + 4 + tw < w && (x + 4 + tw < nx - 3 || x + 4 > nx + nw + 3)) g.fillText(t.text, x + 4, ty + 12); // 和游标上的时间叠在一起的那个不写
    }
    g.fillStyle = "rgba(255,255,255,.1)";
    g.fillRect(L, barY, w - L, 4);
    // 放过的压暗、进度条、游标（上面一个小三角，底下写现在放到几分几秒）、悬停
    g.fillStyle = "rgba(0,0,0,.34)";
    g.fillRect(L, 0, Math.max(0, xp - L), ty);
    g.fillStyle = "#e8ecf3";
    g.fillRect(L, barY, Math.max(0, xp - L), 4);
    g.fillStyle = "#fff";
    g.fillRect(xr - 1, 0, 3, H - 6);
    g.beginPath(); g.moveTo(xr - 6, 0); g.lineTo(xr + 7, 0); g.lineTo(xr + 0.5, 7); g.closePath(); g.fill();
    g.font = "bold 11px ui-monospace, Menlo, monospace";
    g.fillStyle = "#fff";
    g.fillRect(nx, ty + 1, nw, 14);
    g.fillStyle = "#0b0d11";
    g.fillText(now, nx + 4, ty + 12);
    const hv = this.arrHover; // 悬停：一条细线，底下那一行写鼠标这里是 set 的几分几秒；这一段是什么写在旁边的说明里（_showArrTip）
    const hb = hv ? this._arrBeatAt(hv.x) : null;
    if (hb !== null) {
      const hx = Math.round(hv.x), ht = clock(secAt(ch.tempo, hb));
      g.fillStyle = "rgba(255,255,255,.75)";
      g.fillRect(hx, 0, 1, H);
      g.font = "bold 11px ui-monospace, Menlo, monospace";
      const hw = g.measureText(ht).width + 8, hx0 = hx + 4 + hw > w ? hx - 3 - hw : hx + 4;
      g.fillStyle = "#2b3550";
      g.fillRect(hx0, ty + 1, hw, 14);
      g.strokeStyle = "rgba(255,255,255,.55)"; g.lineWidth = 1;
      g.strokeRect(hx0 + 0.5, ty + 1.5, hw - 1, 13);
      g.fillStyle = "#e8ecf3";
      g.fillText(ht, hx0 + 4, ty + 12);
    }
  }

  // 安排图上鼠标底下是什么：场景 / 交接 / 哪台 Deck 的哪个片段（那台 Deck 这里没有片段 = deck；别的 = none）
  _arrTarget(hv) {
    const beat = this._arrBeatAt(hv.x);
    if (beat === null) return null;
    const top = ARR.scene + ARR.ho;
    if (hv.y < ARR.scene) { const sc = sceneAt(this.chart, beat); return sc ? { kind: "scene", sc, beat, key: `s${sc.no}` } : { kind: "none", beat, key: "n" }; }
    if (hv.y < top) { const ho = this._handoverAt(beat); return ho ? { kind: "ho", ho, beat, key: `h${ho.n}` } : { kind: "none", beat, key: "n" }; }
    const row = Math.floor((hv.y - top) / (ARR.row + ARR.gap));
    if (row < 0 || row >= this.decks.length) return { kind: "none", beat, key: "n" };
    const d = this.decks[row], k = this._deckClipAt(d, beat);
    return k ? { kind: "clip", d, k, beat, key: `c${k.id}` } : { kind: "deck", d, beat, key: `d${d}` };
  }

  // 安排图上的说明：色块上写不下的都在这里（这一段是哪首、什么角色、谱上的备注、全场哪几小节、用原曲哪一段、要哪些元素、挂了什么效果）
  _showArrTip() {
    const T = this.atip, hv = this.arrHover;
    const t = hv && this.chart ? this._arrTarget(hv) : null;
    if (!t) { T.classList.add("hidden"); return; }
    const key = `${t.key}:${Math.floor(t.beat / BEATS)}`;
    if (key !== this._atipKey) {
      this._atipKey = key;
      this._atipTime = el("div", { class: "l5-tip-t" });
      T.replaceChildren(this._atipTime, ...this._arrTipLines(t).filter(Boolean));
    }
    // 第一行：鼠标这里是 set 的什么时间、全场第几小节第几拍（跟着鼠标变）
    setText(this._atipTime, `set 时间 ${clock(secAt(this.chart.tempo, t.beat))} · 全场 ${posText(t.beat)}`);
    T.classList.remove("hidden");
    const w = this.arr.clientWidth, tw = T.offsetWidth;
    T.style.left = `${Math.max(2, Math.min(w - tw - 2, hv.x + 14))}px`;
    T.style.top = `${hv.y + 20}px`;
  }

  // 一个片段的完整说明（安排图的色块、整首曲子那一行左边的字上都用它）。beat = 鼠标指着全场第几拍（没有 = null：不写「点一下从这里放」）
  _clipTipLines(k, d, beat) {
    const ch = this.chart, B = BEATS, asset = this.assets[k.asset] || {};
    const head = (...kids) => el("div", { class: "l5-tip-h" }, kids);
    const row = (label, ...kids) => el("div", { class: "l5-tip-r" }, el("span", { class: "l5-tip-k" }, label), el("span", {}, kids));
    const at = beat === null ? Math.max(k.start, Math.min(this._beatNow(), k.stop - 1e-3)) : beat; // 没指着哪一拍：按现在（还没放到 = 它起播时）的角色
    const sr = sceneRoles(ch, sceneAt(ch, at), at)[d];
    const role = sr && sr !== "待命" ? sr : k.role || "";
    const srcBar = (x) => Math.floor(x / B + 1e-6) + 1;
    const pick = k._pick || (k._pick = clipPick(k)), spans = k._spans || (k._spans = clipSpans(k)), bands = clipBands(k);
    const laps = (n) => (Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : n.toFixed(1));
    const moves = [
      ...spans.filter((sp) => sp.loop).map((sp) => `Loop：原曲第 ${srcBar(sp.a)} 小节起 ${durText(sp.len)} × ${laps(sp.laps)} 圈`),
      ...spans.filter((sp) => sp.kind === "jump" && sp.g0 > k.start).map((sp) => `跳到原曲第 ${srcBar(sp.a)} 小节`)];
    const BZ = { lo: "LOW", mid: "MID", hi: "HIGH" }, say = { on: "", off: "（不要：从头到尾切着）", in: "（先切着，后来放进来）", out: "（先在，后来切掉）" };
    const fx = (ch.fx || []).filter((f) => (f.decks || []).includes(d) && f.start < k.stop && f.end > k.start);
    const cues = asset.hotcues || [];
    return [head(el("span", { class: "l5-chip d" + d }, String(d)), ` ${k.id} ${k.title}`, el("span", { class: `l5-kind ${k.main ? "main" : "tool"}` }, k.main ? "主线" : "工具"),
        role ? el("span", { class: "l5-role" }, role) : null),
      k.note ? row("说明", k.note) : null,
      row("全场", k.stop > k.start + 1e-6 ? `第 ${barOf(k.start)}–${barOf(k.stop - 0.5)} 小节（${durText(k.stop - k.start)}）· ${clock(secAt(ch.tempo, k.start))} – ${clock(secAt(ch.tempo, k.stop))}` : `第 ${barOf(k.start)} 小节`),
      row("原曲", (pick ? `选用第 ${srcBar(pick.a)}–${Math.max(srcBar(pick.a), Math.ceil(pick.b / B - 1e-6))} 小节` : "") + (asset.bars ? ` · 整首 ${Math.floor(asset.bars)} 小节` : "") + ` · ${fmtBpm(k.bpm)} BPM`),
      moves.length ? row("怎么放", moves.join("；")) : null,
      row("要", ["lo", "mid", "hi"].map((b) => BZ[b] + say[bands[b]]).join(" · ")),
      fx.length ? row("效果", fx.map((f) => `${f.id} ${f.name}（${posText(f.start)}–${posText(f.end)}）`).join("、")) : null,
      cues.length ? row("Hot cue", cues.map((c) => `${c.pad} ${c.name}`).join(" · ")) : null,
      beat !== null && this.onSeek ? el("div", { class: "dim l5-tip-go" }, `点一下：从全场第 ${barOf(beat)} 小节放（原曲第 ${srcBar(srcAt(k, beat))} 小节）`) : null];
  }

  _arrTipLines(t) {
    const ch = this.chart, B = BEATS;
    const head = (...kids) => el("div", { class: "l5-tip-h" }, kids);
    const row = (label, ...kids) => el("div", { class: "l5-tip-r" }, el("span", { class: "l5-tip-k" }, label), el("span", {}, kids));
    const span = (a, b) => (b > a + 1e-6 ? `第 ${barOf(a)}–${barOf(b - 0.5)} 小节（${durText(b - a)}）· ${clock(secAt(ch.tempo, a))} – ${clock(secAt(ch.tempo, b))}` : `第 ${barOf(a)} 小节`);
    const go = (text) => (this.onSeek ? el("div", { class: "dim l5-tip-go" }, text) : null);
    const here = `全场第 ${barOf(t.beat)} 小节`;
    if (t.kind === "scene") {
      const sc = t.sc, roles = sceneRoles(ch, sc), st = sc.strategy || {};
      const b0 = tempoAt(ch, sc.start), b1 = tempoAt(ch, sc.end - 1e-6);
      return [head(`场景 ${sc.no}${sc.name ? " " + sc.name : ""}`, sc.draft ? el("span", { class: "badge warn" }, "草稿") : null),
        row("全场", span(sc.start, sc.end)),
        row("主速", fmtBpm(b0) + (Math.abs(b1 - b0) > 0.05 ? ` → ${fmtBpm(b1)}` : "") + " BPM"),
        row("Deck", this.decks.map((d) => `D${d} ${roles[d] || "待命"}`).join(" · ")),
        ...STRATEGY.map((k) => ((st[k] || "").trim() ? row(k, st[k].trim()) : null)),
        go("点一下：从这个场景的开头放")];
    }
    if (t.kind === "ho") {
      const h = t.ho, a = clipById(ch, h.from) || {}, b = clipById(ch, h.to) || {};
      const swap = h.swap !== null && h.swap !== undefined;
      return [head(`交接 ${h.n}：${h.from} ${a.title || ""}（D${h.from_deck}）→ ${h.to} ${b.title || ""}（D${h.to_deck}）`),
        row("全场", h.end > h.start + 1e-6 ? span(h.start, h.end) : `第 ${barOf(h.start)} 小节直接接上（两首没有叠着放）`),
        row("换低频", swap ? `全场 ${posText(h.swap)}（进来以后第 ${barOf(h.swap) - barOf(h.start) + 1} 小节）` : "谱上没有换低频的那一拍"),
        go("点一下：从交接开始的地方放")];
    }
    if (t.kind === "clip") return this._clipTipLines(t.k, t.d, t.beat);
    if (t.kind === "deck") {
      const nx = (this.deckClips[t.d] || []).find((c) => c.start >= t.beat);
      return [head(el("span", { class: "l5-chip d" + t.d }, String(t.d)), " 这里没有片段"),
        nx ? row("下一段", `${nx.id} ${nx.title}，全场第 ${barOf(nx.start)} 小节进（${Math.ceil((nx.start - t.beat) / B)} 小节以后）`) : row("下一段", "后面没有了"),
        go(`点一下：从${here}放`)];
    }
    return [head(here), go("点一下：从这里放")];
  }

  // 「主要的交接」那一行字：正在交接 = 谁接谁、低频哪一拍换、还有几小节交完；没在交接 = 下一次在哪
  _renderHandover(beat) {
    const hs = this.chart.handovers || [];
    const bars = (n) => Math.max(0, Math.ceil(n / BEATS - 1e-6));
    const name = (id) => { const k = clipById(this.chart, id); return k ? `${id} ${k.title}` : id; };
    const cur = hs.find((h) => beat >= h.start && beat < h.end), nx = hs.find((h) => h.start > beat);
    let text = hs.length ? "后面没有交接了" : "这套谱只有一条主线，没有交接", cls = "l5-ho dim";
    if (cur) {
      const sw = cur.swap === null || cur.swap === undefined ? "" : cur.swap > beat ? `全场 ${posText(cur.swap)} 换低频（还有 ${bars(cur.swap - beat)} 小节）` : "低频已经换过";
      text = `交接 ${cur.n} 进行中：${name(cur.from)}（D${cur.from_deck}）→ ${name(cur.to)}（D${cur.to_deck}）${sw ? " · " + sw : ""} · 还有 ${bars(cur.end - beat)} 小节交完`;
      cls = "l5-ho live";
    } else if (nx) {
      text = `下一次：交接 ${nx.n}，全场 ${posText(nx.start)} ${name(nx.from)}（D${nx.from_deck}）→ ${name(nx.to)}（D${nx.to_deck}），还有 ${bars(nx.start - beat)} 小节`;
      cls = "l5-ho";
    }
    setText(this.hoEl, text);
    setClass(this.hoEl, cls);
  }

  // ---------------------------------------------------------------- 整首曲子（每台 Deck 一行）

  // 这一行画哪个片段：这台 Deck 正在放的；没有就是下一段要放的
  _trackClip(d, beat) {
    const list = this.deckClips[d] || [];
    return list.find((c) => beat >= c.start && beat < c.stop) || list.find((c) => c.start >= beat) || null;
  }

  // 整首有多长（秒）：谱编译时量的；没有就按波形的长度
  _trackDur(clip) {
    const a = this.assets[clip.asset], wf = this.waves.get(clip.track_id);
    return (a && a.dur) || clip.dur || (wf ? wf.n / wf.rate : 0);
  }

  // 这一行上的 x → 原曲的拍 / 全场的拍（这套谱不放那一段 = null）
  _trackSrcAt(r, x) {
    const c = r.clip, w = r.canvas.clientWidth, dur = c ? this._trackDur(c) : 0;
    if (!c || !w || !dur) return null;
    return (((x / w) * dur - (c.t0 || 0)) * c.bpm) / 60;
  }

  _trackBeatAt(r, x) {
    const src = this._trackSrcAt(r, x);
    if (src === null || !this.onSeek) return null;
    const g = globalOfSrc(r.clip, src);
    return g !== null && g >= 0 && g < (this.chart.length || 0) ? g : null;
  }

  // 整首波形的底图：Prime 4 的 Track Overview 那种画法（三个频段按真实比例摞起来，见 wavedraw.js），亮、暗各一张——
  // 亮的 = 还没放的，暗的 = 放过的 / 这套谱不放的。和播放位置无关，画一次存着。顶上每 16 小节一个小刻度（乐句）
  _trackImage(clip, w, dur) {
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const wf = this._wave(clip);
    const key = `${clip.track_id}:${clip.t0}:${clip.bpm}:${w}:${dpr}:${wf ? 1 : 0}`;
    if (this.trackImg.has(key)) return this.trackImg.get(key);
    const H = TRACK_H, bars = Math.ceil(((dur - (clip.t0 || 0)) * clip.bpm) / 60 / BEATS);
    const cols = wf ? overviewColumns(wf, w, dur) : null;
    const make = (colors) => {
      const c = document.createElement("canvas");
      c.width = Math.round(w * dpr); c.height = Math.round(H * dpr);
      const g = c.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (cols) drawStack(g, cols, H - TRACK_STRIP, H - TRACK_STRIP - TRACK_TOP - 1, colors);
      g.fillStyle = "rgba(255,255,255,.28)";
      for (let b = 0; b <= bars; b += 16) g.fillRect(Math.round((srcSec(clip, b * BEATS) / dur) * w), 0, 1, b % 64 === 0 ? 5 : 3);
      return c;
    };
    const img = { bright: make(WAVE_COLORS), dim: make(OVERVIEW_DIM), dpr };
    if (this.trackImg.size > 16) this.trackImg.clear();
    this.trackImg.set(key, img);
    return img;
  }

  _drawTracks(beat) {
    for (const d of this.decks) {
      const r = this.ov[d];
      if (!r) continue;
      const w = r.canvas.clientWidth, H = TRACK_H;
      if (!w) continue;
      const clip = (r.clip = this._trackClip(d, beat));
      const dur = clip ? this._trackDur(clip) : 0;
      // 播放头在整首波形上走得慢：它没挪一个屏幕像素、还是同一段、鼠标没动，这一行就不重画
      const dpr = pixelRatio(), on = !!clip && beat >= clip.start && beat < clip.stop;
      const sig = !clip || !dur ? `-|${w}|${dpr}|${clip ? clip.id : ""}`
        : [clip.id, w, dpr, this._deckGen, on ? Math.round((srcSec(clip, srcAt(clip, beat)) / dur) * w * dpr) : "", r.hoverX === null ? "" : Math.round(r.hoverX), this.onSeek ? 1 : 0].join("|");
      if (sig === r._sig) continue;
      r._sig = sig;
      const g = sizeCanvas(r.canvas, w, H);
      g.clearRect(0, 0, w, H);
      g.textBaseline = "alphabetic";
      if (!clip || !dur) {
        setText(r.name, clip ? `${clip.id} ${clip.title}` : "");
        setText(r.bar, clip ? "" : "后面没有片段了");
        setText(r.kind, ""); setClass(r.kind, "l5-kind hidden");
        r.root.classList.remove("main", "tool");
        if (r.need._sig !== "") { r.need._sig = ""; r.need.innerHTML = ""; }
        continue;
      }
      const asset = this.assets[clip.asset] || {};
      const live = beat >= clip.start && beat < clip.stop;
      const X = (src) => (srcSec(clip, src) / dur) * w; // 原曲的拍 → x
      const img = this._trackImage(clip, w, dur);
      // 和 Engine 的概览一样：放过的暗一档，没放的亮着。再加一条：这套谱不放的那几段更暗
      const spans = clip._spans || (clip._spans = clipSpans(clip));
      const used = spans.map((sp) => [Math.max(0, X(sp.a)), Math.min(w, X(sp.b))]).sort((a, b) => a[0] - b[0]);
      const xp = live ? X(srcAt(clip, beat)) : null; // 播放头（正在放这一段时）
      g.drawImage(img.dim, 0, 0, w, H);
      let x0 = 0;
      g.fillStyle = "rgba(8,9,12,.5)";
      for (const [a, b] of used) { if (a > x0) g.fillRect(x0, 0, a - x0, H); x0 = Math.max(x0, b); }
      if (x0 < w) g.fillRect(x0, 0, w - x0, H);
      for (const [a, b] of used) {
        const xa = Math.max(a, xp === null ? a : xp);
        if (b - xa >= 0.5) g.drawImage(img.bright, xa * img.dpr, 0, (b - xa) * img.dpr, H * img.dpr, xa, 0, b - xa, H);
      }
      // loop 的那一圈：一块半透明的色带，两头各一条白线（Engine：Loop points are white lines with shading between them）
      for (const sp of spans) {
        if (!sp.loop) continue;
        const a = X(sp.a), b = Math.max(a + 2, X(sp.b));
        g.fillStyle = "rgba(91,140,255,.26)";
        g.fillRect(a, TRACK_TOP, b - a, H - TRACK_TOP - 2);
        g.fillStyle = "rgba(255,255,255,.8)";
        g.fillRect(Math.round(a), TRACK_TOP, 1, H - TRACK_TOP - 2);
        g.fillRect(Math.round(b) - 1, TRACK_TOP, 1, H - TRACK_TOP - 2);
      }
      // 选用的那一段：用这台 Deck 的颜色框出来，顶上那一条写原曲第几到第几小节、几小节（整 16 小节的写几个乐句）
      const pick = clip._pick || (clip._pick = clipPick(clip));
      const col = DECK_HEX[d];
      const span = (a, b) => `${Math.floor(a / BEATS + 1e-6) + 1}–${Math.max(Math.floor(a / BEATS + 1e-6) + 1, Math.ceil(b / BEATS - 1e-6))}`;
      g.font = "bold 11px sans-serif";
      const barNo = (src) => Math.floor(src / BEATS + 1e-6) + 1;
      const inSrc = srcAt(clip, clip.start);
      const lastSp = spans[spans.length - 1];
      const taken = []; // 顶上那一条已经写了字的地方（后写的让开）
      const label = (text, x, color, right, bg = "rgba(15,17,21,.85)", fg = null) => {
        const tw = g.measureText(text).width;
        let lx = right ? Math.max(2, x - tw - 5) : Math.min(w - tw - 3, x + 5);
        if (taken.some(([a, b]) => lx < b + 4 && lx + tw > a - 4)) return false;
        taken.push([lx, lx + tw]);
        g.fillStyle = bg;
        g.fillRect(lx - 3, 1, tw + 6, 14);
        g.fillStyle = fg || color;
        g.fillText(text, lx, 12);
        return true;
      };
      const line = (src, color) => { g.fillStyle = color; g.fillRect(Math.round(X(src)) - 1, 0, 2, H); };
      if (pick) {
        const xa = Math.max(1, X(pick.a)), xb = Math.min(w - 1, X(pick.b));
        g.strokeStyle = col; g.lineWidth = clip.main ? 2.5 : 1.5;
        if (!clip.main) g.setLineDash([5, 3]); // 工具：虚线框
        g.strokeRect(xa, 1, Math.max(3, xb - xa), H - 2);
        g.setLineDash([]);
        g.lineWidth = 1;
      }
      line(inSrc, "#3ccf7a");
      label(`起播 ${barNo(inSrc)}`, X(inSrc), "#3ccf7a", false);
      if (lastSp && !lastSp.loop) { line(lastSp.b, "#f2b84b"); label(`停 ${barNo(lastSp.b)}`, X(lastSp.b), "#f2b84b", true); }
      if (pick) { // 框够宽：写在框的中间；窄：写在框的右边（放不下写左边）。和起播 / 停的字撞上就不写（鼠标放上去看得到）
        const xa = Math.max(1, X(pick.a)), xb = Math.min(w - 1, X(pick.b));
        const whole = pick.b - pick.a >= 64 && Math.abs((pick.b - pick.a) / 64 - Math.round((pick.b - pick.a) / 64)) < 1e-6;
        const t = `选用 第 ${span(pick.a, pick.b)} 小节` + (whole ? ` · ${Math.round((pick.b - pick.a) / 64)} 个乐句` : pick.a >= BEATS ? ` · ${durText(pick.b - pick.a)}` : "");
        const tw = g.measureText(t).width;
        const cx = xb - xa >= tw + 150 ? xa + (xb - xa - tw) / 2 - 5 : xb + tw + 16 <= w ? xb + 5 : Math.max(0, xa - tw - 15);
        label(t, cx, col, false, col, "#0b0d11");
      }
      // loop / 跳段：字写在那一段里靠上的地方
      g.font = "bold 10px sans-serif";
      for (const sp of spans) {
        const t = sp.loop ? `↻ ${durText(sp.len)} × ${Math.abs(sp.laps - Math.round(sp.laps)) < 1e-6 ? Math.round(sp.laps) : sp.laps.toFixed(1)} 圈`
          : sp.kind === "jump" && sp.g0 > clip.start ? `⤳ 跳到 ${barNo(sp.a)}` : "";
        if (!t) continue;
        if (!sp.loop) line(sp.a, "#c9a6ff");
        const tw = g.measureText(t).width, lx = Math.min(w - tw - 4, X(sp.a) + 4);
        g.fillStyle = "rgba(15,17,21,.8)";
        g.fillRect(lx - 2, TRACK_TOP + 1, tw + 4, 13);
        g.fillStyle = sp.loop ? "#c5d5ff" : "#c9a6ff";
        g.fillText(t, lx, TRACK_TOP + 11);
      }
      // hot cue：和 Prime 4 的概览一样——一条打击垫颜色的竖线穿过波形，波形底边下面一个尖朝上的小旗（Prime 上是三角，这里里面写打击垫号）
      const base = H - TRACK_STRIP;
      g.font = "bold 9px ui-monospace, Menlo, monospace";
      for (const hc of asset.hotcues || []) {
        const x = Math.round(X((hc.bar - 1) * BEATS));
        if (x < -6 || x > w + 6) continue;
        g.fillStyle = hc.color;
        g.globalAlpha = 0.85;
        g.fillRect(x, TRACK_TOP, 1, base - TRACK_TOP);
        g.globalAlpha = 1;
        g.beginPath(); g.moveTo(x + 0.5, base - 1); g.lineTo(x + 6.5, base + 4); g.lineTo(x + 6.5, H - 3); g.lineTo(x - 5.5, H - 3); g.lineTo(x - 5.5, base + 4); g.closePath(); g.fill();
        g.fillStyle = "#0b0d11";
        g.fillText(String(hc.pad), x - 2.2, H - 4.5);
      }
      // 播放头：一条白线（放过的那一边已经是暗的）；最底下一条白线 = 从这里到这一段放完还有多长（Prime 的 Track Progress）
      if (xp !== null) {
        const end = used.length ? used[used.length - 1][1] : w;
        g.fillStyle = "#fff";
        if (end > xp) g.fillRect(xp, H - 2, end - xp, 2);
        g.fillRect(Math.round(xp) - 1, 0, 2, H);
      }
      const total = Math.max(1, Math.floor(asset.bars || ((dur - (clip.t0 || 0)) * clip.bpm) / 60 / BEATS));
      setText(r.bar, `整首 ${total} 小节`); // 现在读到第几小节、还有几小节进：看下面的滚动波形，这里不重复
      r.root.classList.toggle("next", !live);
      r.root.classList.toggle("main", !!clip.main);
      r.root.classList.toggle("tool", !clip.main);
      setText(r.kind, clip.main ? "主线" : "工具");
      setClass(r.kind, `l5-kind ${clip.main ? "main" : "tool"}`);
      if (r.need._sig !== clip.id) {
        r.need._sig = clip.id;
        const bands = clipBands(clip);
        const BZ = { lo: "LOW", mid: "MID", hi: "HIGH" };
        r.need.innerHTML = "";
        put(r.need, el("span", { class: "l5-lab" }, "要"),
          ["lo", "mid", "hi"].map((b) => el("span", { class: `l5-el ${b} ${bands[b]}` }, BZ[b] + (bands[b] === "in" ? " 后进" : bands[b] === "out" ? " 后切" : ""))));
      }
      setText(r.name, `${live ? "" : "下一段 "}${clip.id} ${clip.title}`);
      // 鼠标在波形上：一条细线（这里是什么、能不能从这里放，写在旁边的说明里：_showTrackTip）
      if (r.hoverX !== null) {
        g.fillStyle = "rgba(255,255,255,.75)";
        g.fillRect(Math.round(r.hoverX), 0, 1, H);
        const cur = this._trackBeatAt(r, r.hoverX) !== null ? "pointer" : this.onSeek ? "not-allowed" : "default";
        if (r.canvas.style.cursor !== cur) r.canvas.style.cursor = cur;
      }
    }
  }

  // 整首曲子那几行的说明：鼠标在左边的字上 = 这个片段的完整说明（名字、备注写不下的都在里面）；
  // 在波形上 = 鼠标底下是原曲第几小节、这套谱放不放、旁边有哪个 hot cue / 起播 / 停 / loop
  _showTrackTip(r, where, ev) {
    const T = this.ttip, clip = r.clip;
    if (!clip || !this.chart) { T.classList.add("hidden"); return; }
    const host = T.parentElement.getBoundingClientRect();
    const x = where === "wave" ? ev.clientX - r.canvas.getBoundingClientRect().left : 0;
    const key = where === "wave" ? `W${clip.id}:${Math.round(x)}` : `L${clip.id}`;
    if (key !== this._ttipKey) {
      this._ttipKey = key;
      T.replaceChildren(...(where === "wave" ? this._trackTipLines(r, x) : this._clipTipLines(clip, r.d, null)).filter(Boolean));
    }
    T.classList.remove("hidden");
    const tw = T.offsetWidth;
    T.style.left = `${Math.max(2, Math.min(host.width - tw - 2, ev.clientX - host.left + 14))}px`;
    T.style.top = `${ev.clientY - host.top + 20}px`;
  }

  _trackTipLines(r, x) {
    const clip = r.clip, d = r.d, asset = this.assets[clip.asset] || {};
    const w = r.canvas.clientWidth, dur = this._trackDur(clip);
    const head = (...kids) => el("div", { class: "l5-tip-h" }, kids);
    const row = (label, ...kids) => el("div", { class: "l5-tip-r" }, el("span", { class: "l5-tip-k" }, label), el("span", {}, kids));
    const X = (src) => (srcSec(clip, src) / dur) * w;
    const barNo = (src) => Math.max(1, Math.floor(src / BEATS + 1e-6) + 1);
    const near = (src) => Math.abs(X(src) - x) <= 6;
    const src = this._trackSrcAt(r, x);
    const gb = src === null ? null : globalOfSrc(clip, src);
    const spans = clip._spans || (clip._spans = clipSpans(clip));
    const inSrc = srcAt(clip, clip.start), lastSp = spans[spans.length - 1];
    const laps = (n) => (Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : n.toFixed(1));
    const out = [head(el("span", { class: "l5-chip d" + d }, String(d)), ` ${clip.id} ${clip.title}`),
      row("这里", src < 0 ? `第一拍以前 · ${clock((x / w) * dur)} / ${clock(dur)}` : `原曲第 ${barNo(src)} 小节 · ${clock((x / w) * dur)} / ${clock(dur)}`),
      row("这套谱", gb !== null ? `放这一段：第一次放到这里是全场第 ${barOf(gb)} 小节` : "不放这一段")];
    for (const hc of asset.hotcues || []) {
      if (!near((hc.bar - 1) * BEATS)) continue;
      out.push(row("Hot cue", el("b", { style: `color:${hc.color}` }, `打击垫 ${hc.pad} ${hc.name}`), ` · 原曲第 ${hc.bar} 小节`, hc.note ? ` · ${hc.note}` : ""));
    }
    if (near(inSrc)) out.push(row("起播", `原曲第 ${barNo(inSrc)} 小节（全场 ${posText(clip.start)}）`));
    if (lastSp && !lastSp.loop && near(lastSp.b)) out.push(row("停", `放到原曲第 ${barNo(lastSp.b)} 小节（全场 ${posText(clip.stop)}）`));
    for (const sp of spans) {
      if (sp.loop && src >= sp.a - 1e-6 && src < sp.b) out.push(row("Loop", `原曲第 ${barNo(sp.a)} 小节起 ${durText(sp.len)}，转 ${laps(sp.laps)} 圈`));
      else if (sp.kind === "jump" && sp.g0 > clip.start && near(sp.a)) out.push(row("跳段", `跳到原曲第 ${barNo(sp.a)} 小节接着放`));
    }
    if (this.onSeek) out.push(el("div", { class: "dim l5-tip-go" }, gb !== null ? `点一下：从这里放（全场第 ${barOf(gb)} 小节）` : "这一段点不了：这套谱不放它"));
    return out;
  }

  // 游标：放过去的一侧压暗，白线 + 上面的小三角；悬停的细线
  _cursor(g, xp, top, W, H, hover) {
    if (xp > 0) { g.fillStyle = "rgba(0,0,0,.34)"; g.fillRect(0, top, Math.min(W, xp), H - top); }
    if (hover) { g.fillStyle = "rgba(255,255,255,.35)"; g.fillRect(Math.round(hover.x), 0, 1, H); }
    if (xp < -30 || xp > W + 30) return;
    g.fillStyle = "rgba(255,255,255,.2)";
    g.fillRect(xp - 2, 0, 4, H);
    g.fillStyle = "#fff";
    g.fillRect(xp - 1, 0, 2, H);
    g.beginPath(); g.moveTo(xp - 6, 0); g.lineTo(xp + 6, 0); g.lineTo(xp, 8); g.closePath(); g.fill();
  }

  // 每台 Deck 的 EQ / Filter / 推子曲线：和总览同一段全场小节
  // 曲线那张图上不动的那一层：这一页的格子、旋钮的线、效果的带子（fxOn：现在开着的那几个画得亮一点）、小节线、交接、场景线
  _paintLanes(g, W, H, X, b0, bB, fxOn) {
    const ch = this.chart, L = this.ln, ppb = this.ppb;
    g.clearRect(0, 0, W, H);
    g.textBaseline = "alphabetic";
    for (const r of this.lnRows) {
      if (r.kind === "ruler") {
        g.fillStyle = BG;
        g.fillRect(0, r.y, W, r.h);
        g.font = `${L.rulerFont}px ui-monospace, Menlo, monospace`;
        const barPx = ppb * BEATS, ty = r.y + L.rulerFont + 2;
        const step = [1, 2, 4, 8, 16, 32].find((n) => n * barPx >= 34) || 64;
        // 变速的那一段：标尺底下一道黄线，写上从多少到多少。字让开这一小节的小节号；被它占住的小节号不写（不叠在一起）
        const t = ch.tempo || [], pills = [];
        for (let i = 0; i + 1 < t.length; i++) {
          if (t[i + 1].bpm === t[i].bpm) continue;
          const x0 = X(t[i].at), x1 = X(t[i + 1].at);
          if (x1 < 0 || x0 > W) continue;
          const text = `${fmtBpm(t[i].bpm)}→${fmtBpm(t[i + 1].bpm)} BPM`, tw = g.measureText(text).width;
          pills.push({ x0, x1, text, tw, tx: Math.min(W - tw - 4, Math.max(x0, 0) + 24) });
        }
        for (let bar = Math.max(0, Math.floor(b0 / BEATS)); bar * BEATS <= bB; bar++) {
          const x = Math.round(X(bar * BEATS)) + 0.5;
          const major = bar % step === 0;
          if (!major && barPx < 6) continue;
          g.strokeStyle = major ? "rgba(255,255,255,.45)" : "rgba(255,255,255,.16)";
          g.beginPath(); g.moveTo(x, r.y + (major ? 0 : r.h - 5)); g.lineTo(x, r.y + r.h); g.stroke();
          if (!major) continue;
          const label = String(bar + 1), lw = g.measureText(label).width;
          if (pills.some((q) => x + 3 + lw > q.tx - 5 && x + 3 < q.tx + q.tw + 5)) continue;
          g.fillStyle = bar % (step * 4) === 0 ? "#e8ecf3" : "#8a92a3";
          g.fillText(label, x + 3, ty);
        }
        for (const q of pills) {
          g.fillStyle = "rgba(240,192,80,.9)";
          g.fillRect(q.x0, r.y + r.h - 6, Math.max(2, q.x1 - q.x0), 2);
          g.fillStyle = BG;
          g.fillRect(q.tx - 4, r.y + 1, q.tw + 8, L.rulerFont + 4);
          g.fillStyle = "rgba(240,192,80,.95)";
          g.fillText(q.text, q.tx, ty);
        }
        continue;
      }
      if (r.kind === "head") {
        // 落在这台 Deck 上的效果：一条带子，淡色的那一截是关掉以后的尾音
        g.font = `bold ${L.fxFont}px sans-serif`;
        for (const { f, lane } of r.fx.items) {
          const x0 = X(f.start), x1 = X(f.end), x2 = X(f.end + (f.tail || 0));
          if (x2 < 0 || x0 > W) continue;
          const y = r.y + 3 + lane * L.band, hh = L.band - 3, k = FXC[fxCat(f)];
          const on = fxOn.has(f.id);
          g.fillStyle = `rgba(${k.rgb},.16)`;
          g.fillRect(x1, y, x2 - x1, hh);
          g.fillStyle = `rgba(${k.rgb},${on ? 0.66 : 0.38})`;
          g.fillRect(x0, y, Math.max(2, x1 - x0), hh);
          g.fillStyle = `rgb(${k.rgb})`; // 上沿一道实线：开着的那一段粗，尾音细
          g.fillRect(x0, y, Math.max(2, x1 - x0), 3);
          g.fillRect(x1, y, Math.max(0, x2 - x1), 1);
          g.fillStyle = k.ink;
          const tx = Math.max(x0, 0) + 4;
          g.fillText(fitText(g, `${f.id} ${f.name}`, Math.max(x2, x1) - tx - 4), tx, y + Math.round((hh + L.fxFont) / 2) - 1);
        }
        continue;
      }
      if (r.kind === "grid") { this._drawGrid(g, r, X, b0, bB, W); continue; }
      if (r.kind === "say") { g.fillStyle = "#0f1218"; g.fillRect(0, r.y, W, r.h); continue; } // 「正在 / 下一步」：字在 saysEl 里，这里只铺底
      const d = r.deck, param = r.param, col = laneColor(param, d);
      g.fillStyle = "#12151b";
      g.fillRect(0, r.y, W, r.h);
      const Y = (f) => r.y + 3 + (1 - f) * (r.h - 6);
      if (param !== "vol") { // 12 点 / 关 的位置
        g.strokeStyle = "rgba(255,255,255,.16)";
        g.setLineDash([2, 4]);
        g.beginPath(); g.moveTo(0, Y(0.5) + 0.5); g.lineTo(W, Y(0.5) + 0.5); g.stroke();
        g.setLineDash([]);
      }
      for (const c of this.deckClips[d] || []) {
        if (c.stop < b0 || c.start > bB) continue;
        const pts = lanePoints(c, param);
        if (!pts.length) continue;
        const moving = pts.some(([, v]) => Math.abs(v - pts[0][1]) > 1e-4);
        const path = new Path2D();
        pts.forEach(([b, v], i) => { const x = X(b), y = Y(laneFrac(param, v)); if (i) path.lineTo(x, y); else path.moveTo(x, y); });
        const fill = new Path2D(path);
        fill.lineTo(X(pts[pts.length - 1][0]), r.y + r.h); fill.lineTo(X(pts[0][0]), r.y + r.h); fill.closePath();
        g.fillStyle = col; g.globalAlpha = moving ? 0.2 : 0.08;
        g.fill(fill);
        g.globalAlpha = moving ? 1 : 0.6;
        g.strokeStyle = col; g.lineWidth = moving ? LINE.thin : 1.8; g.lineJoin = "round";
        g.stroke(path);
        g.globalAlpha = 1; g.lineWidth = 1;
      }
    }
    const top = L.ruler;
    this._barLines(g, X, b0, bB, top, H);
    // 主要的交接：标尺底下一道橙色（从下一首进来到上一首交完），换低频的那一拍一条蓝线贯穿下来
    g.font = "bold 10px sans-serif";
    for (const h of ch.handovers || []) {
      const x0 = X(h.start), x1 = Math.max(X(h.end), x0 + 3);
      if (x1 < 0 || x0 > W) continue;
      g.fillStyle = "rgba(242,184,75,.85)";
      g.fillRect(x0, top - 3, x1 - x0, 3);
      g.fillStyle = "rgba(242,184,75,.05)";
      g.fillRect(x0, top, x1 - x0, H - top);
      const t = `交接 ${h.n} ${h.from} → ${h.to}`, tx = Math.max(x0, 0) + 4;
      if (x1 - tx > g.measureText(t).width + 8) { g.fillStyle = "rgba(11,13,17,.8)"; g.fillRect(tx - 2, top + 1, g.measureText(t).width + 4, 12); g.fillStyle = HO_HEX; g.fillText(t, tx, top + 11); }
      if (h.swap !== null && h.swap !== undefined) {
        const xs = Math.round(X(h.swap));
        if (xs >= 0 && xs <= W) {
          g.fillStyle = "#5b8cff";
          g.fillRect(xs - 1, top - 3, 2, H - top + 3);
          tag(g, "换低频", xs, top + 24, "#9db8ff", xs > W - 60);
        }
      }
    }
    for (const s of ch.scenes || []) {
      const x = Math.round(X(s.start)) + 0.5;
      if (x < 0 || x > W) continue;
      g.strokeStyle = "rgba(255,255,255,.3)";
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
    }
  }

  _drawLanes(beat) {
    const W = this.W, H = this.lnH, ch = this.chart, L = this.ln;
    if (!W || !this.lnRows) return;
    const ppb = (this._curPpb = this.ppb), b0 = this.b0, bB = b0 + W / ppb;
    const X = (b) => (b - b0) * ppb;
    const st = this._status(), top = L.ruler, dpr = pixelRatio();
    // 这一页上不动的东西画在一张离屏的图上（_paintLanes）：换页、换版面、效果开了 / 关了才重画。每一帧只把它贴上来，
    // 再画游标和游标上的点；游标连一个屏幕像素都没挪就什么都不画。以前每帧把这一页的几百个格子重画一遍，放的时候最费的就是这里
    const fxOn = st ? (st.fx || []).filter((x) => !x.tail && x.on !== false).map((x) => x.id) : [];
    const key = `${this._layGen}|${b0}|${ppb}|${W}|${H}|${dpr}|${fxOn.join(",")}`;
    if (key !== this._lnKey) {
      this._lnKey = key;
      this._lnSig = "";
      this._lnLayer = this._lnLayer || document.createElement("canvas");
      this._paintLanes(sizeCanvas(this._lnLayer, W, H), W, H, X, b0, bB, new Set(fxOn));
      setText(this.lnWhere, `这一页：全场 ${barOf(Math.max(0, b0))}–${barOf(Math.max(0, Math.min(bB, ch.length || bB) - 1e-6))} 小节`);
    }
    const xp = X(beat);
    // 游标处的点：空心 = 谱上这一拍的值；实心白边 = 引擎报的实际位置（手动接管 / 没跟上时两个不在一处）
    const dots = [];
    if (xp >= -10 && xp <= W + 10) {
      for (const sl of this.slots) {
        const c = this._deckClipAt(sl.deck, beat);
        const pv = c && laneAt(c, sl.param, beat);
        if (!pv) continue;
        const fp = sl.frac(sl.param, pv.v);
        const ds = this._deckSt(sl.deck), act = ds && ds.clip_id === c.id && ds.human ? ds.human[sl.param] : null;
        const fa = act ? sl.frac(sl.param, act.v) : null;
        dots.push({ col: sl.color || laneColor(sl.param, sl.deck), yp: sl.Y(fp), ya: fa !== null ? sl.Y(fa) : null });
      }
    }
    const hv = this.hover;
    const sig = `${Math.round(xp * dpr)}|${hv ? `${Math.round(hv.x)},${Math.round(hv.y)},${this.onSeek ? 1 : 0}` : ""}|${dots.map((d) => `${Math.round(d.yp * 2)}:${d.ya === null ? "" : Math.round(d.ya * 2)}`).join(",")}`;
    if (sig === this._lnSig) return;
    this._lnSig = sig;
    const g = sizeCanvas(this.lcanvas, W, H);
    g.clearRect(0, 0, W, H);
    g.drawImage(this._lnLayer, 0, 0, W, H);
    g.textBaseline = "alphabetic";
    this._cursor(g, xp, top, W, H, hv);
    if (hv && this.onSeek) { // 点一下从这一小节放
      const hb = b0 + hv.x / ppb;
      if (hb >= 0 && hb < (ch.length || 0) && hv.y < top) drawSeekHover(g, hv.x, top, `▶ 从全场第 ${barOf(hb)} 小节放`);
    }
    for (const d of dots) {
      if (d.ya !== null && Math.abs(d.ya - d.yp) > 2.5) {
        g.strokeStyle = d.col; g.lineWidth = 1.5;
        g.beginPath(); g.moveTo(xp, d.yp); g.lineTo(xp, d.ya); g.stroke();
        g.beginPath(); g.arc(xp, d.yp, 3.5, 0, 2 * Math.PI); g.fillStyle = "#12151b"; g.fill(); g.stroke();
        g.lineWidth = 1;
      }
      g.beginPath(); g.arc(xp, d.ya !== null ? d.ya : d.yp, 4, 0, 2 * Math.PI);
      g.fillStyle = d.col; g.fill();
      g.strokeStyle = "#fff"; g.lineWidth = 1.6; g.stroke(); g.lineWidth = 1;
    }
  }

  // 谱上第 beat 拍这个片段的旋钮在哪（画格子图用；谱是不变的，按拍存着）
  _gainAt(c, beat) {
    const m = c._gains || (c._gains = new Map()), k = Math.round(beat * 4);
    let v = m.get(k);
    if (!v) {
      const at = (p, d) => { const x = laneAt(c, p, beat); return x ? x.v : d; };
      v = { lo: at("lo", 0), mid: at("mid", 0), hi: at("hi", 0), filter: at("filter", 0), vol: at("vol", 1) };
      m.set(k, v);
    }
    return v;
  }

  // 麻点的图样（画布的 pattern）：按屏幕的像素密度做，点落在整像素上
  _stipple(g) {
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    if (this._stip && this._stip.dpr === dpr) return this._stip.p;
    const u = Math.max(1, Math.round(dpr)), n = STIPPLE.tile * u, d = STIPPLE.dot * u;
    const c = document.createElement("canvas");
    c.width = c.height = n;
    const x = c.getContext("2d");
    x.fillStyle = STIPPLE.rgba;
    x.fillRect(0, 0, d, d);
    x.fillRect(n / 2, n / 2, d, d);
    const p = g.createPattern(c, "repeat");
    try { p.setTransform(new DOMMatrix().scale(1 / u)); } catch { /* 老浏览器：点大一点，不碍事 */ }
    this._stip = { dpr, p };
    return p;
  }

  // 一台 Deck 的元素格子图：一行一个声部、一格一小节，亮 = 这个声部过完旋钮还剩得多；HIGH / MID / LOW / 推子的线叠在上面。
  // 格子上面那一条小字是原曲的小节号（loop 里一圈一圈地重来）；竖的点线 = 打 loop / 跳段的地方
  _drawGrid(g, r, X, b0, bB, W) {
    const d = r.deck, rows = this.elemRows, top = r.y + GR.src, gh = r.h - GR.src - 2, RH = r.rh;
    const Y = (f) => gridY(r, null, f);
    g.fillStyle = "#12151b";
    g.fillRect(0, r.y, W, r.h);
    g.fillStyle = "rgba(255,255,255,.035)";
    for (let i = 1; i < rows.length; i++) g.fillRect(0, top + i * RH, W, 1);
    const barPx = this.ppb * BEATS, stip = this._stipple(g);
    const every = [4, 8, 16, 32].find((n) => n * barPx >= 26) || 64; // 原曲小节号隔几小节写一个
    for (const c of this.deckClips[d] || []) {
      if (c.stop < b0 || c.start > bB) continue;
      const els = (this.assets[c.asset] || {}).elements || {};
      const has = Object.keys(els).length > 0;
      const gA = Math.max(c.start, b0), gE = Math.min(c.stop, bB);
      g.font = "9px ui-monospace, Menlo, monospace";
      for (let bar = Math.floor(gA / BEATS); bar * BEATS < gE; bar++) {
        const g0 = Math.max(bar * BEATS, c.start), g1 = Math.min((bar + 1) * BEATS, c.stop);
        if (g1 <= g0) continue;
        const src = srcAt(c, g0 + 1e-6), sb = Math.floor(src / BEATS + 1e-6);
        const x0 = X(g0), x1 = X(g1);
        if (sb >= 0 && sb % every === 0 && src - sb * BEATS < 1e-3) { g.fillStyle = DECK_HEX[d]; g.fillText(String(sb + 1), x0 + 2, r.y + 9); }
        if (!has || sb < 0) continue;
        const gains = this._gainAt(c, (g0 + g1) / 2);
        const cx = Math.round(x0), cw = Math.max(1, Math.round(x1) - cx - 1);
        for (let i = 0; i < rows.length; i++) {
          const lv = elemLevel(els[rows[i].id], sb);
          if (!lv) continue;
          // 高 = 原曲里有多满；麻点打底（原曲里有），旋钮放得过去的盖上实心的灯（切掉的就只剩麻点）
          const look = cellLook(lv, passThrough(rows[i].w, gains));
          const hh = Math.max(3, Math.round((RH - 2) * look.h)), cy = top + (i + 1) * RH - 1 - hh;
          if (look.a < 0.9) { g.fillStyle = stip; g.fillRect(cx, cy, cw, hh); }
          if (look.lit) { g.fillStyle = `rgba(${CELL_RGB},${look.a.toFixed(3)})`; g.fillRect(cx, cy, cw, hh); }
        }
      }
      if (!has) { g.fillStyle = "#666e7d"; g.font = "11px sans-serif"; g.fillText(`${c.id} 的素材没写元素表`, Math.max(X(c.start), 0) + 6, top + gh / 2 + 4); }
      // 打 loop / 跳段的地方：竖的点线
      g.strokeStyle = "rgba(157,184,255,.7)"; g.setLineDash([2, 3]);
      for (const sg of c.segs || []) {
        if (sg.g0 <= c.start + 1e-6 || sg.g0 >= c.stop || (sg.kind !== "jump" && !(sg.loop > 0) && sg.kind !== "exit")) continue;
        const x = Math.round(X(sg.g0)) + 0.5;
        g.beginPath(); g.moveTo(x, r.y); g.lineTo(x, r.y + r.h); g.stroke();
      }
      g.setLineDash([]);
      // 旋钮的线：四条上下错开一点（都在 12 点时并排着，不会只看见最上面那条）。先给每条垫一道深色的边
      // （压在亮格子上也看得清），再画颜色；推子是虚线
      const paths = KEY_PARAMS.map((p) => {
        const pts = lanePoints(c, p);
        if (!pts.length) return null;
        const path = new Path2D();
        pts.forEach(([b, v], i) => { const x = X(b), y = gridY(r, p, overlayFrac(p, v)); if (i) path.lineTo(x, y); else path.moveTo(x, y); });
        return [p, path];
      }).filter(Boolean);
      g.lineJoin = "round";
      g.strokeStyle = "rgba(6,8,11,.92)"; g.lineWidth = LINE.edge;
      for (const [, path] of paths) g.stroke(path);
      g.lineWidth = LINE.w;
      for (const [p, path] of paths) {
        g.setLineDash(p === "vol" ? LINE.dash : []);
        g.strokeStyle = p === "vol" ? GRID_FADER : laneColor(p, d);
        g.stroke(path);
      }
      g.setLineDash([]); g.lineWidth = 1;
    }
    // 右边的刻度：12 点 / 9 点 / 7 点（旋钮线看这个）
    g.font = "9px ui-monospace, Menlo, monospace";
    for (const [t, f] of [["12点", GRID_NOON], ["9点", GRID_NOON * 0.4], ["7点", 0]]) {
      const y = Y(f), tw = g.measureText(t).width;
      g.fillStyle = "rgba(255,255,255,.10)";
      g.fillRect(0, Math.round(y), W - tw - 8, 1);
      g.fillStyle = "rgba(11,13,17,.7)";
      g.fillRect(W - tw - 6, y - 9, tw + 6, 10);
      g.fillStyle = "#8a92a3";
      g.fillText(t, W - tw - 3, y - 1);
    }
  }

  // 滚动波形的横轴：画面上第 x 个像素是全场第几拍（播放头在正中，两侧各 SPAN_S 秒，变速的地方照速度图走）
  _zoomBeats(beat, w) {
    const n = w + 2, cx = Math.round(w / 2), dt = SPAN_S / (w / 2);
    const arr = new Float64Array(n);
    arr[cx] = beat;
    for (let x = cx + 1; x < n; x++) arr[x] = arr[x - 1] + (dt * (tempoAt(this.chart, arr[x - 1]) || 120)) / 60;
    for (let x = cx - 1; x >= 0; x--) arr[x] = arr[x + 1] - (dt * (tempoAt(this.chart, arr[x + 1]) || 120)) / 60;
    return arr;
  }

  _zoomBeatAt(x, w) {
    if (!this.chart || !w) return null;
    const S = this._strip; // 画面上第 x 个像素是全场第几拍：照正在显示的那条图算（和看到的对得上）
    if (S && S.w === Math.round(w) && S.left !== undefined) return S.arr[clamp(Math.round(S.left + x), 0, S.arr.length - 1)];
    const arr = this._zoomBeats(this._beatNow(), Math.round(w));
    return arr[clamp(Math.round(x), 0, arr.length - 1)];
  }

  // 滚动波形里跟着音乐走的东西（波形、小节线、起播 / 停 / loop 的标记、hot cue）画在一条比画面宽两倍的离屏图上，
  // 每一帧只把它挪一下贴上来、再画播放头；走到这条图的头了（二十几秒一次）、跳走了、波形刚下好，才重画。
  // 以前每一帧每台 Deck 都把整条波形重算、重画一遍。arr[x] = 这条图第 x 列开头是全场第几拍（和 _zoomBeats 同一个算法：一列 = 固定的一小段时间）
  _stripBeats(beat, w, SW, at) {
    const n = SW + 2, dt = SPAN_S / (w / 2);
    const arr = new Float64Array(n);
    arr[at] = beat;
    for (let x = at + 1; x < n; x++) arr[x] = arr[x - 1] + (dt * (tempoAt(this.chart, arr[x - 1]) || 120)) / 60;
    for (let x = at - 1; x >= 0; x--) arr[x] = arr[x + 1] - (dt * (tempoAt(this.chart, arr[x + 1]) || 120)) / 60;
    return arr;
  }

  _drawDecks(beat) {
    const first = this.dp && this.dp[this.decks[0]];
    if (!first) return;
    const w = first.canvas.clientWidth;
    if (!w) return;
    const dpr = pixelRatio(), cx = Math.round(w / 2);
    const SW = Math.max(w + 64, Math.min(3 * w, Math.floor(16000 / dpr))); // 画布有最大宽度：特别宽的窗口这条图就短一点
    // 全场拍 → 这条图上的 x（arr 是单调的：二分）
    const find = (arr, gb) => {
      if (gb <= arr[0]) return -1e4;
      if (gb >= arr[arr.length - 1]) return 1e4;
      let lo = 0, hi = arr.length - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (arr[m] <= gb) lo = m; else hi = m; }
      return lo + (gb - arr[lo]) / (arr[hi] - arr[lo]);
    };
    let S = this._strip;
    let left = S && S.w === w && S.dpr === dpr && S.SW === SW && S.gen === this._deckGen ? find(S.arr, beat) - cx : -1;
    if (!(left >= 1 && left + w + 2 <= SW)) { // 没有这条图 / 走到头了 / 跳走了：以现在这一拍为准重排一条（画面的左边落在离图头 8 像素的地方）
      S = this._strip = { w, dpr, SW, gen: this._deckGen, arr: this._stripBeats(beat, w, SW, cx + 8), layers: {} };
      left = 8;
    }
    const L = Math.round(left * dpr); // 贴在整的屏幕像素上（不然线发虚）
    S.left = L / dpr;
    const bpmNow = tempoAt(this.chart, beat) || 120;
    for (const d of this.decks) this._drawDeck(this.dp[d], beat, S, L, cx, w, (gb) => find(S.arr, gb), bpmNow);
  }

  // 一台 Deck 的那条图：跟着音乐走的那一层（arr、XB 都是这条图自己的坐标）
  _paintDeckStrip(g, d, arr, w, XB) {
    const H = DECK_H, top = 15;
    g.clearRect(0, 0, w, H);
    const gA = arr[0], gB = arr[w];
    const clips = (this.deckClips[d] || []).filter((c) => c.stop > gA && c.start < gB);
    const mid = top + (H - top) / 2, amp = (H - top) / 2 - 1;
    for (const c of clips) {
      for (const s of c.segs || []) { // loop 的那一段垫底色
        if (!(s.loop > 0) || s.g1 < gA || s.g0 > gB) continue;
        const x0 = Math.max(0, XB(s.g0)), x1 = Math.min(w, XB(s.g1));
        g.fillStyle = "rgba(91,140,255,.10)";
        g.fillRect(x0, top, x1 - x0, H - top);
      }
    }
    // 波形：这台 Deck 在这几秒里读到的原曲（loop 就是同一截一圈一圈地来）
    drawTriBand(g, w, mid, amp, (x) => {
      const ga = arr[x], c = this._deckClipAt(d, ga);
      const wf = c && this._wave(c);
      return wf ? waveCol(c, wf, ga, arr[x + 1]) : null;
    });
    // 原曲的拍 / 小节 / 乐句线和小节号
    g.font = "10px ui-monospace, Menlo, monospace";
    for (const c of clips) {
      eachSrcBar(c, gA, gB, (gb, k) => {
        if (k % 4 === 0) return;
        const x = XB(gb);
        g.strokeStyle = "rgba(255,255,255,.10)";
        g.beginPath(); g.moveTo(x + 0.5, top); g.lineTo(x + 0.5, top + 6); g.stroke();
      }, 1);
      eachSrcBar(c, gA, gB, (gb, k, head) => {
        const x = XB(gb), phrase = k % 16 === 0;
        g.strokeStyle = head && gb > c.start + 1e-6 ? "#9db8ff" : phrase ? "rgba(255,255,255,.55)" : "rgba(255,255,255,.18)";
        g.lineWidth = phrase || head ? 1.5 : 1;
        g.beginPath(); g.moveTo(x + 0.5, top); g.lineTo(x + 0.5, H); g.stroke();
        g.lineWidth = 1;
        g.fillStyle = phrase ? "#e8ecf3" : "#8a92a3";
        g.fillText(String(k + 1), x + 3, 11);
      });
      // 标记：起播 / 停 / loop / 跳段
      g.font = "bold 11px sans-serif";
      const mark = (gb, label, color) => {
        const x = XB(gb);
        if (x < -2 || x > w + 2) return;
        g.strokeStyle = color; g.lineWidth = 2;
        g.beginPath(); g.moveTo(x, top); g.lineTo(x, H); g.stroke();
        g.lineWidth = 1;
        g.fillStyle = color;
        g.fillText(label, x + 4, top + 13);
      };
      mark(c.start, `${c.id} 起播`, "#3ccf7a");
      mark(c.stop, `${c.id} 停`, "#f2b84b");
      for (const s of c.segs || []) {
        if (s.loop > 0 && s.g0 > c.start) mark(s.g0, `↻ ${s.id} ${durText(s.loop)}`, "#9db8ff");
        else if (s.loop > 0) mark(s.g0 + 1e-6, "", "#9db8ff");
        if (s.kind === "jump" && s.g0 > c.start) mark(s.g0, `⤳ 原曲 ${s.src_pos}`, "#c9a6ff");
        if (s.kind === "exit" && s.g0 < c.stop) mark(s.g0, "出圈", "#9db8ff");
      }
      // hot cue：这份素材的打击垫 1–8 落在这几秒里的哪里
      g.font = "bold 10px ui-monospace, Menlo, monospace";
      const seen = new Set();
      for (const hc of (this.assets[c.asset] || {}).hotcues || []) {
        const hs = (hc.bar - 1) * BEATS;
        for (const sg of c.segs || []) {
          if (!(sg.g1 > sg.g0) || sg.g1 < gA || sg.g0 > gB) continue;
          const at = [];
          if (sg.loop > 0) {
            if (hs < sg.lsrc - 1e-6 || hs >= sg.lsrc + sg.loop - 1e-6) continue;
            for (let q = hs >= sg.src - 1e-6 ? sg.g0 + (hs - sg.src) : sg.g0 + (sg.lsrc + sg.loop - sg.src) + (hs - sg.lsrc); q < sg.g1 - 1e-6; q += sg.loop) at.push(q);
          } else if (hs >= sg.src - 1e-6 && sg.g0 + (hs - sg.src) <= sg.g1 + 1e-6) at.push(sg.g0 + (hs - sg.src));
          for (const q of at) {
            const x = Math.round(XB(q));
            if (x < -60 || x > w + 2 || seen.has(`${hc.pad}:${x}`)) continue;
            seen.add(`${hc.pad}:${x}`);
            g.fillStyle = hc.color;
            g.globalAlpha = 0.75;
            g.fillRect(x, top, 1, H - top);
            g.globalAlpha = 1;
            const label = `${hc.pad} ${hc.name}`;
            g.fillRect(x, H - 13, g.measureText(label).width + 6, 12);
            g.fillStyle = "#0b0d11";
            g.fillText(label, x + 3, H - 3);
          }
        }
      }
      g.font = "10px ui-monospace, Menlo, monospace";
    }
  }

  _drawDeck(o, beat, S, L, cx, w, XB, bpmNow) {
    const d = o.d, H = DECK_H, top = 15, dpr = S.dpr;
    let layer = S.layers[d];
    if (!layer) {
      layer = S.layers[d] = document.createElement("canvas");
      this._paintDeckStrip(sizeCanvas(layer, S.SW, H), d, S.arr, S.SW, XB);
      o._sig = "";
    }
    const cur = this._deckClipAt(d, beat);
    const li = Math.floor(S.left), gA = S.arr[li], gB = S.arr[Math.min(S.arr.length - 1, li + w)];
    const empty = !(this.deckClips[d] || []).some((c) => (c.stop > gA && c.start < gB) || c.start >= beat); // 画面里没有片段，后面也没有了
    const sig = `${L}|${o.hoverX === null ? "" : Math.round(o.hoverX)}|${this.onSeek ? 1 : 0}|${empty ? 1 : 0}`;
    if (sig !== o._sig) {
      o._sig = sig;
      const g = sizeCanvas(o.canvas, w, H);
      g.clearRect(0, 0, w, H);
      g.drawImage(layer, L, 0, Math.round(w * dpr), Math.round(H * dpr), 0, 0, w, H);
      const mid = top + (H - top) / 2;
      // 已播部分压暗；播放头
      g.fillStyle = "rgba(0,0,0,.28)";
      g.fillRect(0, top, cx, H - top);
      g.strokeStyle = "#fff"; g.lineWidth = 2;
      g.beginPath(); g.moveTo(cx, 0); g.lineTo(cx, H); g.stroke();
      g.lineWidth = 1;
      if (empty) {
        g.fillStyle = "#666e7d"; g.font = "12px sans-serif";
        g.fillText("这台 Deck 后面没有片段了", 10, mid + 4);
      }
      if (o.hoverX !== null && this.onSeek) {
        const hb = S.arr[clamp(Math.round(S.left + o.hoverX), 0, S.arr.length - 1)];
        if (hb >= 0 && hb < (this.chart.length || 0)) drawSeekHover(g, o.hoverX, H, `▶ 从全场第 ${barOf(hb)} 小节放`);
      }
    }
    // 信息条：片段、原曲第几小节、拍、乐句、速度、还剩多久
    const nxt = cur || (this.deckClips[d] || []).find((c) => c.start >= beat) || null;
    setText(o.title, cur ? `${cur.id} ${cur.title}` : nxt ? `下一段 ${nxt.id} ${nxt.title}` : "（空）");
    if (cur) {
      const src = srcAt(cur, beat) + 1e-3;
      const bi = Math.floor(src / BEATS), bt = Math.floor(src - bi * BEATS);
      setText(o.barEl, `原曲 第 ${bi + 1} 小节`);
      o.dots.forEach((dEl, i) => dEl.classList.toggle("on", i === bt));
      setText(o.phrase, `乐句 ${(bi % 16) + 1}/16`);
      setText(o.bpm, fmtBpm(cur.bpm)); // 原曲的 BPM（主速在头上，四台都一样，这里不重复）
      const pc = (bpmNow / cur.bpm - 1) * 100;
      setText(o.pitch, ` 原曲 · ${Math.abs(pc) < 0.005 ? "原速" : `${pc > 0 ? "+" : ""}${pc.toFixed(2)}%`}`);
      const left = Math.max(0, ((cur.stop - beat) * 60) / bpmNow);
      setText(o.time, `-${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, "0")}`);
    } else {
      setText(o.barEl, nxt ? `${Math.max(0, Math.ceil((nxt.start - beat) / BEATS))} 小节后进（全场 ${posText(nxt.start)}）` : "–");
      o.dots.forEach((dEl) => dEl.classList.remove("on"));
      setText(o.phrase, "");
      setText(o.bpm, nxt ? fmtBpm(nxt.bpm) : "–");
      setText(o.pitch, nxt ? " 原曲" : "");
      setText(o.time, "");
    }
  }

  // 拍数变了才做的事：位置、场景、角色
  _tick(beat) {
    setText(this.posEl, posText(beat));
    const sc = sceneAt(this.chart, beat);
    const no = sc ? sc.no : 0;
    if (no !== this._sceneNo) { this._sceneNo = no; this._renderScene(sc, beat); }
    this._renderDeckInfo(beat);
    setText(this.nowEl, posText(beat));
    if (!this._status()) setText(this.bpmEl, fmtBpm(tempoAt(this.chart, beat)));
    this._renderTime(beat);
    const scn = this._sceneNow;
    setText(this.sceneProg, scn ? `第 ${Math.floor((beat - scn.start) / BEATS) + 1} / ${Math.round((scn.end - scn.start) / BEATS)} 小节` : "");
  }

  // ---------------------------------------------------------------- 跟引擎状态走的 DOM

  _renderState() {
    if (!this.chart || !this.lnRows) return;
    const st = this._status(), e = this.engine;
    const beat = this._engineBeat();
    const stage = st ? STATE_ZH[st.state] ?? st.state
      : (this.progress && { starting: "连接引擎…", preparing: "准备中…", running: "准备中…", stopping: "停止中…", stopped: "已停止", done: "整场放完了", error: "出错停止" }[this.progress.stage]) || "没在放";
    setText(this.stageEl, stage);
    setClass(this.stageEl, "l5-stage" + (stage ? "" : " hidden") + (st && st.state === "paused" ? " warn" : ""));
    if (st) setText(this.bpmEl, fmtBpm(st.bpm));
    const fast = st && e.speed && e.speed !== 1;
    setText(this.speedEl, fast ? `${e.speed}× 速放` : "");
    setClass(this.speedEl, "l5-speed dim" + (fast ? "" : " hidden"));
    const paused = st && (st.state === "paused" || st.state === "pausing");
    setText(this.pauseBtn, paused ? "▶ 继续" : "⏸ 暂停");
    this.pauseBtn.disabled = !st || !["running", "paused"].includes(st.state);
    this.jumpBtn.disabled = !this.onSeek;
    this.root.classList.toggle("seekable", !!this.onSeek);
    const warn = [];
    if (st && st.late > 0) warn.push(`引擎晚了 ${st.late} 次`);
    if (st && st.misses > 0) warn.push(`读盘没跟上 ${st.misses} 次`);
    setText(this.lateEl, warn.join("，"));
    this.lateEl.title = warn.length ? "引擎晚了：声卡来取下一块声音的时候，引擎的主线程还没把这一块的动作准备好（由声卡线程补做了，一般听不出来）。\n一直在涨 = 这台电脑太忙，引擎被挤到后面去了：关掉别的吃 CPU 的程序；演出画面只留要看的窗口。\n读盘没跟上：某台 Deck 断了一小下（放音乐的盘太慢，或者电脑太忙）" : "";
    setClass(this.lateEl, "l5-late" + (warn.length ? "" : " hidden"));
    this._renderMixer(st);
    this._renderDecks(st);
    this._renderDeckInfo(this._beatNow());
    this._renderActions();
    if (this._sceneNo === undefined) this._tick(beat);
  }

  // 一台 Deck 现在的状态（只看引擎报的）
  _deckState(d, st) {
    const rc = (this.engine && this.engine.receipts) || {};
    const tails = (st.fx || []).filter((f) => f.tail && (clipById(this.chart, f.clip) || {}).deck === d.deck_id);
    const failed = [d.clip_id, d.next_clip].filter(Boolean).map((id) => rc[`${id}.load`]).find((r) => r && r.st === "failed");
    if (d.state === "error" || failed) return { k: "error", text: "✕ 出错：没装上" + (failed && failed.msg ? `（${failed.msg}）` : "") };
    if (d.state === "looping") return { k: "loop", text: `↻ 循环 第 ${d.loop_lap || 1} 圈`, quiet: d.audible === false };
    if (d.state === "playing") return { k: "play", text: "▶ 播放", quiet: d.audible === false };
    if (d.state === "loading" || d.state === "ready") return { k: "ready", text: `准备下一段 ${d.clip_id || d.next_clip || ""}，还没出声` };
    if (tails.length) return { k: "tail", text: `≈ 只剩尾音（${tails.map((f) => f.id).join("、")}）` };
    if (d.state === "stopped") return { k: "stop", text: "■ 已停" };
    return { k: "idle", text: "○ 待命" };
  }

  // 谱上第 beat 拍这台 Deck 的旋钮在哪（没有片段 = null）
  _planAt(d, beat) {
    const c = this._deckClipAt(d, beat);
    if (!c) return null;
    const out = {};
    for (const p of LANE_PARAMS) { const v = laneAt(c, p, beat); if (!v) return null; out[p] = v; }
    return out;
  }

  // 调音台：旋钮、推子、电平 = 引擎读回的原生值（和两 Deck 的调音台一样）；刚拖过的先照手上的值画。
  // 没在放的时候（引擎没有状态）：照谱上游标那一拍的值摆，表示「从这里开始会是这样」
  _renderMixer(st) {
    if (!this.ch) return;
    const live = !!st && ["running", "paused", "pausing"].includes(st.state);
    const rest = st ? null : this._engineBeat();
    for (const d of this.decks) {
      const c = this.ch[d], ds = st && (st.decks || []).find((x) => x.deck_id === d);
      const plan = st ? null : this._planAt(d, rest);
      const ctl = ds ? ds.controls : plan ? Object.fromEntries(LANE_PARAMS.map((p) => [p, nativeOf(p, plan[p].v)]))
        : st ? null : { hi: 1, mid: 1, lo: 1, filter: 0.5, vol: 0 };
      const usable = !!(live && ds && ds.clip_id);
      c.usable = usable;
      c.ds = ds;
      const manual = [];
      for (const p of ["hi", "mid", "lo", "filter", "vol"]) {
        const key = `${d}.${p}`;
        if (ds && (ds.manual || []).includes(p)) delete this.localManual[key]; // 引擎已经认了：以后只看引擎的
        else if (!this._isManual(d, p, null)) { delete this.returning[key]; delete this.localValue[key]; }
        const man = usable && this._isManual(d, p, ds);
        if (man) manual.push(p);
        const held = this.drag && this.drag.key === key;
        const local = this.localValue[key];
        const v = held || (local && performance.now() - local.t < 600) ? nativeOf(p, (held ? this.drag : local).v) : ctl ? ctl[p] : null;
        const w = p === "vol" ? c.fader : c.k[p];
        if (v !== null && v !== undefined) w.set(v);
        w.root.classList.toggle("manual", man);
        w.root.classList.toggle("usable", usable);
      }
      // 发送效果：这台 Deck 现在的片段送出去多少（Delay / Echo 一个旋钮、Reverb 一个）
      const sends = st ? (st.fx || []).filter((f) => f.clip && (clipById(this.chart, f.clip) || {}).deck === d && !f.bus) : [];
      const a = sends.find((f) => f.kind === "echo" || f.kind === "delay"), b = sends.find((f) => f.kind === "reverb");
      const la = a && a.kind === "delay" ? "DELAY" : "ECHO";
      const kl = c.fxA.root.querySelector(".kl");
      if (kl.textContent !== la) kl.textContent = la;
      c.fxA.set(a ? clamp(a.send * (a.wet ?? 1), 0, 1) : 0);
      c.fxB.set(b ? clamp(b.send * (b.wet ?? 1), 0, 1) : 0);
      // 现场效果（插入 / 组 / 总输出里落在这台 Deck 上的）：开着的亮
      const units = (this.chart.fx || []).filter((f) => f.route !== "send" && (f.decks || []).includes(d));
      const on = st ? units.filter((f) => (st.fx || []).some((x) => x.id === f.id && x.on !== false && !x.tail)) : [];
      const sig = on.map((f) => f.id).join(",");
      if (c.live._sig !== sig) {
        c.live._sig = sig; c.live.innerHTML = "";
        c.live.title = on.map((f) => `${f.id} ${f.name}${f.text ? "：" + f.text : ""}`).join("\n");
        put(c.live, on.slice(0, 2).map((f) => el("span", { class: "l5-fxon" }, f.name)), on.length > 2 ? el("span", { class: "l5-fxon more" }, `+${on.length - 2}`) : null);
      }
      if (!ds || !ds.clip_id || !live) c.vu.set(-90, null);
      else c.vu.set(ds.level, null);
      const pc = st ? null : this._deckClipAt(d, rest);
      setText(c.clip, ds && ds.clip_id ? ds.clip_id : st ? "空" : pc ? pc.id : "空");
      c.root.classList.toggle("off", !st);
      setClass(c.back, "l5-back" + (manual.length ? "" : " off")); // 不显示时也占着位置：出现时调音台不变高
      setText(c.manualEl, manual.length ? `手动：${manual.map((p) => LANE_ZH[p]).join("、")}` : "");
      const back = manual.map((p) => this.returning[`${d}.${p}`]).find(Boolean);
      c.beatBtn.disabled = c.barBtn.disabled = !!back;
      setText(c.beatBtn, back === "beat" ? "回谱中…" : "下一拍回谱");
      setText(c.barBtn, back === "bar" ? "回谱中…" : "下一小节回谱");
      c.manual = manual;
    }
    this.mixHint.classList.toggle("hidden", this.decks.some((d) => this.ch[d].manual.length));
    const m = st && st.master;
    this.mvu.set(m ? m.level : -90, m ? m.peak : null);
    setText(this.masterDb, m ? (m.level <= -90 ? "–∞" : m.level.toFixed(0)) : "–");
    setClass(this.overLamp, "l5-over" + (m && m.over_now ? " on" : m && m.over > 0 ? " was" : ""));
    setText(this.overCount, m && m.over > 0 ? `过载 ${m.over} 次` : "过载 0 次");
    setClass(this.overCount, "l5-overn" + (m && m.over > 0 ? "" : " off"));
    // 曲线左边的小旋钮和读数：同一个数
    for (const d of this.decks) {
      const ds = st && (st.decks || []).find((x) => x.deck_id === d);
      for (const p of LANE_PARAMS) {
        const o = this.gLane && this.gLane[`${d}.${p}`];
        if (!o) continue;
        const on = !!(ds && ds.clip_id && ds.human && ds.human[p] && ds.controls);
        const man = on && this._isManual(d, p, ds);
        setClass(o.cell, `l5-g l5-g-param${on ? "" : " off"}${man ? " manual" : ""}`);
        setClass(o.man, "l5-vm" + (man ? "" : " hidden"));
      }
    }
  }

  _renderDecks(st) {
    for (const d of this.decks) {
      const ds = st && (st.decks || []).find((x) => x.deck_id === d);
      const s = ds ? this._deckState(ds, st) : { k: "idle", text: st ? "○ 待命" : "" };
      const o = this.dp && this.dp[d];
      if (o) {
        setText(o.state, s.text);
        setClass(o.state, `l5-dstate st-${s.k}`);
        setClass(o.quiet, "l5-quiet" + (s.quiet ? "" : " hidden"));
        o.root.classList.toggle("playing", s.k === "play" || s.k === "loop");
      }
    }
  }

  // 播放区每台 Deck 的信息条上的角色、说明（跟着场景和片段走）；曲线那一组的组头 = 片段名
  _renderDeckInfo(beat) {
    const roles = sceneRoles(this.chart, sceneAt(this.chart, beat), beat);
    for (const d of this.decks) {
      const c = this._deckClipAt(d, beat);
      const o = this.dp && this.dp[d];
      if (o) {
        const k = c || (this.deckClips[d] || []).find((x) => x.start >= beat) || null; // 没在放：写下一段的
        const role = (c ? roles[d] : k && k.role) || "";
        setText(o.role, role === "待命" ? "" : role);
        setClass(o.role, "l5-role" + (role && role !== "待命" ? "" : " hidden"));
        setText(o.note, (k && k.note) || "");
        o.note.title = (k && k.note) || "";
        o.root.classList.toggle("tool", !!c && !c.main);
      }
      const gh = this.gHead && this.gHead[d];
      if (gh) {
        const nx = c ? null : (this.deckClips[d] || []).find((x) => x.start >= beat);
        const who = c ? `${c.id} ${c.title}` : nx ? `下一段 ${nx.id} · 第 ${barOf(nx.start)} 小节进` : "后面没有片段了";
        setText(gh.who, who);
        if (gh.who.title !== who) gh.who.title = who; // 写不下的（后面还有效果的色块）鼠标放上去看全的
      }
    }
    const gm = this.gHead && this.gHead[0];
    if (gm) setText(gm.who, "直接进主输出的（采样、总输出上的效果）");
  }

  // 播放区最上面那一条：这个场景的思路——谱上「策略」那五行。编排（作用 / 保留 / 前景）一行，EQ（LOW / MID·HIGH）一行；
  // 一行写不下的截断，鼠标放上去看全的。定高两行：换场景时下面的东西不动
  _renderScene(sc) {
    setText(this.sceneEl, sc ? `${sc.no}${sc.name ? " " + sc.name : ""}` : "–");
    this._sceneNow = sc || null;
    this.draftEl.classList.toggle("hidden", !(sc && sc.draft));
    const st = (sc && sc.strategy) || {};
    const line = (label, keys) => {
      const items = keys.map((k) => { const v = (st[k] || "").trim(), missing = !v || ((sc && sc.missing) || []).includes(k); return { k, v: missing ? "待补充" : v, missing }; });
      return el("div", { class: "l5-lrow", title: sc ? items.map((x) => `${x.k}：${x.v}`).join("\n") : "" }, el("span", { class: "l5-lk" }, label),
        sc ? el("span", { class: "l5-lv2" }, items.map((x, i) => [i ? el("span", { class: "l5-lsep" }, "｜") : null, el("b", {}, x.k), " ", el("span", { class: x.missing ? "l5-todo" : "" }, x.v)]))
          : el("span", { class: "l5-lv2 dim" }, "这一段不在任何场景里"));
    };
    this.logicEl.replaceChildren(line("编排", ["作用", "保留", "前景"]), line("EQ", ["LOW", "MID/HIGH"]));
  }

  // ---------------------------------------------------------------- 播放区每台 Deck 的「正在 / 下一步」

  // 谱上的值写成人话：EQ = 钟点位，Filter = 左 / 右几点，推子 = 0–10
  _say(param, v) {
    if (param === "vol") return (clamp(v, 0, 1) * 10).toFixed(1).replace(/\.0$/, "");
    if (param === "filter") return clockText(clamp(v, -1, 1) * 5, true);
    return clockText(eqHours(v));
  }

  // 每台 Deck 的动作（按时间排好）和谱上那一行的备注（deck:拍 → 字）：换谱时算一次
  _deckActions() {
    if (this._dact && this._dact.chart === this.chart) return this._dact;
    const by = {}, why = new Map();
    for (const a of this.chart.actions || []) {
      if (a.kind === "mark") { const k = `${a.deck}:${a.at}`; why.set(k, why.has(k) ? `${why.get(k)}；${a.text}` : a.text); continue; }
      if (a.kind === "load" || !a.deck) continue;
      (by[a.deck] = by[a.deck] || []).push(a);
    }
    return (this._dact = { chart: this.chart, by, why });
  }

  _renderDoing(beat) {
    if (!this.chart || !this.dp) return;
    const { by, why } = this._deckActions();
    const isEq = (p) => p === "hi" || p === "mid" || p === "lo";
    const bars = (n) => (n / BEATS >= 4 ? String(Math.ceil(n / BEATS - 1e-6)) : (n / BEATS).toFixed(1)); // 还远的时候按整小节报，快到了才报小数
    const strip = (a) => a.text.replace(new RegExp(`^(${a.clip || "~"}|D${a.deck}) `), ""); // 「C1 HIGH…」「D1 起播…」：这一块就是这台 Deck，前缀不用写
    const because = (d, at) => { const t = why.get(`${d}:${at}`); return t ? [el("span", { class: "l5-why" }, `——${t}`)] : []; };
    for (const d of this.decks) {
      const o = this.dp[d], cur = this._deckClipAt(d, beat), ds = this._deckSt(d);
      const now = [];
      if (cur) {
        // 正在拧的旋钮 / 推子：从哪到哪、现在在哪、还剩几小节，后面是谱上这一行写的为什么
        for (const p of LANE_PARAMS) {
          const pts = (cur.lanes || {})[p] || [];
          for (let i = 0; i + 1 < pts.length; i++) {
            const a = pts[i], b = pts[i + 1];
            if (b.step || Math.abs(b.v - a.v) < 1e-6 || !(a.at <= beat && beat < b.at)) continue;
            const v = a.v + ((b.v - a.v) * (beat - a.at)) / (b.at - a.at);
            const man = ds && (ds.manual || []).includes(p);
            now.push([el("b", { style: isEq(p) ? `color:${BAND_HEX[p]}` : "" }, LANE_ZH[p]), ` ${this._say(p, a.v)} → ${this._say(p, b.v)}`,
              el("span", { class: man ? "l5-dman" : "l5-dval" }, man ? `（手动接管中：${ds.human[p].text}）` : `（现在 ${this._say(p, v)}，还剩 ${bars(b.at - beat)} 小节）`), ...because(d, b.at)]);
          }
        }
        // 正在转的 loop、开着的效果
        const lp = [...(by[d] || [])].reverse().find((a) => (a.kind === "loop" || a.kind === "loop_out" || a.kind === "stop") && a.at <= beat + 1e-6);
        if (lp && lp.kind === "loop" && lp.clip === cur.id) now.push([strip(lp)]);
        for (const a of by[d] || []) if (a.kind === "fx" && a.at <= beat && a.until !== null && beat < a.until) now.push([strip(a)]);
      }
      // 下一步：这台 Deck 下一个有动作的地方，那一拍上的几件事合成一句
      const first = (by[d] || []).find((a) => a.at > beat + 1e-6 && a.kind !== "loop_out");
      const group = first ? (by[d] || []).filter((a) => Math.abs(a.at - first.at) < 1e-6 && a.kind !== "loop_out") : [];
      const n = first ? first.at - beat : 0;
      const when = first ? `${first.pos} · ${n <= 2 * BEATS ? `还有 ${Math.max(1, Math.ceil(n))} 拍` : `${Math.round(n / BEATS)} 小节后`}` : "";
      const reasons = [...new Set(group.flatMap((a) => [why.get(`${d}:${a.at}`), a.until !== null && a.until !== undefined ? why.get(`${d}:${a.until}`) : null]).filter(Boolean))];
      const nextText = group.map(strip).join("；") + (reasons.length ? `——${reasons.join("；")}` : "");
      const nowKids = now.length ? now.map((kids, i) => [i ? el("span", { class: "l5-lsep" }, "｜") : null, kids]) : [el("span", { class: "dim" }, cur ? "照着放，旋钮没在动" : "待命")];
      const sig = `${now.map((k) => k.map((x) => (x instanceof Node ? x.textContent : x)).join("")).join("|")}#${when}#${nextText}`;
      if (sig === o._doSig) continue;
      o._doSig = sig;
      o.now.replaceChildren(...nowKids.flat(Infinity).filter(Boolean).map((x) => (x instanceof Node ? x : document.createTextNode(x))));
      o.nowBox.title = o.now.textContent;
      setText(o.nextWhen, when);
      setText(o.next, first ? nextText : "后面没有动作了");
      o.next.classList.toggle("dim", !first);
      o.nextBox.title = first ? `${when}：${nextText}` : "";
      const s = this.say && this.say[d];
      if (s) {
        s.now.replaceChildren(...[...o.now.childNodes].map((n) => n.cloneNode(true)));
        s.nowBox.title = o.nowBox.title;
        setText(s.nextWhen, when);
        setText(s.next, o.next.textContent);
        s.next.classList.toggle("dim", !first);
        s.nextBox.title = o.nextBox.title;
      }
    }
  }

  // ---------------------------------------------------------------- 接下来（状态只看回执）

  _actionStatus(a, beat) {
    const rc = (this.engine && this.engine.receipts) || {};
    const live = this._isLive();
    if (a.rc) {
      const r = rc[a.rc];
      if (r) {
        if (r.st === "ok") return { k: "ok", text: "✓" };
        // 正好落在起点这一拍上的：引擎是摆成那样再开始的（不是又做了一遍）
        if (r.st === "restored") return { k: "ok", text: "✓ 起点", sub: "从这一拍开始，已经按谱摆好" };
        if (r.st === "late") return { k: "late", text: "晚了", sub: `计划 ${posTextFine(r.beat)}，实际 ${posTextFine(r.at)}${r.msg ? "，" + r.msg : ""}` };
        if (r.st === "skipped") return { k: "skipped", text: "跳过", sub: r.msg || "" };
        return { k: "failed", text: "失效", sub: r.msg || "" };
      }
      // 到点了还没有回执：先等两拍；再没有就照实写「没有回执」
      if (live && a.at <= beat) return beat < a.at + 2 ? { k: "wait", text: "等回执" } : { k: "none", text: "没有回执" };
      return { k: "", text: "" };
    }
    // 没有回执的（连续拧的旋钮、效果、速度）：引擎的拍在它的起止之间 = 进行中；别的时候不打勾
    if (live && a.until !== null && a.until !== undefined && a.at <= beat && beat < a.until) return { k: "going", text: "进行中" };
    return { k: "", text: "" };
  }

  _renderActions() {
    if (!this.chart) return;
    const st = this._status(), rc = (this.engine && this.engine.receipts) || {};
    const beat = this._engineBeat();
    const from = this.engine ? this.engine.from_beat || 0 : 0;
    const all = this.chart.actions || [];
    const ongoing = (a) => !a.rc && a.until !== null && a.until !== undefined && a.at <= beat && beat < a.until;
    // 这一场没经过的（从后面的场景开始时，前面的动作）不列；有回执的（恢复现场时装上、起播的）照列
    const past = all.filter((a) => a.at <= beat && !ongoing(a) && (a.at >= from || (a.rc && rc[a.rc])));
    const now = all.filter(ongoing);
    const next = all.filter((a) => a.at > beat && a.at <= beat + 4 * BEATS);
    const later = all.filter((a) => a.at > beat + 4 * BEATS).slice(0, Math.max(0, 3 - next.length));
    const pastShown = this.showPast ? past : past.slice(-4);
    const rowsOf = (list, kind) => list.map((a) => {
      const s = this._actionStatus(a, beat);
      let when = "";
      if (kind === "next" || kind === "later") { const n = a.at - Math.floor(beat); when = n <= 2 * BEATS ? `还有 ${Math.max(1, Math.ceil(a.at - beat))} 拍` : `${Math.round(n / BEATS)} 小节后`; }
      return { a, kind, s, when };
    });
    const rows = [...rowsOf(pastShown, "past"), ...rowsOf(now, "now"), { divider: true }, ...rowsOf(next, "next"), ...rowsOf(later, "later")];
    const sig = rows.map((r) => (r.divider ? "|" : `${r.a.n}${r.kind}${r.s.k}${r.s.sub || ""}${r.when}`)).join(",") + (this.showPast ? "P" : "") + past.length;
    if (sig === this._actSig) return;
    this._actSig = sig;
    setText(this.pastBtn, this.showPast ? "只看最近的" : `回看更早的（${past.length}）`);
    this.pastBtn.classList.toggle("hidden", past.length <= 4);
    const keep = this.actsEl.scrollTop, atEnd = this.actsEl.scrollTop + this.actsEl.clientHeight >= this.actsEl.scrollHeight - 4;
    this.actsEl.innerHTML = "";
    for (const r of rows) {
      if (r.divider) { put(this.actsEl, el("div", { class: "l5-nowline" }, "现在 ", this.nowEl)); continue; }
      const { a, s } = r;
      put(this.actsEl, el("div", { class: `l5-act ${r.kind} k-${a.kind}` + (s.k ? ` s-${s.k}` : "") },
        el("span", { class: "l5-apos" }, a.pos),
        a.deck ? chip(a.deck) : el("span", { class: "l5-chip none" }),
        el("span", { class: "l5-atxt" }, a.kind === "mark" ? el("span", { class: "l5-note" }, "备注 ") : null, a.text,
          s.sub ? el("span", { class: "l5-asub" }, s.sub) : null),
        el("span", { class: "l5-ast" }, s.text || r.when)));
    }
    if (!next.length && !later.length && !now.length) put(this.actsEl, el("div", { class: "dim l5-act" }, "后面没有动作了。"));
    this.actsEl.scrollTop = this.showPast && !atEnd ? keep : this.actsEl.scrollHeight;
  }

  // ---------------------------------------------------------------- 暂停 / 跳转

  async _call(method, url, body) {
    try { return await this.api(method, url, body); } catch (e) { this.toast(e.message, true); return null; }
  }

  async _pauseResume() {
    const st = this._status();
    if (!st) return;
    this.pauseBtn.disabled = true;
    await this._call("POST", st.state === "paused" ? "/api/v5/resume" : "/api/v5/pause");
  }

  _closeBubble() {
    if (this.bubble) { this.bubble.remove(); this.bubble = null; }
  }

  // 跳转前先问一句：anchor = 气泡贴着哪（元素，或某张图上的 {el, x, y}）；ask = 让用户填小节号
  _askSeek(beat, anchor, ask = false, what = "") {
    this._closeBubble();
    if (!this.onSeek || !this.chart) return;
    const live = this._isLive();
    const maxBar = Math.max(1, Math.round((this.chart.length || 0) / BEATS));
    let bar = beat === null ? barOf(this._beatNow()) : Math.max(1, Math.min(maxBar, barOf(beat)));
    const msg = el("div", { class: "l5-bub-msg" });
    const go = el("button", { class: "primary" }, live ? "重新开始" : "开始");
    const input = ask ? el("input", { type: "number", min: 1, max: maxBar, step: 1, value: bar, "aria-label": "小节" }) : null;
    const say = () => {
      msg.textContent = `从 ${what ? what + "（" : ""}全场 ${bar}.1${what ? "）" : ""} ${live ? "重新开始（会结束手动接管，旋钮回到谱上的位置）" : "开始放"}`;
    };
    say();
    const run = async () => {
      go.disabled = true;
      go.textContent = "跳转中…";
      try { await this.onSeek((bar - 1) * BEATS); } finally { this._closeBubble(); }
    };
    go.addEventListener("click", run);
    if (input) {
      input.addEventListener("input", () => { bar = Math.max(1, Math.min(maxBar, Math.round(+input.value || 1))); say(); });
      input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") run(); });
    }
    const b = (this.bubble = el("div", { class: "l5-bubble", role: "dialog" },
      input ? el("label", { class: "l5-bub-in" }, "跳到第 ", input, ` 小节（共 ${maxBar} 小节）`) : null, msg,
      el("div", { class: "l5-row" }, go, el("button", { onclick: () => this._closeBubble() }, "取消"))));
    put(this.root, b);
    const R = this.root.getBoundingClientRect();
    let x, y;
    if (anchor instanceof Element) { const a = anchor.getBoundingClientRect(); x = a.left - R.left; y = a.bottom - R.top + 6; } else {
      const a = anchor.el.getBoundingClientRect(); x = a.left - R.left + anchor.x - 20; y = a.top - R.top + anchor.y + 10;
    }
    b.style.left = `${Math.max(4, Math.min(R.width - b.offsetWidth - 4, x))}px`;
    b.style.top = `${y}px`;
    (input || go).focus();
    if (input) input.select();
  }

  // ---------------------------------------------------------------- 曲线上的鼠标：悬停 = 说明，点 = 从那里放。
  // 不能拖、不能横着滚：这张图只显示正在放的那一页（用户要的：鼠标不要能把它挪走）

  _bindPlot(c) {
    const xy = (ev) => { const r = c.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };
    c.addEventListener("pointermove", (ev) => {
      if (!this.chart || !this.lnRows) return;
      const { x, y } = xy(ev);
      this.hover = { x, y };
      const cur = this.onSeek ? "pointer" : "default";
      if (c.style.cursor !== cur) c.style.cursor = cur;
      this._showTip(x, y);
      this._kick(true);
    });
    let down = null; // 按下的位置：按着拖了一段再松手不算「点一下」（拖不动这张图，也不该弹出「从这里重新开始」）
    c.addEventListener("pointerdown", (ev) => { down = ev.button ? null : xy(ev); });
    c.addEventListener("click", (ev) => {
      if (!this.chart || !this.onSeek) return;
      const { x, y } = xy(ev), d = down;
      down = null;
      if (d && Math.hypot(x - d.x, y - d.y) > 4) return;
      const beat = this.b0 + x / this.ppb;
      if (beat >= 0 && beat < (this.chart.length || 0)) this._askSeek(beat, { el: c, x, y });
    });
    c.addEventListener("pointerleave", () => { this.hover = null; this.ltip.classList.add("hidden"); this._kick(true); });
  }

  // 悬停：这一拍上这一行的说明（图上放不下的字都在这里）
  _showTip(x, y) {
    const T = this.ltip, W = this.W, H = this.lnH;
    const row = this.lnRows.find((r) => y >= r.y && y < r.y + r.h) || null;
    const beat = this.b0 + x / this.ppb;
    if (!row || beat < -LEAD_IN || beat > (this.chart.length || 0) + BEATS) { T.classList.add("hidden"); return; }
    const key = `${row.kind}${row.deck || ""}${row.param || ""}:${Math.floor(beat)}:${row.kind === "head" ? Math.floor((y - row.y - 3) / this.ln.band) : ""}`;
    if (key !== this._tipKey) {
      this._tipKey = key;
      const lines = this._tipLines(row, beat, y);
      T.innerHTML = "";
      for (const l of lines) put(T, l instanceof Node ? l : el("div", {}, l));
      this._tipEmpty = !lines.length;
    }
    T.classList.toggle("hidden", !!this._tipEmpty);
    if (this._tipEmpty) return;
    const w = T.offsetWidth, h = T.offsetHeight;
    T.style.left = `${Math.max(2, Math.min(W - w - 2, x + 14))}px`;
    T.style.top = `${y + 18 + h > H ? Math.max(2, y - h - 10) : y + 18}px`;
  }

  _tipLines(row, beat, y) {
    const ch = this.chart, pos = posText(beat);
    const head = (t) => el("div", { class: "l5-tip-h" }, t);
    const click = this.onSeek && beat >= 0 ? el("div", { class: "dim" }, `点一下：从全场 ${barOf(beat)}.1 重新开始`) : null;
    if (row.kind === "ruler" || row.kind === "scene") {
      const sc = sceneAt(ch, beat);
      return [head(`全场 ${pos}`), sc ? `场景 ${sc.no}${sc.name ? " " + sc.name : ""}${sc.draft ? "（草稿）" : ""}` : "不在场景里",
        `主速 ${fmtBpm(tempoAt(ch, beat))}`, click].filter(Boolean);
    }
    if (row.kind === "grid") { // 这一拍的四个旋钮 + 这一小节有哪些声部、过完旋钮各剩多少
      const c = clipAt(ch, row.deck, beat);
      if (!c) return [];
      const src = srcAt(c, beat), sb = Math.floor(src / BEATS + 1e-6), els = (this.assets[c.asset] || {}).elements || {};
      const gains = this._gainAt(c, beat);
      const say = (lv) => (lv >= 0.99 ? "满" : lv >= 0.5 ? "中" : "弱");
      const out = [head(`D${row.deck} ${c.id} · 全场 ${pos} · 原曲第 ${Math.max(1, sb + 1)} 小节`),
        el("div", { class: "l5-tip-v" }, KEY_PARAMS.map((p) => { const v = laneAt(c, p, beat); return [el("b", { style: `color:${p === "vol" ? GRID_FADER : laneColor(p, row.deck)}` }, LANE_ZH[p]), ` ${v ? v.text : "–"}`, "　"]; }))];
      const here = this.elemRows.map((e) => [e, elemLevel(els[e.id], sb)]).filter(([, lv]) => lv > 0);
      if (!Object.keys(els).length) out.push(el("div", { class: "dim" }, "这份素材没写元素表"));
      else if (!here.length) out.push(el("div", { class: "dim" }, "这一小节没有写着的声部"));
      for (const [e, lv] of here) {
        const pass = passThrough(e.w, gains);
        out.push(el("div", { class: "l5-tip-r" }, el("span", { class: "l5-tip-k" }, e.name),
          el("span", {}, `原曲里${say(lv)} · EQ / Filter 放过去 ${Math.round(pass * 100)}%${cellLook(lv, pass).lit ? "" : "（切掉了）"}`)));
      }
      return out;
    }
    if (row.kind === "param") {
      const c = clipAt(ch, row.deck, beat), v = c && laneAt(c, row.param, beat);
      if (!v) return [];
      return [head(`D${row.deck} ${PARAM_ZH[row.param]} · 全场 ${pos}`), el("div", { class: "l5-tip-v" }, "谱上：", el("b", {}, v.text),
        v.ramp ? el("span", { class: "dim" }, `渐变中，到 ${posText(v.to.at)}`) : null, el("span", { class: "dim" }, c.id))];
    }
    if (row.kind === "say") return [];
    // 组头：这一行画的是效果
    const lane = Math.floor((y - row.y - 3) / this.ln.band);
    const it = row.fx.items.find((i) => i.lane === lane && beat >= i.f.start && beat < i.f.end + (i.f.tail || 0));
    if (!it) return [];
    const f = it.f;
    return [head(`${f.id} ${f.name}${f.route_zh ? "（" + f.route_zh + "）" : ""}`), `作用范围：${f.scope || (f.clips || []).join("、")}`,
      `${posText(f.start)} – ${posText(f.end)}` + (f.tail > 0 ? `，关了以后尾音留 ${durText(f.tail)}` : ""), f.text || null,
      el("div", { class: "dim" }, `谱第 ${f.line} 行`)].filter(Boolean);
  }

  // ---------------------------------------------------------------- 手动接管：拖调音台上的旋钮 / 推子

  _isManual(deck, param, d) {
    if (d && (d.manual || []).includes(param)) return true;
    const t = this.localManual[`${deck}.${param}`];
    return !!t && performance.now() - t < 2000; // 刚拖过：引擎报回来之前先标上；2 秒还没报回来（没发成）就撤掉
  }

  // 这台 Deck 这个旋钮现在的值（谱上的单位）：引擎报的
  _human(deck, param) {
    const ds = this._deckSt(deck);
    return ds && ds.human && ds.human[param] ? ds.human[param].v : null;
  }

  // 旋钮：按住上下拖（往上 = 顺时针）；双击 = 下一拍回谱
  _dragKnob(knob, deck, param) {
    const s = knob.svg;
    s.classList.add("l5-drag");
    s.addEventListener("pointerdown", (ev) => {
      const c = this.ch[deck];
      if (ev.button || !c || !c.usable) return;
      const v0 = this._human(deck, param);
      if (v0 === null) return;
      ev.preventDefault();
      s.setPointerCapture(ev.pointerId);
      this.drag = { key: `${deck}.${param}`, y: ev.clientY, v0, v: v0, moved: false };
    });
    s.addEventListener("pointermove", (ev) => {
      const d = this.drag;
      if (!d || d.key !== `${deck}.${param}`) return;
      const dy = ev.clientY - d.y;
      if (!d.moved && Math.abs(dy) < 2) return;
      d.moved = true;
      let v;
      if (param === "filter") { v = clamp(d.v0 - dy / 80, -1, 1); if (Math.abs(v) < 0.04) v = 0; v = Math.round(v * 100) / 100; } else {
        let h = clamp(eqHours(d.v0) - dy / 16, -5, 5); // 160 像素 = 从 7 点到 5 点
        if (Math.abs(h) < 0.2) h = 0;
        v = Math.round(eqDb(h) * 100) / 100;
      }
      if (v === d.v) return;
      d.v = v;
      this._takeover(deck, param, v);
    });
    const end = () => {
      const d = this.drag;
      if (!d || d.key !== `${deck}.${param}`) return;
      this.drag = null;
      if (d.moved) this.localValue[d.key] = { v: d.v, t: performance.now() };
      this._renderMixer(this._status());
    };
    s.addEventListener("pointerup", end);
    s.addEventListener("pointercancel", end);
    s.addEventListener("dblclick", () => { if (this._isManual(deck, param, this._deckSt(deck))) this._giveBack(deck, param, "beat"); });
    // 键盘：↑ ↓ 拧一小格（EQ 一刻钟、Filter 5%），Enter = 下一拍回谱
    s.setAttribute("tabindex", "0");
    s.setAttribute("role", "slider");
    s.setAttribute("aria-label", `D${deck} ${LANE_ZH[param]}`);
    s.addEventListener("keydown", (ev) => {
      const c = this.ch[deck];
      if (!c || !c.usable) return;
      if (ev.key === "Enter") { if (this._isManual(deck, param, this._deckSt(deck))) this._giveBack(deck, param, "beat"); return; }
      const dir = ev.key === "ArrowUp" || ev.key === "ArrowRight" ? 1 : ev.key === "ArrowDown" || ev.key === "ArrowLeft" ? -1 : 0;
      const local = this.localValue[`${deck}.${param}`];
      const cur = local && performance.now() - local.t < 600 ? local.v : this._human(deck, param);
      if (!dir || cur === null) return;
      ev.preventDefault();
      const v = param === "filter" ? Math.round(clamp(cur + dir * 0.05, -1, 1) * 100) / 100
        : Math.round(eqDb(clamp(Math.round(eqHours(cur) * 4 + dir) / 4, -5, 5)) * 100) / 100;
      this.localValue[`${deck}.${param}`] = { v, t: performance.now() };
      this._takeover(deck, param, v);
    });
  }

  // 推子：在槽里按住拖到哪就是哪；双击 = 下一拍回谱
  _dragFader(fader, deck) {
    const track = fader.root.querySelector(".fader-track");
    track.classList.add("l5-drag");
    const at = (ev) => { const r = track.getBoundingClientRect(); return Math.round(clamp(1 - (ev.clientY - r.top) / r.height, 0, 1) * 100) / 100; };
    track.addEventListener("pointerdown", (ev) => {
      const c = this.ch[deck];
      if (ev.button || !c || !c.usable) return;
      ev.preventDefault();
      track.setPointerCapture(ev.pointerId);
      this.drag = { key: `${deck}.vol`, v: at(ev), moved: true };
      this._takeover(deck, "vol", this.drag.v);
    });
    track.addEventListener("pointermove", (ev) => {
      const d = this.drag;
      if (!d || d.key !== `${deck}.vol`) return;
      const v = at(ev);
      if (v === d.v) return;
      d.v = v;
      this._takeover(deck, "vol", v);
    });
    const end = () => {
      const d = this.drag;
      if (!d || d.key !== `${deck}.vol`) return;
      this.drag = null;
      this.localValue[d.key] = { v: d.v, t: performance.now() };
      this._renderMixer(this._status());
    };
    track.addEventListener("pointerup", end);
    track.addEventListener("pointercancel", end);
    track.addEventListener("dblclick", () => { if (this._isManual(deck, "vol", this._deckSt(deck))) this._giveBack(deck, "vol", "beat"); });
    track.setAttribute("tabindex", "0");
    track.setAttribute("role", "slider");
    track.setAttribute("aria-label", `D${deck} 推子`);
    track.addEventListener("keydown", (ev) => {
      const c = this.ch[deck];
      if (!c || !c.usable) return;
      if (ev.key === "Enter") { if (this._isManual(deck, "vol", this._deckSt(deck))) this._giveBack(deck, "vol", "beat"); return; }
      const dir = ev.key === "ArrowUp" || ev.key === "ArrowRight" ? 1 : ev.key === "ArrowDown" || ev.key === "ArrowLeft" ? -1 : 0;
      const local = this.localValue[`${deck}.vol`];
      const cur = local && performance.now() - local.t < 600 ? local.v : this._human(deck, "vol");
      if (!dir || cur === null) return;
      ev.preventDefault();
      const v = Math.round(clamp(cur + dir * 0.05, 0, 1) * 100) / 100; // 半格
      this.localValue[`${deck}.vol`] = { v, t: performance.now() };
      this._takeover(deck, "vol", v);
    });
  }

  // 每个旋钮最多每秒发 20 次，上一条没回来就只留最新的值
  _takeover(deck, param, value) {
    const key = `${deck}.${param}`;
    this.localManual[key] = performance.now();
    delete this.returning[key];
    const q = this.pending[key] || (this.pending[key] = { last: 0, busy: false, timer: 0 });
    q.value = value;
    q.dirty = true;
    const pump = async () => {
      q.timer = 0;
      if (q.busy || !q.dirty) return;
      const wait = 50 - (performance.now() - q.last);
      if (wait > 0) { q.timer = setTimeout(pump, wait); return; }
      q.busy = true;
      q.dirty = false;
      q.last = performance.now();
      this.localManual[key] = q.last;
      await this._call("POST", "/api/v5/takeover", { deck, param, value: q.value });
      q.busy = false;
      if (q.dirty) pump();
    };
    if (!q.timer) pump();
    this._renderMixer(this._status());
    this._kick(true);
  }

  // 回谱：param = null → 这台 Deck 上所有手动的旋钮
  async _giveBack(deck, param, when) {
    const c = this.ch[deck];
    const params = param ? [param] : [...((c && c.manual) || [])];
    if (!params.length) return;
    for (const p of params) this.returning[`${deck}.${p}`] = when;
    this._renderMixer(this._status());
    for (const p of params) {
      const key = `${deck}.${p}`;
      const r = await this._call("POST", "/api/v5/return", { deck, param: p, when, ramp: 1 });
      if (!r) delete this.returning[key];
      delete this.localManual[key];
      delete this.localValue[key];
    }
    this._renderMixer(this._status());
  }
}
