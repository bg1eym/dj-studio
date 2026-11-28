"""四 Deck 演出画面（live5.js）里不碰 DOM 的那几样：旋钮的单位、loop 里原曲小节线落在哪、波形取哪一格。
在 node 里跑（和网页用的是同一份文件）。"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

STATIC = Path(__file__).resolve().parents[1] / "djstudio" / "web" / "static"

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="要 node")

# 速度图（全场拍, BPM）：平的、匀速变速的、一下换速的（同一拍两个点）、最后一个点以后
TEMPO = [(0.0, 132.0), (384.0, 132.0), (448.0, 134.0), (704.0, 134.0), (704.0, 138.0), (768.0, 136.0)]
BEATS = [0.0, 100.0, 384.0, 400.5, 448.0, 600.0, 704.0, 730.0, 768.0, 960.0]

SCRIPT = r"""
import { eqHours, eqDb, laneFrac, nativeOf, waveCol, eachSrcBar, globalOfSrc, clipSpans, clipPick, clipBands, secAt, clock, pageStart, glide,
  overlayFrac, elemLevel, filterPass, GRID_NOON, passThrough, cellLook, LAMP, gridY, fxCat, faderGate, FADER_GATE, timeTicks, sectionAt, pageSection, sectionLead, mainFit, layRows, LN_ALL, LN_MAIN } from "./live5.js";
import { Screens, screenRole, SCREEN2_URL } from "./screens.js";
import { eqHours as v4Hours, faderPos } from "./live.js";
import { overviewColumns, stackColumn } from "./wavedraw.js";
const out = {};
const dbs = [-25, -16, -6, -2, 0, 3, 6];
out.hours = dbs.map((d) => +eqHours(d).toFixed(4));
out.v4 = dbs.map((d) => +v4Hours(Math.pow(10, d / 20)).toFixed(4));      // 两 Deck 的旋钮吃增益
out.native = dbs.map((d) => +v4Hours(nativeOf("lo", d)).toFixed(4));     // 谱上的 dB → 原生值 → 旋钮的钟点位
out.round = [-5, -3, -1, 0, 2, 5].map((h) => +eqHours(eqDb(h)).toFixed(4));
out.fader = [0, 0.3, 0.6, 1].map((v) => +faderPos(nativeOf("vol", v)).toFixed(4));
out.frac = { cut: laneFrac("lo", -25), noon: laneFrac("lo", 0), top: laneFrac("lo", 6), fOff: laneFrac("filter", 0), vol: laneFrac("vol", 0.6) };
// 片段：全场第 8 拍起播，从原曲第 2 小节（第 4 拍）放；全场 24–40 在原曲第 5–6 小节打一个 2 小节的 loop（转两圈）
const clip = { bpm: 120, t0: 0.5, start: 8, stop: 40, segs: [
  { g0: 8, g1: 24, src: 4, lsrc: 4, loop: 0, kind: "start" }, { g0: 24, g1: 40, src: 16, lsrc: 16, loop: 8, kind: "loop" }, { g0: 40, g1: 40, src: 24, lsrc: 24, loop: 0, kind: "exit" }] };
