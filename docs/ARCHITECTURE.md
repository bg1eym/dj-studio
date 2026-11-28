# 架构

```
浏览器（原生 JS，无构建）
  曲库/波形 · Set 编辑与校验 · 演出监控 · 体检
        ⇅ HTTP JSON + SSE（实时状态 ~5Hz、日志、任务进度）
FastAPI（djstudio/web/app.py，只绑 127.0.0.1）
        │
Studio 服务层（djstudio/studio.py）—— 网页和命令行唯一入口
  ├─ library/   导入（复制到托管曲库、按内容去重）、ffmpeg 解码、确定性分析、studio.sqlite
  ├─ setfile + techniques + compiler   djset/2（小节、人读单位）→ 引擎程序（拍、Mixxx 原生值）+ 校验
  ├─ mixxx/     mixxxdb 读写（网格解码、AutoDJ 队列）、进程控制、mixxx.cfg
  ├─ engine/    protocol（分帧）· link（IAC / 模拟器）· client（状态、确认、失联）· conductor（逐段指挥）
  └─ probe      真机逐条验证 Mixxx 行为
        ⇅ IAC 虚拟 MIDI 总线：SysEx 分帧 JSON（备用：CC 流）
Mixxx + DJStudio.js（控制器映射）
  20ms 时间线 · 自动化曲线 · B 起播 + 相位校正 · AutoDJ 装载器 · 100ms 状态回传
```

## 两种引擎（`Config.engine`，`DJSTUDIO_ENGINE`）

- **builtin（默认）**：不连本机的 Mixxx——`Studio._mixxx_tracks()` 返回空（不读 Mixxx 曲库），连 Mixxx 的操作（同步、校正 Mixxx 网格、
  真机探测、IAC 连接）直接报错。网格用自己分析的 `own_grid`，曲库页手动填的（`tracks.grid_bpm` / `grid_first`）优先（`Track.chosen_grid()`）；一键分析只有 音频分析 → 读打碟谱 → 生成 set → 准备内置引擎 四步；
  「开始演出」= 在**声音引擎** `djstudio-engine`（`tools/mixxx-engine`：只编了 Mixxx 2.5.6 的引擎核心）里跑同一份 `DJStudio.js` 和同一个 conductor
  （和预演同一套，`Studio.rehearse(builtin=True)`）。原速时出声（PortAudio → 系统默认输出，引擎在声卡回调里处理，同 Mixxx 的 SoundManager）；
  可以倍速（没有声音）、从第 k 段过渡开始。找不到声音引擎时退回 Node 模拟器（`sim/fake_mixxx.mjs`，没有声音）。
  分析也用声音引擎解码（`--decode`），和播放是同一个 Mixxx 解码器；分析结果记下解码器，换了就重新分析。
- **mixxx**：下面的结构图——`DJStudio.js` 作为控制器映射跑在本机的 Mixxx 里，经 IAC 通信。

## 两代谱，两条执行的路

