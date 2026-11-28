// 两屏：把四 Deck 的演出画面分到两个浏览器窗口（第二个拖到另一台显示器上）。
//
// 两个窗口是同一个页面开了两次：各连各的服务器（/api/events），画的是同一份状态，所以不用互相传数据；
// 这里只管「谁是主屏、谁是第二屏、现在是不是分着」：
//   主屏（平常的那个窗口）   分着的时候只留 Set 安排图和 EQ / 效果（live5.js 的 setScreen("main")）
//   第二屏（/?screen=2）     其余的：整首曲子、滚动波形、接下来的动作、运行日志（setScreen("second")）
// 窗口之间用 BroadcastChannel 打招呼：
//   第二屏 → 主屏   hello（开好了）· pong（我在）· bye（要关了 / 要刷新了）· merge（在我这边按了「合成一屏」）
//   主屏 → 第二屏   ping（我刷新了，你还在吗）· close（合成一屏：你关掉）· merged（收到 merge 了）
// 第二个窗口被直接关掉：主屏收到 bye（或者发现窗口没了）就回到一屏，东西不会少。
// 开窗口、关窗口、存不存「分着」这些碰浏览器的事由 env 给（app.js），这个类本身不碰 window，测试里用假的 env 跑。

export const SCREEN2_URL = "/?screen=2#home";

// 这个窗口是哪一个：地址里带 screen=2 的是第二屏
export function screenRole(search) {
  return new URLSearchParams(search || "").get("screen") === "2" ? "second" : "main";
}

export class Screens {
  // env：{ role, post(msg), open() → 窗口 | null, close(win), closed(win), closeSelf(), toFull(), store: { get(), set(bool) }, later(fn, ms) }
  // onChange(mode)：这个窗口该显示哪一部分变了（"all" | "main" | "second"）
  constructor(env, onChange) {
    this.env = env;
    this.role = env.role === "second" ? "second" : "main";
    this.split = this.role === "second";
    this.win = null;
    this.onChange = onChange || (() => {});
    this._asking = false;
    this._waiting = false;
  }

  mode() {
    return this.role === "second" ? "second" : this.split ? "main" : "all";
  }

  // 页面加载好以后叫一次。第二屏：告诉主屏「我开好了」；主屏：上次是分着的（刷新了一下）就问一声第二屏还在不在
  start() {
    if (this.role === "second") { this.env.post({ t: "hello" }); return; }
    if (!this.env.store.get()) return;
    this._asking = true;
    this.env.post({ t: "ping" });
    this.env.later(() => { if (this._asking) { this._asking = false; this.env.store.set(false); } }, 800); // 没人应：第二屏早就关了
  }

  // 主屏上按「分两屏」。开不出窗口（被浏览器拦了）返回 false，什么都不变
  splitOn() {
    if (this.role !== "main" || this.split) return true;
    const win = this.env.open();
    if (!win) return false;
    this.win = win;
    this._set(true);
    return true;
  }

  // 「合成一屏」。主屏上按：关掉第二个窗口，自己回到一屏。
  // 第二屏上按：告诉主屏，主屏应了自己就关；主屏不在了（没人应）自己变回完整的一页
  merge() {
    if (this.role === "second") {
      this._waiting = true;
      this.env.post({ t: "merge" });
      this.env.later(() => { if (this._waiting) { this._waiting = false; this.env.toFull(); } }, 600);
      return;
    }
    this.env.post({ t: "close" });
    if (this.win) this.env.close(this.win);
    this.win = null;
    this._set(false);
  }

  onMessage(m) {
    const t = m && m.t;
    if (this.role === "second") {
      if (t === "ping") this.env.post({ t: "pong" });
      else if (t === "close") this.env.closeSelf();
      else if (t === "merged") { this._waiting = false; this.env.closeSelf(); }
      return;
    }
    if (t === "hello" || t === "pong") { this._asking = false; this._set(true); }
    else if (t === "bye") { this.win = null; this._set(false); }
    else if (t === "merge") { this.win = null; this._set(false); this.env.post({ t: "merged" }); }
  }

  // 这个窗口要关了 / 要刷新了
  onUnload() {
    if (this.role === "second") this.env.post({ t: "bye" });
  }

  // 隔一会看一眼：自己开的第二个窗口没了（没来得及说 bye），回到一屏
  poll() {
    if (this.role === "main" && this.split && this.win && this.env.closed(this.win)) { this.win = null; this._set(false); }
  }

  _set(v) {
    if (v === this.split) return;
    this.split = v;
    this.env.store.set(v);
    this.onChange(this.mode());
  }
}