out.bars = [];
eachSrcBar(clip, 0, 64, (g, k, head) => out.bars.push([g, k + 1, head]));
out.window = [];
eachSrcBar(clip, 30, 37, (g, k) => out.window.push([g, k + 1]));
out.beats = 0;
eachSrcBar(clip, 8, 16, () => { out.beats++; }, 1);
const wf = { rate: 50, n: 3000, low: new Uint8Array(3000), mid: new Uint8Array(3000), high: new Uint8Array(3000) };
wf.low[Math.floor((0.5 + 16 * 0.5) * 50)] = 255;  // 原曲第 16 拍（loop 的头）那一格：0.5 秒 + 16 拍 × 0.5 秒
wf.high[Math.floor((0.5 + 4 * 0.5) * 50)] = 128;  // 起播的那一格
out.cols = [8, 24, 28, 32, 39.99].map((g) => waveCol(clip, wf, g, g + 0.01));
out.outside = waveCol(clip, wf, 100000, 100001);
// 点整首波形：原曲第几拍 → 这套谱里第一次放到它是全场第几拍
out.g = [4, 10, 19.5, 16, 20, 23, 3, 24, 40].map((src) => globalOfSrc(clip, src));
// 从圈中间起播的片段：圈头要等转回来才到
const mid = { bpm: 120, t0: 0, start: 0, stop: 32, segs: [{ g0: 0, g1: 32, src: 6, lsrc: 4, loop: 8, kind: "loop", id: "L" }] };
out.gmid = [6, 11, 4, 5.5, 12, 3].map((src) => globalOfSrc(mid, src));
out.spans = clipSpans(clip).map((sp) => [sp.a, sp.b, sp.loop, sp.laps ?? null]);
out.pick = [clipPick(clip), clipPick(mid), clipPick({ segs: [] })];
// 要这首的哪些元素：LOW 从头切到尾 = 不要；先切着后来放进来 = 后进；先在后来切掉 = 后切
const L = (...vs) => vs.map((v, i) => ({ at: i * 16, v }));
out.bands = [
  clipBands({ lanes: { lo: L(-25, -25), mid: L(0, -6), hi: L(0) } }),
  clipBands({ lanes: { lo: L(-25, 0), mid: L(0), hi: L(0, -25) } }),
  clipBands({ lanes: {} }),
];
// set 的时间：全场第几拍 = 开演后第几秒
const tempo = JSON.parse(process.env.TEMPO || "[]");
out.sec = JSON.parse(process.env.BEATS || "[]").map((b) => secAt(tempo, b));
out.clock = [0, 59.99, 61, 3599, 3600, 3725].map(clock);
// 曲线一页一页地翻：一页 64 拍（16 小节），每一拍落在哪一页
out.pages = [0, 10, 47.9, 48, 95.9, 96, 400].map((b) => pageStart(b, 64));
out.scenePages = [320, 330, 415.9, 416].map((b) => pageStart(b, 128, 320)); // 按场景看、场景比一页长：从场景的开头数页
// 游标匀着走：132 BPM（每毫秒 0.0022 拍），每帧 16.7 毫秒，引擎每 250 毫秒报一次、每次差 ±0.04 拍
{
  const rate = 132 / 60000, dt = 1000 / 60;
  let shown = 100, truth = 100, target = 100, minStep = 1e9, maxStep = 0;
  for (let i = 1; i <= 600; i++) {
    truth += dt * rate;
    if (i % 15 === 0) target = truth + (i % 30 === 0 ? 0.04 : -0.04); else target += dt * rate;
    const next = glide(shown, target, dt, rate);
    minStep = Math.min(minStep, next - shown); maxStep = Math.max(maxStep, next - shown);
    shown = next;
  }
  out.glide = { min: minStep / (dt * rate), max: maxStep / (dt * rate), off: Math.abs(shown - truth) };
  out.glideSnap = [glide(100, 108, dt, rate), glide(100, 99.5, dt, rate) >= 100, glide(100, 100, 5000, rate) - 100 < 0.6];
}
// 整首波形（Prime 4 的 Track Overview 那种画法）：三段的音量按真实比例加在一起，从底边往上摞；整首最高的那一列画满
{
  // 8 帧、每秒 1 帧、整首 8 秒，画 4 列（一列 2 帧）。不另外抹平（smooth = 0）
  const ow = { rate: 1, n: 8, low: Uint8Array.from([200, 100, 100, 100, 0, 0, 40, 40]), mid: Uint8Array.from([40, 20, 50, 50, 0, 0, 10, 10]), high: Uint8Array.from([10, 0, 0, 0, 0, 0, 0, 0]) };
  out.ovCols = overviewColumns(ow, 4, 8, 0);
  out.ovOut = overviewColumns(ow, 4, 16, 0);           // 画布比曲子长一倍：后一半没有
  out.ovSmooth = overviewColumns(ow, 8, 8, 4)[0];      // 抹平 4 秒：第一列看的是前后各 2 秒
  out.ovStack = stackColumn([0.5, 0.25, 0.125], 60, 40); // 底边 y = 60，满高 40
}
// 元素格子图：旋钮线叠在格子上用的纵轴、某一小节有多满、过完旋钮还剩多少
{
  const flat = { lo: 0, mid: 0, hi: 0, filter: 0, vol: 1 };
  const KICK = [0.8, 0.15, 0.05], HAT = [0, 0.1, 0.9], BASS = [0.85, 0.15, 0];
  out.noon = GRID_NOON;
  out.ovl = [overlayFrac("lo", -25), overlayFrac("lo", eqDb(-3)), overlayFrac("lo", 0), overlayFrac("hi", 6), overlayFrac("vol", 1), overlayFrac("vol", 0.5), overlayFrac("vol", 0)];
  const spans = [[24, 72, 1], [96, 168, 0.6]];
  out.lvl = [23, 24, 71, 72, 96, 167, 168].map((b) => elemLevel(spans, b)).concat([elemLevel(undefined, 3)]);
  out.aud = {
    full: passThrough(KICK, flat),
    kickLowCut: passThrough(KICK, { ...flat, lo: -25 }), hatLowCut: passThrough(HAT, { ...flat, lo: -25 }),
    hatHighDown: passThrough(HAT, { ...flat, hi: -6 }), boost: passThrough(KICK, { ...flat, lo: 6 }),
    faderDown: passThrough(KICK, { ...flat, vol: 0 }), faderHalf: passThrough(KICK, { ...flat, vol: 0.5 }),
    bassHpf: passThrough(BASS, { ...flat, filter: 0.5 }), hatLpf: passThrough(HAT, { ...flat, filter: -0.5 }), hatHpf: passThrough(HAT, { ...flat, filter: 0.5 }),
  };
  out.fpass = [filterPass(0), filterPass(0.25), filterPass(1), filterPass(-1)];
  // 格子的样子：高 = 原曲里有多满；亮 = 旋钮放过去多少（像一盏带调光的灯）
  const look = (lv, w, g) => cellLook(lv, passThrough(w, g));
  out.lamp = LAMP;
  out.look = {
    full: look(1, KICK, flat), weak: look(0.3, KICK, flat), mid: look(0.6, KICK, flat),
    kickLowCut: look(1, KICK, { ...flat, lo: -25 }), bassLowCut: look(1, BASS, { ...flat, lo: -25 }), hatLowCut: look(1, HAT, { ...flat, lo: -25 }),
    hatHighCut: look(1, HAT, { ...flat, hi: -25 }), kickLow9: look(1, KICK, { ...flat, lo: eqDb(-3) }), kickLow11: look(1, KICK, { ...flat, lo: eqDb(-1) }),
    fader0: look(1, KICK, { ...flat, vol: 0 }), fader05: look(1, KICK, { ...flat, vol: 0.05 }), fader2: look(1, KICK, { ...flat, vol: 0.2 }),
    fader3: look(1, KICK, { ...flat, vol: 0.3 }), fader4: look(1, KICK, { ...flat, vol: 0.4 }), fader6: look(1, KICK, { ...flat, vol: 0.6 }), fader10: look(1, KICK, flat),
    bassHpf: look(1, BASS, { ...flat, filter: 0.5 }), hatLpf: look(1, HAT, { ...flat, filter: -0.5 }),
  };
  out.ramp = [0, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 1].map((t) => cellLook(1, t).a);
  // 叠在格子上的四条线上下错开：同一个值，HIGH 最上、推子最下，隔得一样远；不带参数 = 正中（右边的刻度）
  const row = { y: 100, h: 110 };
  out.gy = { hi: gridY(row, "hi", 0.5), mid: gridY(row, "mid", 0.5), lo: gridY(row, "lo", 0.5), vol: gridY(row, "vol", 0.5), mid0: gridY(row, null, 0.5),
    top: gridY(row, "hi", 1), bottom: gridY(row, "vol", 0), box: [100 + 11, 100 + 110 - 2] };
  out.cat = [fxCat({ kind: "echo", route: "send" }), fxCat({ kind: "roll", route: "insert" }), fxCat({ kind: "trans", route: "group" }), fxCat({ kind: "sample", route: "master" })];
  out.gate = { k: FADER_GATE, v: [0, 0.05, 0.2, 0.4, 0.6, 1].map(faderGate) };
  // 整套 set 的时间刻度：120 BPM、600 拍 = 5 分钟 → 每分钟一个；变速的照速度图；长的 set 隔两分钟
  out.ticks = timeTicks({ tempo: [{ at: 0, bpm: 120 }, { at: 600, bpm: 120 }], length: 600 });
  out.ticksLong = timeTicks({ tempo: [{ at: 0, bpm: 120 }, { at: 3600, bpm: 120 }], length: 3600 }).map((t) => t.text);
  const ramp = { tempo: tempo, length: 768 };
  out.ticksRamp = timeTicks(ramp).map((t) => [t.text, +secAt(ramp.tempo, t.beat).toFixed(3)]);
  out.ticksNone = timeTicks({ tempo: [{ at: 0, bpm: 120 }], length: 0 });
}
// EQ 图的「整个场景」「整个交接」两档：全场第几拍落在哪一段（一页显示的就是它）
{
  const ch = { length: 960, scenes: [{ no: 1, start: 0, end: 128 }, { no: 2, start: 128, end: 320 }],
    handovers: [{ n: 1, start: 352, end: 480 }, { n: 2, start: 600, end: 700 }, { n: 3, start: 680, end: 760 }, { n: 4, start: 800, end: 800 }] };
  const sec = (b, m) => { const x = sectionAt(ch, b, m); return [x.start, x.end, x.kind]; };
  out.sect = { s10: sec(10, "scene"), sNeg: sec(-8, "scene"), s200: sec(200, "scene"), s330: sec(330, "scene"), s400: sec(400, "scene"), s500: sec(500, "scene"),
    h10: sec(10, "ho"), h400: sec(400, "ho"), h650: sec(650, "ho"), h720: sec(720, "ho"), h780: sec(780, "ho"), h900: sec(900, "ho"), hEnd: sec(5000, "ho") };
  const bare = sectionAt({ length: 640 }, 100, "scene");
  out.secBare = [bare.start, bare.end, bare.kind];
  // 一页 = 这一段 + 前面带的几小节；快到下一段了提前翻
  const ch2 = { length: 960, scenes: [{ no: 1, start: 0, end: 128 }, { no: 2, start: 128, end: 320 }, { no: 3, start: 320, end: 368 }, { no: 4, start: 368, end: 960 }], handovers: [] };
  const pg = (b, m = "scene") => { const x = pageSection(ch2, b, m); return [x.start, x.end, x.lead]; };
  out.lead = [sectionLead({ start: 0, end: 48 }), sectionLead({ start: 0, end: 96 }), sectionLead({ start: 0, end: 128 }), sectionLead({ start: 0, end: 384 }), sectionLead({ start: 0, end: 592 })];
  out.page = { p0: pg(0), p50: pg(50), p95: pg(95.9), p96: pg(96), p127: pg(127), p128: pg(128), p300: pg(300), p304: pg(304), p319: pg(319), p330: pg(330),
    p336: pg(336), p900: pg(900), neg: pg(-8) };
}
// 两屏：主屏上文字提示放不放得下（先保 EQ 图，再保每台 Deck 的「正在 / 下一步」，最后才是场景的思路）
out.fit = { all: mainFit(900, 76, 725, 584), says: mainFit(790, 76, 725, 584), easy: mainFit(600, 76, 725, 584), none: mainFit(500, 76, 725, 584),
  two: mainFit(700, 76, 500, 584), twoTight: mainFit(650, 76, 500, 584), neg: mainFit(-20, 76, 725, 584) };