| | v1–v4 的打碟谱 | v5 的曲谱（四 Deck） |
|---|---|---|
| 模型 | `djset/2`：曲目 + 相邻两首之间的过渡（`setfile.py`） | `djset/3`：素材、片段、场景、参数曲线、Loop、效果，全在一条全场拍轴上（`v5/model.py`） |
| 解析 | `plan/mdplan.py`、`plan/cdw.py` | `v5/score.py`（带行号的错误和提示，两者分开） |
| 编译 | `compiler.py` → 每段过渡一份程序 | `v5/compile.py` + `v5/livefx.py` → 一份执行计划 `djplan/1` + 图谱数据，绑定引擎的能力签名（`v5/caps.py`） |
| 执行 | `DJStudio.js`（20 ms tick）+ AutoDJ + conductor | 引擎里的调度器 `tools/mixxx-engine/djs5/`（每个音频块，落在采样上）+ `v5/runner.py` |
| 引擎 | 内置引擎、或本机的 Mixxx | 只有内置引擎（`DJSTUDIO_V5=1` 起成调度器模式）；没有声音引擎时用现编的模拟器 `sim5` |
| 界面 | `live.js` | `live5.js`（和 `live.js` 同一套波形、旋钮、推子、电平表，排成四台 Deck：整套 set 的安排（鼠标放上去看那个位置的 set 时间）+ 每台 Deck 整首曲子的波形（选用的那一段、hot cue、点哪放哪） + 播放区（这个场景的思路 + 每台的滚动波形，每台一行「正在 / 下一步」，带谱上写的为什么）+ 四路调音台和每台的 EQ 曲线并排（曲线一页一页地翻，页不动、游标走；谱上写了元素表时每台 Deck 是一张元素格子图——一行一个声部、格子的高 = 原曲里有多满、亮灭 = 过完 EQ / Filter 还剩多少（实心 = 亮，麻点 = 切掉了；`live5.js` 的 `passThrough` / `cellLook`）、旋钮的线叠在上面、左边一列是线的图例和读数；这张图只显示正在放的那一页，不能用鼠标挪；一页 = 一个场景或一次交接，整段压进一页，并且提前翻、开头带着上一段的最后几小节（`sectionAt` / `pageSection`，写法见曲谱规范第 5 节），元素表由 `v5/elements.py` 读）；整首波形是 Prime 4 / Engine DJ 的 Track Overview 画法（三个频段的音量按真实比例从底边往上摞、放过的变暗，`wavedraw.js` 的 `overviewColumns` / `drawStack`，依据见那里的注释）；各块定高定宽，放的时候不挪；写不下的字鼠标放上去看全的；hot cue 由 `v5/hotcue.py` 按谱算，主线 / 工具 / 主要的交接由 `v5/mainline.py` 按角色分）；**画得省**：每张画布上不动的那一层存成离屏的图（EQ 图一页一张：`_paintLanes`；滚动波形每台一条比画面宽两倍的：`_paintDeckStrip`），每帧只贴图加游标，游标没挪过一个屏幕像素就不画；**分两屏**：同一个页面开两个窗口（第二个的地址带 `?screen=2`），各连各的 `/api/events`、画同一份状态，`live5.js` 的 `setScreen("main" / "second")` 决定这个窗口显示哪几块（主屏 = Set 安排图 + 调音台 + 曲线，版面按窗口的高铺满：`mainFit` / `layRows`；第二屏 = 其余的），窗口之间谁是主屏、是不是分着由 `screens.js` 用 BroadcastChannel 协调）、`handover.html`（交接说明，画法在 `chart5.js`） |

`Studio` 按谱的版本分到两条路上（`studio.v5 = Service5`）；v4 这条路的代码没有因为 v5 改动。旧 set 可以经适配器（`v5/legacy.py`）转成 v5 的项目，
转换前后逐点比对（`legacy.check`，`djstudio v5check`），但默认仍走原来的路。调度器的结构、协议、混音链路见 [ENGINE5.md](ENGINE5.md)。

## 分工：快的在引擎，慢的在 Python

| 层 | 做什么 | 不做什么 |
|---|---|---|
| `DJStudio.js`（Mixxx 内） | 按「过渡程序」执行：每 20ms 根据 A 的播放位置算时间线拍位，插值所有曲线并写控件；到点起播 B（补偿 tick 延迟）、定期相位校正；执行事件（停 A、loop）；AutoDJ 脉冲装载；回传状态 | 不做任何决策，不知道整套 set |
| conductor（Python） | 装载下一首并用时长 + 网格 BPM 核对身份；提前下发下一段程序；监控进度；失联 / 停滞 / 超时处理；淡出停止 | 不做实时控制 |

过渡程序在 B 装载完成后就下发（通常提前几分钟），**即使 Python 卡住，这一段也会按谱面执行完**。

### 一键：打碟谱 → 可以演出

`Studio.auto_prepare()` 是一个分 6 步的后台任务（`Job.stages` / `progress`，网页一个进度条）：音频分析 → 读打碟谱
（`plan/cdw.py`：pypdf 取带坐标的文字，按表头的 x 分列）→ Mixxx 扫描 + 分析（`_sync`）→ 网格核对与自动校正（`_fix_grids`）
→ 打碟谱转 set（`plan/convert.py`：曲目匹配、小节对齐、钟点位换算；小节相位按谱写回曲库后再转一次）→ 准备（`_prepare`）。
网页上传走 `PUT /api/upload?name=…`（请求体就是文件），音频复制进托管曲库，打碟谱（PDF 或 .md）存到 `~/DJStudio/plans/`（最新的就是当前打碟谱）。
读谱按扩展名分：`.md` → `plan/mdplan.py`（《打碟谱规范》docs/SCORE_SPEC.md，按表头认列，报错带行号），`.pdf` → `plan/cdw.py`；两者都产出 `cdw.Plan`。
`GET /api/score/spec.md`、`/api/score/template.md` 给出规范和模板（打包的 App 里在 `djstudio/docs/`）。
演出中点波形：`POST /api/seek {track, bar}` → `Studio.seek`：`seek_target` 按整套 set 把「第几首第几小节」换成从哪开始（点在进来的过渡里 = 上一首在那一刻、从过渡中途开始；点在交完以后 = 下一首在那一刻），0.15 秒淡出后用「继续」同一条路（`rehearsal_set` + `compile(resume=True)` + conductor 的 resume）在**同一个引擎**上重新开一场（`_start_run`）：引擎进程不重开，开演时就把整套 set 的每一首装进引擎曲库，跳到哪一首都不用重开。conductor 等引擎时有新消息就重看（不再固定 0.25 秒看一次）；状态帧要比程序下发晚才算数（上一场同名程序的状态不算）。
一份谱 = 一套 set：`GET /api/plans` 列出放进来过的谱（`Studio.plans`），`POST /api/plans/select` 换成某一份（改它的修改时间，最近的 = 当前的，再找曲子 / 自动分析）。一键分析的 `Job.plan` 记着是哪份谱的，首页只把当前谱的分析结果当「可以演出了」。
过渡 / 开场 / 结尾可以引用谱上的 hot cue（SCORE_SPEC.md 5.3，`mdplan.ref_cue`）：小节.拍写的读谱时就换好，时间写的记成 `Plan.cue_refs`，曲子分析完后在 `convert` 里换成拍。不拿垫子去和过渡表核对。

放进打碟谱后 `Studio.find_plan_tracks()` 在后台把谱上还缺的歌去 `Config.find_dirs`（默认 下载 / 桌面 / 文稿 / 音乐）里找：
`plan/convert.py` 的 `file_matches` 按文件名比（去掉编号和标点后的字符相似度、词集合相似度取大的，门槛 0.85），
`duration_ok` 核对时长，找到的导入托管曲库。之后（以及每个音频上传完）调 `Studio.maybe_auto()`：谱上的歌都齐了就自动开始一键分析，
同一份谱 + 同一组歌只自动开始一次。网页首页（`app.js` 的 `renderHome`）按状态换屏：放打碟谱 → 进度条 → 可以演出 → 演出画面。

启动（`selfupdate.py`）：从 git 仓库运行时先 `git pull --ff-only`，有新提交就（依赖变了先重装）`os.execv` 重启自己；
端口被之前开着的 DJ Studio 占着就先关掉它。网页文件都带 `Cache-Control: no-cache`，右上角显示版本和提交号。

### 网页怎么「看见」旋钮

引擎每 100ms 的状态帧里带 `m`（每个通道从 Mixxx **读回**的 hi / mid / lo / filter / echo / reverb / vu_meter）、`x`（crossfader）、
`mv`（主输出电平），以及 deck 位置和程序时间线位置 `pg.tl`。Python 原样经 SSE 每 100ms 推给网页；`web/static/live.js` 画两条滚动波形、
混音台和过渡时间线，两帧之间按播放速度外推位置。计划（编译出的曲线）和实际（读回的旋钮）分开画：时间线上是计划，旋钮是实际。