// 曲线的行怎么排：一屏时（和以前一样）、两屏时的主屏（行加高、多一行「正在 / 下一步」、不在这一页上的 Deck 组头变细）、没写元素表的谱
{
  const P = (n1, n2, n0) => new Map([[1, { items: [1], n: n1 }], [2, { items: [1], n: n2 }], [3, { items: [], n: 1 }], [4, { items: [], n: 1 }], [0, { items: n0 ? [1] : [], n: 1 }]]);
  const sum = (r) => ({ y: r.y, full: r.full, rows: r.rows.map((x) => `${x.kind}${x.deck ?? ""}${x.param ? "." + x.param : ""}@${x.y}+${x.h}`) });
  out.lay = {
    all: sum(layRows([1, 2, 3, 4], P(1, 2, 1), 9, LN_ALL, new Set([1, 2]), 20, 0, null)),
    main: sum(layRows([1, 2, 3, 4], P(1, 2, 1), 9, LN_MAIN, new Set([1, 2]), 20, LN_MAIN.say, () => true)),
    mainFx: sum(layRows([1, 2, 3, 4], P(1, 2, 1), 9, LN_MAIN, new Set([1]), 20, 0, (d) => d !== 2)),
    bare: sum(layRows([1, 2], P(1, 1, 0), 0, LN_MAIN, new Set(), 0, LN_MAIN.say, () => true)),
    few: layRows([1, 2], P(1, 1, 0), 3, LN_ALL, new Set([1, 2]), 20, 0, null).rowMin,
  };
}
// 两屏：两个窗口怎么打招呼。假的浏览器：一条共用的广播频道（发的人自己收不到）、开出来的窗口就是「第二屏」那个对象
{
  const world = () => {
    const w = { log: [], peers: [], timers: [], store: false, blocked: false, popup: null };
    w.make = (role) => {
      const me = { role, closed: false, full: false, modes: [] };
      me.s = new Screens({ role,
        post: (m) => { w.log.push(`${role}:${m.t}`); for (const p of w.peers) if (p !== me && !p.closed) p.s.onMessage(m); },
        open: () => { if (w.blocked) return null; w.popup = w.make("second"); w.popup.s.start(); return w.popup; },
        close: (win) => { win.closed = true; }, closed: (win) => win.closed,
        closeSelf: () => { me.closed = true; }, toFull: () => { me.full = true; },
        store: { get: () => w.store, set: (v) => { w.store = v; } }, later: (fn) => w.timers.push(fn) }, (m) => me.modes.push(m));
      w.peers.push(me);
      return me;
    };
    w.tick = () => { const t = w.timers.splice(0); for (const fn of t) fn(); };
    return w;
  };
  const sc = {};
  { // 分两屏 → 合成一屏（在主屏上按）
    const w = world(), main = w.make("main");
    main.s.start();
    sc.start = [main.s.mode(), w.log.length];
    sc.split = [main.s.splitOn(), main.s.mode(), w.popup.s.mode(), w.store, w.log.join(" ")];
    main.s.merge();
    sc.merge = [main.s.mode(), w.popup.closed, w.store, main.modes.join(" ")];
  }
  { // 在第二屏上按「合成一屏」：主屏应了，第二屏自己关
    const w = world(), main = w.make("main");
    main.s.splitOn();
    w.popup.s.merge();
    w.tick();
    sc.merge2 = [main.s.mode(), w.popup.closed, w.popup.full, w.store];
  }
  { // 第二个窗口被直接关掉：说了 bye 的、没来得及说的（主屏隔一会看一眼）
    const w = world(), main = w.make("main");
    main.s.splitOn();
    w.popup.s.onUnload();
    sc.bye = [main.s.mode(), w.store];
    main.s.splitOn();
    w.popup.closed = true;
    const before = main.s.mode();
    main.s.poll();
    sc.poll = [before, main.s.mode()];
  }
  { // 主屏刷新了：第二屏还在 → 还是分着；第二屏早关了 → 回到一屏，也不再记着「分着」
    const w = world(), old = w.make("main");
    old.s.splitOn();
    old.closed = true; // 旧的主屏页面没了（刷新）
    const fresh = w.make("main");
    fresh.s.start();
    sc.reload = [fresh.s.mode(), w.log.slice(-2).join(" ")];
    const w2 = world();
    w2.store = true;
    const lone = w2.make("main");
    lone.s.start();
    const asked = lone.s.mode();
    w2.tick();
    sc.stale = [asked, lone.s.mode(), w2.store];
  }
  { // 浏览器拦住了新窗口：什么都不变；主屏不在了，第二屏上按「合成一屏」= 自己变回完整的一页
    const w = world(), main = w.make("main");
    w.blocked = true;
    sc.blocked = [main.s.splitOn(), main.s.mode(), w.store];
    const w2 = world(), alone = w2.make("second");
    alone.s.start();
    alone.s.merge();
    w2.tick();
    sc.alone = [alone.s.mode(), alone.full, alone.closed];
  }
  sc.role = [screenRole("?screen=2"), screenRole(""), screenRole("?x=1&screen=2"), screenRole("?screen=3"), SCREEN2_URL];
  out.screens = sc;
}
console.log(JSON.stringify(out));
"""


@pytest.fixture(scope="module")
def out(tmp_path_factory):
    d = tmp_path_factory.mktemp("live5")
    for name in ("live5.js", "live.js", "chart5.js", "wavedraw.js", "screens.js"):
        shutil.copy(STATIC / name, d / name)
    (d / "package.json").write_text('{"type": "module"}')
    (d / "t.js").write_text(SCRIPT)
    env = {**os.environ, "TEMPO": json.dumps([{"at": b, "bpm": v} for b, v in TEMPO]), "BEATS": json.dumps(BEATS)}
    r = subprocess.run(["node", "t.js"], cwd=d, capture_output=True, text=True, timeout=60, env=env)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def test_knob_units_match_the_two_deck_mixer(out):
    """谱上的 dB 换成钟点位，和两 Deck 调音台（live.js）是同一条曲线；经原生值走一圈也一样。7 点 = 切，12 点 = 0 dB，5 点 = +6。"""
    assert out["hours"] == out["v4"] == out["native"]
    assert out["hours"][0] == -5 and out["hours"][4] == 0 and out["hours"][-1] == 5
    assert out["round"] == [-5, -3, -1, 0, 2, 5]  # 拖旋钮：钟点位 → dB → 钟点位 不走样
    assert out["fader"] == [0, 0.3, 0.6, 1]  # 推子位置 → 增益 → 推子位置
    assert out["frac"] == {"cut": 0, "noon": 0.5, "top": 1, "fOff": 0.5, "vol": 0.6}


def test_source_bar_lines_follow_loops(out):
    """原曲的小节线画在全场的哪一拍：直放时一小节一条；loop 里每一圈从圈头的小节号重新数，圈头单独标出来。"""
    assert out["bars"] == [[8, 2, True], [12, 3, False], [16, 4, False], [20, 5, False],
                           [24, 5, True], [28, 6, False], [32, 5, True], [36, 6, False]]
    assert out["window"] == [[32, 5], [36, 6]]  # 只看一段（画面里的那几小节）也对
    assert out["beats"] == 9  # 按拍数：全场 8–16 两端都算，9 条拍线


def test_waveform_column_reads_the_source_position(out):
    """全场第 g 拍取的是原曲那一刻的波形：起播那一格、loop 每一圈的头是同一格、圈中间不是、片段外没有。"""
    c = out["cols"]
    assert c[0][2] == pytest.approx(128 / 255) and c[0][0] == 0
    assert c[1][0] == 1 and c[3][0] == 1 and c[2][0] == 0
    assert c[4] is not None and out["outside"] is None


def test_click_on_the_whole_track_maps_to_a_global_bar(out):
    """点整首波形上的一个位置：换成这套谱里第一次放到那里的全场拍；这套谱不放的那一段（起播点之前、停之后）点不了。"""
    # 片段：全场 8 起播、从原曲第 4 拍放到第 20 拍（全场 24），然后在原曲 16–24 拍转圈到全场 40
    assert out["g"] == [8, 14, 23.5, 20, 28, 31, None, None, None]  # 原曲 16–20 拍直放时先放到过一次（全场 20–24）
    assert out["gmid"] == [0, 5, 6, 7.5, None, None]  # 从圈中间（第 6 拍）起播：圈头第 4 拍要等转回来（全场第 6 拍）
    assert out["spans"] == [[4, 20, False, None], [16, 24, True, 2]]  # loop 的那一圈：原曲 16–24 拍，转 2 圈


def test_selected_span_and_needed_bands(out):
    """整首波形上框出来的「选用哪一段」= 放到的最前面到最后面；「要哪些元素」按三个频段的 EQ 从头到尾怎么摆。"""
    assert out["pick"] == [{"a": 4, "b": 24}, {"a": 4, "b": 12}, None]
    assert out["bands"] == [{"lo": "off", "mid": "on", "hi": "on"}, {"lo": "in", "mid": "on", "hi": "out"},
                            {"lo": "on", "mid": "on", "hi": "on"}]


def test_set_time_matches_the_compiler(out):
    """画面上的 Set 时间（全场第几拍是第几秒）和编译器的速度图是同一个算法。"""
    from djstudio.v5.compile import TempoMap

    tm = TempoMap(TEMPO)
    assert out["sec"] == pytest.approx([tm.sec_at(b) for b in BEATS], abs=1e-6)
    assert out["clock"] == ["0:00", "0:59", "1:01", "59:59", "1:00:00", "1:02:05"]


def test_curve_pages_stay_put_and_flip_with_look_ahead(out):
    """EQ 曲线一页一页地看：一页里的线不动（同一页里的拍都落在同一个页头），游标走到最后四分之一页才翻，
    新的一页正好从游标那里开始——后面至少四分之一页一直看得到。"""
    assert out["pages"] == [0, 0, 0, 48, 48, 96, 384]  # 16 小节一页：每 12 小节翻一次
    assert out["scenePages"] == [320, 320, 320, 416]  # 场景从第 320 拍起、一屏 32 小节：从场景的开头数


def test_cursor_glides_instead_of_stopping_and_jumping(out):
    """引擎的拍一块一块报上来（每次和画面差几十毫秒）：游标照样匀着走——每一帧走的拍数和正常速度差不到两成，
    不停、不往回走，也不越走越偏；差得多了（卡住、跳转）才直接过去。"""
    g = out["glide"]
    assert 0.8 < g["min"] <= g["max"] < 1.2
    assert g["off"] < 0.06
    assert out["glideSnap"] == [108, True, True]  # 差 8 拍：直接过去；目标在后面：停着不退；隔了很久才画下一帧：不会一下窜出去


def test_whole_track_waveform_is_stacked_from_the_bottom_like_engine(out):
    """整首波形照 Prime 4 的 Track Overview：一列 = 这一小段时间里三段各自的平均，三段按真实的比例加在一起（不各自拉满），
    从底边往上摞——低频贴着底边，中频接在上面，高频在最上面；整首统一一个比例，最高的那一列正好画满。"""
    c = out["ovCols"]
    # 第一列：low (200+100)/2 = 150，mid 30，high 5 → 一共 185，是最高的一列 → 画满
    assert c[0] == pytest.approx([150 / 185, 30 / 185, 5 / 185]) and sum(c[0]) == pytest.approx(1)
    assert c[1] == pytest.approx([100 / 185, 50 / 185, 0])  # 三段的比例是真实的：高频没有就没有，不拉满
    assert c[2] == [0, 0, 0] and c[3] == pytest.approx([40 / 185, 10 / 185, 0])  # 静音 = 0
    assert out["ovOut"][1] is not None and out["ovOut"][2] is None and out["ovOut"][3] is None  # 曲子以外没有
    assert out["ovSmooth"][0] > out["ovSmooth"][1] > out["ovSmooth"][2] > 0  # 抹平以后还是低 > 中 > 高
    (y_lo, h_lo), (y_mid, h_mid), (y_hi, h_hi) = out["ovStack"]
    assert (h_lo, h_mid, h_hi) == (20, 10, 5)
    assert (y_lo, y_mid, y_hi) == (40, 30, 25)  # 低频从底边 60 往上 20，中频接在它上面，高频接在中频上面


def test_element_grid_axis_and_what_is_left_after_the_knobs(out):
    """元素格子图（曲谱规范 v5 第 14 节）。旋钮线叠在格子上：7 点在最下面，12 点和推子 10 在同一条线上，5 点到顶，中间按钟点位匀着排。
    旋钮放过去多少 =（每个频段的份额 × 那个频段过 EQ、Filter 以后剩多少，加起来）× 推子的位置；和这个声部本来有多满无关。"""
    noon = out["noon"]
    assert out["ovl"] == pytest.approx([0, noon * 0.4, noon, 1, noon, noon / 2, 0])  # 7 点、9 点、12 点、5 点；推子 10 / 5 / 0
    assert out["lvl"] == [0, 1, 1, 0, 0.6, 0.6, 0, 0]  # 小节从 0 数、不含末尾；没写 = 没有
    a = out["aud"]
    assert a["full"] == pytest.approx(1)
    assert a["kickLowCut"] == pytest.approx(0.2)  # 切了 LOW：kick 只剩它在中、高频的那一点（0.15 + 0.05）
    assert a["hatLowCut"] == pytest.approx(1)  # 镲不在低频：切 LOW 对它没影响
    assert a["hatHighDown"] == pytest.approx(0.1 + 0.9 * 10 ** (-6 / 20))  # HIGH 退 6 dB：高频那九成剩一半
    assert a["boost"] == pytest.approx(1)  # 12 点以上按全放过去算
    assert a["faderDown"] == 0 and a["faderHalf"] == pytest.approx(1)  # 推子在底 = 没有；推到一半不影响（推子只是一道门，见下一个测试）
    assert a["bassHpf"] == pytest.approx(0.15) and a["hatLpf"] == pytest.approx(0.1) and a["hatHpf"] == pytest.approx(1)  # Filter 往右先吃低频，往左先吃高频
    assert out["fpass"] == [[1, 1, 1], [0.5, 1, 1], [0, pytest.approx(0.2), 1], [1, pytest.approx(0.2), 0]]


def test_cells_light_up_and_go_dark_with_the_knobs(out):
    """格子的亮灭只看旋钮放过去多少，高矮只看原曲里有多满——两样不混。EQ 全开 = 全亮；LOW 没开：kick、bass 灭（画面上只剩麻点），
    闭镲照样全亮；切掉 HIGH 反过来。亮度是调光灯式的：剩不到两成算灭，八成以上全亮，中间一路变亮。
    推子只是一道门：3 以上不影响（EQ 全开的格子就是亮的），2 是半亮，1 以下才灭。"""
    k = out["look"]
    assert out["lamp"] == {"off": 0.2, "full": 0.8}
    # 高矮：满 / 中 / 弱，和旋钮无关
    assert [k[n]["h"] for n in ("full", "mid", "weak")] == pytest.approx([1.0, 0.68, 0.44])
    assert k["kickLowCut"]["h"] == k["full"]["h"] == 1.0
    # 亮灭：原曲里弱不弱不影响亮度
    assert k["full"]["a"] == k["weak"]["a"] == pytest.approx(1.0) and k["full"]["lit"]
    assert not k["kickLowCut"]["lit"] and not k["bassLowCut"]["lit"] and k["kickLowCut"]["a"] == 0
    assert k["hatLowCut"]["lit"] and k["hatLowCut"]["a"] == pytest.approx(1.0)  # 切 LOW 碰不到镲
    assert not k["hatHighCut"]["lit"]
    assert k["kickLowCut"]["a"] < k["kickLow9"]["a"] < k["kickLow11"]["a"] <= k["full"]["a"]  # LOW 一点一点放回来：一路变亮
    assert k["kickLow9"]["lit"] and 0.3 < k["kickLow9"]["a"] < 0.9  # 亮着的最暗也有三成：和麻点分得开
    assert not k["bassHpf"]["lit"] and not k["hatLpf"]["lit"]  # Filter 拧到一半：高通吃掉 bass，低通吃掉镲
    r = out["ramp"]
    assert r[0] == r[1] == r[2] == 0 and r[-1] == r[-2] == pytest.approx(1.0)
    assert all(a < b for a, b in zip(r[2:6], r[3:7]))  # 两成到八成之间一路变亮
    # 推子这道门
    assert out["gate"]["k"] == {"off": 0.05, "full": 0.4}
    gv = out["gate"]["v"]
    assert gv[0] == gv[1] == 0 and gv[3] == gv[4] == gv[5] == 1 and 0 < gv[2] < 1
    assert not k["fader0"]["lit"] and not k["fader05"]["lit"]
    assert k["fader2"]["lit"] and 0.3 < k["fader2"]["a"] < 0.7  # 推子 2：半亮
    assert k["fader3"]["a"] == k["fader4"]["a"] == k["fader6"]["a"] == k["fader10"]["a"] == pytest.approx(1.0)  # 推子 3 以上：EQ 全开都是全亮


def test_the_four_knob_lines_on_the_grid_sit_side_by_side(out):
    """四条线同一个值时上下错开（HIGH、MID、LOW、推子，和左边图例的顺序一样），不会只看见最上面那条；
    错开以后最高、最低也不出格子那一块。效果的带子按怎么接进去分三种颜色。"""
    g = out["gy"]
    ys = [g["hi"], g["mid"], g["lo"], g["vol"]]
    steps = [b - a for a, b in zip(ys, ys[1:])]
    assert steps == pytest.approx([5.5, 5.5, 5.5])  # 线宽 4.5 + 1
    assert g["mid0"] == pytest.approx((g["mid"] + g["lo"]) / 2)
    assert g["top"] - 2.25 >= g["box"][0] and g["bottom"] + 2.25 <= g["box"][1]
    assert out["cat"] == ["send", "proc", "proc", "sample"]


def test_eq_view_pages_by_scene_or_by_handover(out):
    """EQ 图一页看多少（曲谱规范 v5 第 5 节）。「整个场景」：一页 = 游标所在的场景；这里没写场景，就按交接分，但不伸进旁边的场景。
    「整个交接」：一页 = 一次主要的交接，叠着的几次并成一段；不在交接里 = 两次交接之间那一段；直接接上的（零长度）只当分界。"""
    s = out["sect"]
    assert s["s10"] == s["sNeg"] == [0, 128, "scene"] and s["s200"] == [128, 320, "scene"]
    assert s["s330"] == [320, 352, "gap"]  # 场景 2 完了、交接 1 还没开始：不伸回场景里
    assert s["s400"] == [352, 480, "ho"]  # 没写场景的地方正好在交接里：一页 = 这次交接
    assert s["s500"] == [480, 600, "gap"]
    assert s["h10"] == [0, 352, "gap"]  # 「整个交接」不看场景：开头到第一次交接是一段
    assert s["h400"] == [352, 480, "ho"]
    assert s["h650"] == s["h720"] == [600, 760, "ho"]  # 交接 2、3 叠着：并成一段
    assert s["h780"] == [760, 800, "gap"] and s["h900"] == s["hEnd"] == [800, 960, "gap"]  # 零长度的交接只当分界
    assert out["secBare"] == [0, 640, "gap"]  # 没有场景也没有交接：整场一段（太长的由画面自己分页）


def test_eq_view_turns_the_page_before_the_next_section_starts(out):
    """EQ 图提前翻页（用户要的：新曲子进来之前画面已经换过去，交接在画面中间，不是走到最右边才跳）。
    一页 = 游标所在的那一段，往前多带几小节（24 小节以下带 4 小节，96 小节以上带 16 小节，中间带 8 小节）；
    游标走到「下一段开头前这么多小节」就换成下一段的页，所以翻页以后游标在最左边、下一段的开头在它右边。"""
    assert out["lead"] == [16, 32, 32, 64, 64]  # 12、24、32、96、148 小节的段：带 4 / 8 / 8 / 16 / 16 小节（拍）
    p = out["page"]
    assert p["p0"] == p["neg"] == p["p50"] == [0, 128, 0]  # 第一段前面没有东西可带
    assert p["p95"] == [0, 128, 0]  # 下一段（48 小节 → 带 8 小节 = 32 拍）在 128：到 96 拍才翻
    assert p["p96"] == p["p127"] == p["p128"] == p["p300"] == [96, 320, 32]  # 提前 8 小节翻过去，页从游标这里开始，下一段的开头在第 128 拍
    # 第 320–368 拍那一段只有 12 小节，后面紧跟 148 小节的一段（提前 16 小节 = 从第 304 拍起）：一步翻到长的那一页，短的整个带在里面
    assert p["p304"] == p["p319"] == p["p330"] == p["p336"] == p["p900"] == [304, 960, 64]


def test_time_ticks_of_the_whole_set(out):
    """整套 set 的安排图底下的时间刻度：一分钟一个（长的 set 隔两分钟、五分钟），落在速度图算出来的那一拍上；不含开头和结尾。"""
    assert [(t["text"], round(t["beat"], 3)) for t in out["ticks"]] == [("1:00", 120), ("2:00", 240), ("3:00", 360), ("4:00", 480)]
    assert out["ticksLong"][:3] == ["2:00", "4:00", "6:00"] and len(out["ticksLong"]) == 14  # 30 分钟：两分钟一个
    for text, sec in out["ticksRamp"]:  # 变速的 set：刻度那一拍正好是那个时间
        m, sc = text.split(":")
        assert sec == pytest.approx(int(m) * 60 + int(sc), abs=0.01)
    assert len(out["ticksRamp"]) >= 4 and out["ticksNone"] == []


def test_main_screen_keeps_the_eq_view_first_then_the_text_hints(out):
    """两屏时的主屏（用户要的：Set 安排图 + EQ / 效果，文字提示放大，「没地方就放到第二屏」）：窗口有多高决定放哪些文字提示。
    先保 EQ 图；够高再放每台 Deck 的「正在 / 下一步」；忙的页（三台 Deck 展开）上也放得下，才连场景的思路一起放。"""
    f = out["fit"]
    assert f["all"] == {"logic": True, "says": True, "h": 824}  # 够高：三样都放，图铺剩下的高
    assert f["says"] == {"logic": False, "says": True, "h": 790}  # 放了场景的思路，忙的页就放不下了：只放「正在 / 下一步」
    assert f["easy"] == {"logic": False, "says": True, "h": 600}  # 只在松的页上放得下：照放（忙的页上那一行自己让出来）
    assert f["none"] == {"logic": False, "says": False, "h": 500}  # 再矮：文字提示只在第二屏
    assert f["two"]["logic"] and f["two"]["says"]  # 只有两台 Deck 的谱：没有「忙的页」，按两台展开、格子不压算
    assert f["twoTight"] == {"logic": False, "says": True, "h": 650} and f["neg"]["h"] == 0


def test_two_windows_split_and_merge(out):
    """「分两屏 / 合成一屏」：两个窗口是同一个页面开了两次（各连各的服务器），screens.js 只管谁是主屏、谁是第二屏、现在是不是分着。
    第二个窗口不管怎么没的（按按钮、直接关掉、没来得及打招呼），主屏都回到一屏：东西不会少。"""
    s = out["screens"]
    assert s["start"] == ["all", 0]  # 平常就是一屏，不往外说话
    assert s["split"] == [True, "main", "second", True, "second:hello"]  # 按「分两屏」：这个窗口变主屏，新开的是第二屏
    assert s["merge"] == ["all", True, False, "main all"]  # 按「合成一屏」：第二个窗口关掉，这边回到一屏
    assert s["merge2"] == ["all", True, False, False]  # 在第二屏上按：它自己关（不是变成又一个完整的页面）
    assert s["bye"] == ["all", False] and s["poll"] == ["main", "all"]
    assert s["reload"] == ["main", "main:ping second:pong"]  # 主屏刷新：问一声，第二屏还在就还是分着
    assert s["stale"] == ["all", "all", False]  # 没人应：不分，也不再记着
    assert s["blocked"] == [False, "all", False]
    assert s["alone"] == ["second", True, False]  # 主屏不在了：第二屏变回完整的一页
    assert s["role"] == ["second", "main", "second", "main", "/?screen=2#home"]


def test_lane_rows_single_screen_as_before_and_bigger_on_the_main_screen(out):
    """曲线那张图的行。一屏时和以前一样（这一页上没有片段的 Deck 只留组头，整块的高按「每台都展开、格子最矮」算）；
    两屏时的主屏：标尺、组头、效果的带子加高，展开的 Deck 多一行「正在 / 下一步」，不在这一页上的 Deck 组头只留细的一条
    （它的效果还在这一页上的不变细）；没写元素表的谱每台都展开。"""
    a = out["lay"]["all"]
    assert a["rows"] == ["ruler@0+22", "head1@24+21", "grid1@47+193", "param1.filter@242+22", "head2@273+38", "grid2@313+193", "param2.filter@508+22",
                         "head3@539+21", "head4@569+21", "head0@599+21"]
    assert (a["y"], a["full"]) == (622, 808)
    m = out["lay"]["main"]
    assert m["rows"] == ["ruler@0+24", "head1@26+27", "say1@55+30", "grid1@87+193", "param1.filter@282+22", "head2@313+50", "say2@365+30", "grid2@397+193",
                         "param2.filter@592+22", "head3@623+20", "head4@652+20", "head0@681+27"]
    assert m["y"] == 710
    f = out["lay"]["mainFx"]  # Deck 2 不在这一页上，但它的效果（尾音）还在：组头照原样留着，带子画得下
    assert f["rows"][4:] == ["head2@281+50", "head3@340+20", "head4@369+20", "head0@398+27"] and f["y"] == 427
    b = out["lay"]["bare"]  # 没写元素表：一行一条线，每台都展开、都有「正在 / 下一步」；没有进主输出的效果就没有那一组
    assert b["rows"][:8] == ["ruler@0+24", "head1@26+27", "say1@55+30", "param1.hi@87+24", "param1.mid@113+24", "param1.lo@139+24", "param1.filter@165+24", "param1.vol@191+24"]
    assert b["y"] == 415 and len(b["rows"]) == 15
    assert out["lay"]["few"] == 20  # 只有三个声部的谱：格子最矮 20（左边图例的四行要放得下）