画面和声音对齐：Python 收到状态帧时记下墙钟，`engine_state()` 给出 `at` = 收到时刻 + 声卡报的输出延迟（Unix 毫秒）
= 帧里的位置从扬声器出来的时刻。网页按 `at`（换算到页面时钟）外推播放头，而不是按网页收到 SSE 的时刻
（中间隔着 50–150ms 不等的轮询）。拍线、波形来自分析，分析用的解码和播放是同一个解码器、同一套帧号（见 MIXXX_NOTES「CoreAudio」一条）。

**预演**：同一套 conductor + `DJStudio.js`，在声音引擎里跑但不出声（没有声音引擎时用 Node 模拟器；`Studio.rehearsal_link_factory` 可以换）。

**任何时候只有一个引擎在出声**：开始演出 / 预演要先启动引擎进程（Mac 上几秒）。`Studio.rehearse` 用一把锁挡住同时到的
第二个请求（「正在启动，稍等」），开新的之前先关掉上一场留着最后画面的引擎；网页按钮在请求进行中变灰。0.3.2 以前连点两次会开出两个
引擎、两套声音叠在一起，点「停止」只停网页正在看的那个。**停止**：内置引擎淡出 1 秒后立刻关掉引擎进程（声音一定停），
`last_play` 记下这一场从哪开始（set / 第几首 / 第几小节 / 倍速），网页按它找编译结果。

**停下后「继续」**：`Studio.stop` 先记下停在哪（`resume_point`：A 还在放就是 A 当前的拍，A 已经交给 B 就是 B 的），
`Studio.resume` 用 `rehearsal_set(start=(第几首, 第几小节))` 截出从那里开始的 set（`compile_set(resume=True)` 允许第 1 首
从第 1 段过渡中途开始）。conductor 的 resume 流程：起播前用 `param` 命令把 A 的推子 / 旋钮摆到时间线当前位置的值 → A 起播
（两边都没在播时只能往 deck1 装，所以 B 要等 A 起播后才装）→ 装 B → 下发带 `resume` 的程序：`DJStudio.js` 不按 late 拒绝，
`startB` 按已经过去的拍数把 B 定位到对应的拍再起播（Mixxx 起播时对齐相位），曲线从时间线当前位置接着走。实测 A 单独放约 0.3 秒后 B 接上，
B 的位置与时间线一致（误差 < 10ms）。

**演出页**（`web/static/live.js`）：波形是 Denon（Engine DJ）的三频段画法（`web/static/wavedraw.js`）：三个频段各是一条独立的波形，高度 = 这一段自己的音量，按 蓝（低频）→ 绿（中频）→ 白（高频）的顺序直接叠画（不混色），低频最高满高、中频 3/4、高频一半；分析时按 Denon 的分界（≈500 Hz / 2 kHz，`analysis.WAVE_BANDS`）取每 20 ms 里最响那一帧的有效值、按满幅标定（三段比例是真实的）。演出页的滚动波形（再乘当前 EQ / 滤波）、交接行和曲库页三处同一画法；EQ 旋钮和曲线也用这三个颜色（LOW 蓝、MID 绿、HIGH 白）。顶部「交接」行画当前（或下一段）过渡的 A、B 整首波形，标出过渡开始 / B 起播 / 交出（或放到曲尾）、
B 的进点 / 接满，播放头和小节计数；EQ 三段用固定颜色（LOW 红、MID 绿、HIGH 蓝，和波形的颜色一致）；
时间线下面大字显示「现在的 EQ 操作」（正在动的：从几点到几点、现在几点、还剩几小节；保持在非 12 点的；下一个 EQ 动作）。
过渡时间线按通道分两组（CH 1 在上、CH 2 在下，和混音台一样），每组 7 行，顺序和旋钮一样（HIGH / MID / LOW / FILTER / ECHO / REVERB / 推子），
没有动作的行也画（整段过渡里它停在哪）；纵坐标 = 旋钮转角（7 点在下、12 点在中间、5 点在上；推子 = 推子位置）；每行左边的小旋钮是引擎读回的实际值，
游标处的点是计划值，两者重合。旋钮指针用 SVG 的 transform 属性旋转（Safari 不认 CSS `transform-box: view-box`）。

**音量和电平表**：每首按响度统一到 -14 LUFS（`studio.track_gain_db`，分析里的 `loudness` / `peak`，往上提时峰值不超过 -1 dBFS），
增益随 library 命令给引擎，走 Mixxx 的 ReplayGain。电平表是 dBFS（引擎量的推子前 / 主输出 RMS 和峰值，状态帧 `m[d][7..8]`、`ml`），
CH1 / MASTER / CH2 三条同高同刻度；真 Mixxx 没有这两项时按 `vu_meter` 反推。
从第 k 段开始时用截短的 set（`Studio.rehearsal_set`：第 k 首从过渡前 8 小节起播）。

## 关键设计决定

- **小节号**：网格来自 Mixxx（sync / quantize 都基于它）。第 1 小节 = 曲中最早的小节起点（网格向前延伸），
  所以编号只取决于 BPM 和小节相位，与 Mixxx 把「第 0 拍」放在哪里无关。小节相位存成「第 1 小节起点的秒数」（`bar1`），换网格后自动重算。
- **SysEx 分帧 JSON**：一条消息 ≤200 字节一片；方向用帧头区分（`44 53` Python→引擎，`44 45` 引擎→Python），
  因为 IAC 总线会把消息回送给所有监听者（包括发送者自己）。状态位置精度到毫秒（旧系统 7-bit 约 2.5 秒）。
- **AutoDJ 只当装载器**：引擎先清空目标 deck、静音，再开 AutoDJ，目标 deck 一装上立即关 AutoDJ、停播、推子归中。
  队列在「准备」时写进 mixxxdb（Mixxx 必须已退出），启动后再核对。
- **身份核对**：时长 ±1s + 网格 BPM ±0.1。对不上就停，宁停不错放。
- **失联**：状态帧 >1.5s 没来 = 失联 → 告警、停发命令；恢复后继续；超过 60s 放弃。Mixxx 重载映射（收到 boot hello）= 状态丢失，停止。
- **所有等待都有上限**；时间线 8s 不动 = 停滞，报错。
- **来不及（late）**：程序到达时时间线已过 0 点 >1 拍，引擎拒绝；conductor 改发应急切换（下一个小节线，1 小节 HPF + 硬切）。
- **mixxxdb 只在 Mixxx 退出时写**，写前自动备份到 `~/DJStudio/backups/`（保留 10 份）。

## 从旧系统继承的坑（仍然适用）

- `pgrep -x mixxx` 在用户的 Mac 上匹配不到 → 三种方式判断进程。
- 有 deck 在播时 `osascript quit` 会被确认框挂住 → 退出前确认 deck 都停了。
- 替换 `controllers/DJStudio.js` 会热重载映射并清空引擎状态 → 只在「准备」（Mixxx 退出时）部署。
- iCloud「仅云端」文件会让读取阻塞 → 代码和托管曲库都放在 iCloud 之外；导入时会标出云端文件。
- Mixxx 网格可能误判（2/3、1.5 倍），或整条放在反拍上（真曲实测 5 首里 3 首）→ 分析时和自估网格比对，曲库页标「网格存疑」，set 校验报错；「校正网格」把自估网格写进 mixxxdb 并 `bpm_lock`。自估网格的线放在 kick 起音点上（`analysis.kick_phase`）。
- 自估速度（`analysis.estimate_grid`）：自相关粗估 → 在 ±4% 里用整首 kick 最多的 8 个 30 秒窗口找（0.05 BPM 一步，落在边上再往外扩一次）→ 整首 ±0.15 细找 → 逐拍线性拟合。以前细找只在粗估 ±1% 里，粗估偏多了就卡在范围边上（How You Move 138 估成 137.00）。改算法时加 `GRID_VERSION`，旧分析会自动重做。
- 网格按谱的第 1 小节（`convert.align` → `Alignment.grid_shift_s`；一键流程第 5a 步）：谱上写了第 1 小节（秒）、离网格拍 0.2 拍以上
  （网格跟了前奏的反拍 bass）→ 网格整体挪到谱的第 1 小节上（BPM 不变），记成这首「按谱」的网格（`grid_from = "score"`），
  连 Mixxx 时再写进 Mixxx 并锁定（先备份），重新切小节后再转一次。`grid_fix_plan` 不动「按谱」的网格。
  自估网格本身：`analysis.kick_onset` 在网格那一拍和半拍外比「音高往下扫」（kick 有、bass 没有），半拍外明显更像 kick 才换。
- 跳段与 loop（打碟谱规范 v4）：独奏时的 `tracks[].moves` → 编译成每首的 plan（`Compiled.plans`，拍），conductor 每装好一首发
  `{"t":"plan"}`，DJStudio.js（0.4.5）的 `runPlans` 到那一拍 `beatjump` / `beatloop_activate`，数跳回 loop 头的次数，转满就 `reloop_toggle`；
  0.4.6 起 loop 没转完时这一 deck 后面的动作和下一段过渡都等着（同一小节只能写一个动作，编译时就报错）。
  过渡里的 loop 是事件；程序开始后每一边的时间线按整拍补上 loop 跳回去的距离（`sideTl`），旋钮、B 起播、相位检查都照常按时间走。
  编译用 `loop_spans` / `own_offset` 把时间线换成两首自己的小节（B 过渡后的位置、A 的结尾、hot cue、点波形跳过去）；
  独奏多放 / 少放的小节进时间表。点波形 / 停下后继续落在打了 loop 的过渡里 = 从这段过渡开头重来。
- 录成 MP3（`Studio.record`，网页 `/api/sets/{id}/record`）：起一个不出声的声音引擎（`EngineLink(clock=True)`，20 倍速），
  和演出同一套 DJStudio.js、conductor、`_sim_rows`（音量统一），引擎 `record` 命令带 `trim`（开头结尾的数字静音不录）、路径 `.mp3`
  → Mixxx 的 `EncoderMp3`（320 kbps CBR）。**引擎时钟**：`DJSTUDIO_CLOCK=engine` 时引擎每处理 20ms 音频给 `[DJStudio],tick`、
  `[DJStudio],clock_ms`，脚本（0.4.4）的 tick、`now()`、`after()`（过渡后 3 秒归位）都按它走；墙钟 20ms 的定时器在倍速时等于音乐里几百毫秒。
  实测 20 / 40 / 60 倍速录出来和原速逐点相同（差别只在切点落在哪个 20ms tick 上，原速演出本身就有这么大的抖动）。
  读盘跟不上（Mixxx 放一块静音）由引擎数 Mixxx 的那条调试日志（`record_stop` 回 `cache_misses`），有就按 8、3 倍速重录。
  录完在 MP3 前面加 UTF-16 的 ID3v2.3（Mixxx 的编码器写标签只支持 Latin-1）。录音状态单独记（`Studio.recording`，SSE「recording」），不占任务槽。
- 录成 MP3，v5 的项目：同一个 `Studio.record`、同一个接口和状态，录一遍的那一步在 `Service5.record_once`——引擎起成调度器模式、不出声
  （`open_engine(audio=False)`），和演出同一份计划、同一个 `Runner5`，从第 0 拍放到引擎报 `done`；录音还是引擎的 `record`（`trim`、`.mp3`）。
  调度按音频帧走，用不着引擎时钟那一套：倍速和原速录出来逐采样相同（[V5_G0.md](V5_G0.md)「录成 MP3」）。倍速只是上限（引擎连着出块时每块让读盘线程 150 µs），
  实际多快看电脑，状态里另有 `rate`。效果的尾音在全场长度里（`Compiled5.length`），不另外等。这一遍不能用的两种情况：读盘没跟上
  （`record_stop` 的 `cache_misses` 在调度器模式下是 −1，取 `v5.perf` 的）、动作没赶上（回执 `late` / `skipped` / `failed`：准备时间按音乐算，
  放得快墙钟上就短）——一出就停下，按下一档倍速重录；录之前先看用到的原文件在不在。
- 网格按谱定（`Studio._grid_from_score`，内置引擎）：谱上的原 BPM 和网格差 0.05 以上 → 带着谱上的 BPM 重新分析（`library.enqueue(bpm_hint=)`），`analysis.bpm_check` 按它在 ±0.1 里找网格，30 秒一段看低频起音离网格线多远（≤35ms 算对上；有没有 kick 按两个 BPM 里强的看）。有 kick 的段 ≥80% 对上、不比自估的差 → 存成这首的网格（`grid_from = "score"`，以后重新分析也按它）；对不上 → 还按音频的，结果在 `analysis.score_check`，转换时 BPM 不一致降成提示（两首对调了也提示）。曲库页手动定的网格不动。
- **不要用 kick 相似度自动决定接法**（研究里 25 次实测相关性只有 +0.19）。

## 测试

- `tests/test_compiler.py`：set 格式、手法展开、单位换算、时序校验。
- `tests/test_sim_e2e.py`：真正的 `DJStudio.js` 在 Node 假 Mixxx 里（`sim/fake_mixxx.mjs`，虚拟时钟 40 倍速），
  conductor 指挥整套：拍位对齐 < 0.05 拍、BPM 渐变、失联检测、装错曲检测、淡出停止。
- `tests/test_studio.py`：导入合成音频 → 分析（BPM / 首拍 / 小节相位 / 段落）→ 假 mixxxdb → 准备 → 播完。
- `tests/test_web.py`：API 冒烟、路径限制。

- `tests/test_mixxx_engine.py`：同样的 conductor 驱动**声音引擎**（`tools/mixxx-engine`，Mixxx 2.5.6 的真 MidiController、脚本引擎、deck、
  EQ / 滤波、同步），录下主输出在**音频**上检查过渡中两个 kick 没有双击；解码与 ffmpeg 一致；出声时引擎跟着（假）声卡的时钟走、不断音。
  需要先构建引擎（`DJSTUDIO_ENGINE_BIN`），否则跳过。

- `tests/test_v5_engine.py`：v5 的调度器——四台 Deck 对齐、互不影响、loop 100 圈、变速、60 分钟不漂、晚装载 / 装载失败、
  效果实例独立、手动接管、暂停、从中间开始、能力拒绝。模拟器 `sim5`（同一份调度器代码 + 假 Deck）上全跑，带「真引擎」的几项在声音引擎里再跑一遍。
- `tests/test_v5_live.py`：现场效果——路由（插入没有重复的干声、组插入、总输出）、分频的旁路残差、Release、Roll / 采样的时间、每种效果从中间重建。
- `tests/test_v5_score.py` / `test_v5_legacy.py` / `test_v5_service.py`：v5 的谱（含「规范文档里的表和代码对得上」）、旧谱转换的等价检查、
  应用里的整条路（文件夹导入 → 分析 → 演出 → 演出包 → 换地方再导入）；整场录成 MP3（示例谱在声音引擎里录一遍、取消、尾音，要 `DJSTUDIO_ENGINE_BIN`；
  状态和放慢重录那一半不用引擎也测）。
- `tools/mixxx-engine/djs5/test_dsp.cpp`：DSP 模块自己的检查（独立编译运行）。`packaging/macos/smoke_v5.py`：真引擎里的冒烟 + 基准（CI 在 Mac 上跑）。

## 独立的 Mac 应用

`.github/workflows/mac-app.yml` 在 GitHub 的 macOS 构建机上：用 Mixxx 的预编译依赖编 `djstudio-engine`（Apple 芯片版交叉编译，
和 Mixxx 官方一样），检查它只依赖系统库；PyInstaller（`packaging/macos/djstudio.spec`）把 Python、网页服务和引擎打成 DJ Studio.app，
在 .app 里跑 `selftest`，ad-hoc 签名后放到 Release `mac-app-latest`。应用没有窗口（`LSUIElement`），打开后在浏览器里用，
从网页右上角「退出」；同一版本已经开着时再打开只会打开网页。

Node 模拟器按 Mixxx 源码的行为写成（docs/MIXXX_NOTES.md）；声音引擎跑的是 Mixxx 本身的代码，但没有 PlayerManager 和真 AutoDJProcessor
（AutoDJ 的装载逻辑是移植的）。
