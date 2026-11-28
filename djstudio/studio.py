"""Studio：把曲库、Mixxx、引擎、conductor 串起来的服务层。网页和命令行都只调用这里。"""
from __future__ import annotations

import json
import math
import os
import re
import shutil
import threading
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from .compiler import Compiled, Issue, TrackInfo, compile_set, deck_for
from .config import Config, get_config
from .engine.client import EngineClient, EngineError
from .engine.conductor import Conductor, Progress
from .engine.link import Link, LinkError, RtMidiLink, SimLink
from .grid import Grid
from .library.analysis import downbeat_from_bar1
from .library.analysis import GRID_VERSION, WAVEFORM_VERSION
from .library.audio import AUDIO_EXTS, AudioError, decoder_name, have_decoder, probe
from .library.importer import Library
from .library.store import Store, Track
from .mixxx import process
from .mixxx.db import MixxxDB, MixxxDBError, MixxxTrack, copy_if_changed
from .setfile import SetFile, SetTrack, load_set, save_set

MAPPING_DIR = Path(__file__).parent / "engine" / "mapping"
MAPPING_FILES = ("DJStudio.js", "DJStudio.midi.xml")


def mapping_version() -> str:
    src = (MAPPING_DIR / "DJStudio.js").read_text(encoding="utf-8")
    for line in src.splitlines():
        if line.startswith("DJStudio.VERSION"):
            return line.split('"')[1]
    return "?"


def _age(c: EngineClient) -> float | None:
    """多久没收到引擎状态（秒）；还没收到过 = None（JSON 里不能有 Infinity，浏览器会解析失败）。"""
    a = c.status_age()
    return round(a, 2) if math.isfinite(a) else None


def _heard_at(c: EngineClient, audio: dict[str, Any] | None) -> float | None:
    """最近一帧状态里的位置什么时候从扬声器出来（Unix 毫秒）= 收到的时刻 + 声音输出延迟 + EQ 群延迟
    （Mixxx 默认 EQ 居中时干声也走一条延迟线，约 1.3 ms，引擎报 eq_delay_ms）。
    网页按这个时刻推算播放头，而不是按网页收到的时刻（中间隔着轮询，50–150ms 不等）——画面和声音才对得上。"""
    if not c.last_status_wall:
        return None
    lat = float(audio.get("latency_ms") or 0) + float(audio.get("eq_delay_ms") or 0) if audio and audio.get("on") else 0.0
    return round(c.last_status_wall * 1000 + lat, 1)


def _has_loops(tr: Any) -> bool:
    """过渡里打了 loop（A / B）：时间线和这两首自己的小节号不再一一对应。"""
    return any(".loop" in str(e[1]) for e in tr.events)


def _safe_name(name: str) -> str:
    """文件名：去掉文件系统不认的字符（/ : 等），保留中文。"""
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]+', " ", name).strip() or "set"


def _mmss(seconds: float) -> str:
    m, sec = divmod(int(round(seconds)), 60)
    return f"{m // 60}:{m % 60:02d}:{sec:02d}" if m >= 60 else f"{m}:{sec:02d}"


def _id3v2(frames: dict[str, str]) -> bytes:
    """ID3v2.3 标签（文字帧用 UTF-16，中文 set 名不乱码；Mixxx 的编码器写标签只支持 Latin-1）。"""
    body = b""
    for fid, text in frames.items():
        data = b"\x01" + text.encode("utf-16")  # 编码 1 = UTF-16（带 BOM）
        body += fid.encode("ascii") + len(data).to_bytes(4, "big") + b"\x00\x00" + data
    n = len(body)
    return b"ID3\x03\x00\x00" + bytes([(n >> 21) & 0x7F, (n >> 14) & 0x7F, (n >> 7) & 0x7F, n & 0x7F]) + body


LOUDNESS_TARGET = -14.0  # LUFS：每首统一到这个响度（技巧曲常见 -6 ~ -9 LUFS，压低 5–8 dB，两首叠加不削波）
PEAK_CEILING_DB = -1.0  # 加了增益以后采样峰值不超过 -1 dBFS（只限制往上提）


def track_gain_db(analysis: dict[str, Any]) -> float | None:
    """按响度统一音量的增益（dB）。没有响度数据 = None（按原样放）。"""
    lufs = analysis.get("loudness")
    if lufs is None or lufs <= -69:
        return None
    g = LOUDNESS_TARGET - float(lufs)
    peak = float(analysis.get("peak") or 0.0)
    if peak > 0:
        g = min(g, PEAK_CEILING_DB - 20 * math.log10(peak))
    return round(max(-24.0, min(12.0, g)), 2)


def _duration(path: Path) -> float:
    try:
        return probe(path).duration
    except AudioError:
        return -1.0


def _default_engine_link(rows: list[dict[str, Any]], speed: float, audio: bool = False) -> Link:
    """内置引擎：有 DJ Studio 声音引擎（Mixxx 2.5.6 的引擎核心）就用它，audio=True 时出声；
    没有就退回 Node 模拟器（同一份 DJStudio.js，没有声音）。"""
    from .engine.bundled import engine_binary
    from .engine.link import EngineLink

    binary = engine_binary()
    if binary:
        return EngineLink(binary, rows, speed=speed, audio=audio)
    return SimLink(rows, speed=speed)


def _engine_missing() -> str | None:
    """内置引擎跑不起来的原因（既没有声音引擎，也没有 Node.js）。"""
    from .engine.bundled import engine_binary

    if engine_binary() or shutil.which("node"):
        return None
    return "找不到 DJ Studio 声音引擎（应用没装完整？重新下载 DJ Studio）"


class StudioError(RuntimeError):
    pass


@dataclass
class Job:
    """后台任务（准备 / 让 Mixxx 分析 / 探测）：一次只跑一个，网页实时看日志。"""

    name: str
    state: str = "running"  # running | ok | error
    log: list[str] = field(default_factory=list)
    result: Any = None
    started: float = field(default_factory=time.time)
    finished: float | None = None
    plan: str = ""  # 一键分析：是哪一份打碟谱的（首页只把当前谱的分析结果当「可以演出了」）

    stages: list[str] = field(default_factory=list)  # 分步任务（一键分析）的步骤名
    weights: list[float] = field(default_factory=list)
    stage: int = -1
    frac: float = 0.0  # 当前步骤内的进度 0..1
    detail: str = ""

    def say(self, msg: str) -> None:
        self.log.append(f"{time.strftime('%H:%M:%S')} {msg}")
        self.detail = msg.strip()

    def step(self, i: int, detail: str = "") -> None:
        self.stage, self.frac = i, 0.0
        self.say(f"【{i + 1}/{len(self.stages)} {self.stages[i]}】{detail}")

    def sub(self, frac: float, detail: str | None = None) -> None:
        self.frac = max(0.0, min(1.0, frac))
        if detail:
            self.detail = detail

    @property
    def progress(self) -> float:
        if not self.stages:
            return 1.0 if self.state != "running" else 0.0
        if self.state == "ok":
            return 1.0
        w = self.weights or [1.0] * len(self.stages)
        done = sum(w[: max(0, self.stage)]) + (w[self.stage] * self.frac if self.stage >= 0 else 0.0)
        return done / sum(w)

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "state": self.state, "log": self.log[-300:], "result": self.result,
                "started": self.started, "finished": self.finished, "stages": self.stages, "stage": self.stage,
                "progress": round(self.progress, 4), "detail": self.detail, "plan": self.plan}


class Studio:
    def __init__(self, cfg: Config | None = None, link_factory: Callable[[], Link] | None = None) -> None:
        self.cfg = cfg or get_config()
        self.cfg.ensure_dirs()
        self.store = Store(self.cfg.db_path, self.cfg.cache_dir)
        self.mixxx = MixxxDB(self.cfg.mixxx_db)
        self.library = Library(self.store, self.cfg.library, self._mixxx_grid_for, self.cfg.browse_roots)
        self.link_factory = link_factory or (lambda: RtMidiLink(self.cfg.midi_port))
        self._client: EngineClient | None = None
        self._client_lock = threading.Lock()
        self.conductor: Conductor | None = None
        self._rehearsal: dict[str, Any] | None = None
        self.last_play: dict[str, Any] | None = None  # {"set", "from", "speed", "track", "bar"}：这一场从哪开始
        self.resume_point: dict[str, Any] | None = None  # 手动停下的位置（第几首第几小节）：「继续」从这里接着放
        self._start_lock = threading.Lock()  # 同一时间只启动一次（启动引擎要几秒，网页上连点会开出两个引擎、两套声音）
        self._plan_cache: dict[tuple[str, float], Any] = {}  # (路径, 修改时间) → 读出来的谱
        # 预演用的引擎：默认 Node 模拟器；开发时可以换成真 Mixxx 测试台（HarnessLink，同一套行协议）
        self.rehearsal_link_factory: Callable[..., Link] = _default_engine_link
        self.job: Job | None = None
        self._job_lock = threading.Lock()
        # 整套 set 录成 MP3（不出声、倍速，用真引擎）：和任务分开记，首页「可以演出了」那一屏不受影响
        self.recording: dict[str, Any] | None = None
        self._record_lock = threading.Lock()
        # 按打碟谱在电脑里找曲子（网页显示进度）；一键分析自动开始过的「打碟谱 + 曲目」组合
        self.finder: dict[str, Any] = {"state": "idle"}
        self._find_lock = threading.Lock()
        self._auto_lock = threading.Lock()
        self._auto_key: tuple[Any, ...] | None = None
        self.listeners: list[Callable[[str, Any], None]] = []  # (kind, payload) → 网页 SSE
        self.library.on_change = lambda tid: self.emit("track", tid)
        # 曲谱 v5（四 Deck 编排）：读谱、项目、原生调度器上的演出、演出包都在 v5/service.py；这里遇到 v5 的谱 / 项目就转过去
        from .v5.service import Service5

        self.v5 = Service5(self)

    @property
    def builtin(self) -> bool:
        """内置引擎：不连本机的 Mixxx（不读它的曲库、不启动它、不发 MIDI），过渡在内置的模拟 Mixxx 里跑。"""
        return self.cfg.engine != "mixxx"

    def _need_mixxx(self, what: str) -> None:
        if self.builtin:
            raise StudioError(f"现在用的是内置引擎，不连 Mixxx，不能{what}（要用 Mixxx：DJSTUDIO_ENGINE=mixxx djstudio）")

    # ------------------------------------------------------------ 事件广播

    def emit(self, kind: str, payload: Any) -> None:
        for fn in list(self.listeners):
            try:
                fn(kind, payload)
            except Exception:  # noqa: BLE001
                pass

    # ------------------------------------------------------------ 引擎连接

    def client(self, connect: bool = True) -> EngineClient | None:
        if connect:
            self._need_mixxx("连接 Mixxx 的引擎")
        with self._client_lock:
            if self._client is None and connect:
                link = self.link_factory()
                self._client = EngineClient(link)
                self._client.add_listener(lambda m: self.emit("engine", m) if m.get("t") != "st" else None)
            return self._client

    def shutdown(self) -> None:
        """退出前：停掉演出 / 预演，关掉引擎进程。"""
        if self.conductor and self.conductor.running:
            self.conductor.request_stop()
            self.conductor.join(3)
        self._close_rehearsal()
        self.v5.close_run()
        self.disconnect()

    def _close_rehearsal(self) -> None:
        """关掉上一场演出 / 预演的引擎（进程结束 = 声音停）。"""
        r, self._rehearsal = self._rehearsal, None
        if r:
            r["closing"].set()
            r["client"].link.close()

    def disconnect(self) -> None:
        with self._client_lock:
            if self._client:
                self._client.link.close()
                self._client = None

    AUDIO_REFRESH_S = 2.0  # 演出中每隔这么久重新问一次声音输出（换了耳机：设备名和延迟都变，播放头按新的延迟对时）

    def _audio_info(self, r: dict[str, Any]) -> dict[str, Any] | None:
        audio = r.get("audio")
        if not audio or r.get("closing", threading.Event()).is_set():
            return audio
        now = time.monotonic()
        if now - r.get("audio_at", 0.0) >= self.AUDIO_REFRESH_S:
            r["audio_at"] = now
            link = r["client"].link
            try:
                fresh = link.audio(timeout=1.0) if hasattr(link, "audio") else None
            except Exception:  # noqa: BLE001  引擎正在关：用上一次的
                fresh = None
            if fresh:
                r["audio"] = audio = fresh
        return audio

    def engine_stamp(self) -> tuple[Any, ...] | None:
        """v5 的演出：引擎状态变没变的记号（便宜）。别的时候 = None（调用的人照旧整份取）。"""
        return self.v5.engine_stamp()

    def engine_state(self, receipts: bool = True) -> dict[str, Any]:
        st5 = self.v5.engine_state(receipts)
        if st5:  # v5 的演出：引擎里的原生调度器报的状态（按名字的 Deck 列表、回执）
            return st5
        r = self._rehearsal
        if r:  # 预演中：网页看的是模拟器里的引擎
            c = r["client"]
            audio = self._audio_info(r)
            return {"connected": True, "online": c.online(), "version": c.version, "age": _age(c),
                    "status": c.status, "at": _heard_at(c, audio), "link": c.link.name, "rehearsal": True,
                    "speed": r["speed"], "set": r["set"], "from": r["from"], "track": r["track"], "bar": r["bar"],
                    "gain_db": r.get("gain_db"), "builtin": r.get("builtin", False), "audio": audio}
        if self.builtin:
            return {"connected": False, "online": False, "builtin": True}
        c = self._client
        if not c:
            return {"connected": False, "online": False}
        return {"connected": True, "online": c.online(), "version": c.version, "age": _age(c),
                "status": c.status, "at": _heard_at(c, None), "link": c.link.name}

    # ------------------------------------------------------------ 曲目解析

    def _mixxx_tracks(self, tracks: list[Track]) -> dict[str, MixxxTrack]:
        if self.builtin or not self.mixxx.exists():
            return {}
        try:
            by_loc = self.mixxx.tracks_by_location([t.path for t in tracks])
        except MixxxDBError:
            return {}
        return {t.id: by_loc[t.path] for t in tracks if t.path in by_loc}

    def _mixxx_grid_for(self, t: Track) -> tuple[float, float] | None:
        m = self._mixxx_tracks([t]).get(t.id)
        return (m.grid.bpm, m.grid.first_beat) if m and m.grid and m.analyzed else None

    def find_track(self, st: SetTrack) -> Track | None:
        t = self.store.get(st.id) if st.id else None
        if t is None and st.file:
            p = Path(st.file)
            t = self.store.by_path(str(p if p.is_absolute() else self.cfg.library / p))
        return t

    def track_infos(self, s: SetFile) -> tuple[list[Track | None], dict[str, MixxxTrack]]:
        tracks = [self.find_track(st) for st in s.tracks]
        mx = self._mixxx_tracks([t for t in tracks if t])
        return tracks, mx

    def compile(self, s: SetFile, resume: bool = False) -> Compiled:
        tracks, mx = self.track_infos(s)
        lookup = {id(st): t for st, t in zip(s.tracks, tracks)}

        def resolve(st: SetTrack) -> TrackInfo | None:
            t = lookup.get(id(st))
            if t is None:
                return None
            m = mx.get(t.id)
            own = t.chosen_grid()
            if self.builtin and own:  # 内置引擎：手动定的网格，或者自己分析的
                g = Grid(own[0], own[1], 0, t.duration)
            elif m is None or m.grid is None or not m.analyzed:
                # 不在 Mixxx 库 / 没分析：返回空网格让编译器报「没分析」
                return TrackInfo(t.id, t.display, Grid(0.0 if m is None else m.bpm or 0.0, 0.0, 0, 0.0))
            else:
                g = Grid(m.grid.bpm, m.grid.first_beat, 0, m.duration or t.duration)
            db = downbeat_from_bar1(g, t.bar1) if t.bar1 is not None else 0
            return TrackInfo(t.id, t.display, Grid(g.bpm, g.first_beat, db, g.duration))

        c = compile_set(s, resolve, resume=resume)
        # Mixxx 网格与 kick 对不上：同步会对齐网格而不是 kick，过渡里两个 kick 会错开
        for k, (st, t) in enumerate(zip(s.tracks, tracks)):
            gc = (t.analysis or {}).get("grid_check") if t else None
            if t and t.id in mx and mx[t.id].analyzed and gc and not gc.get("ok"):
                c.issues.append(Issue("error", f"#{k + 1} {st.title or t.display}",
                                      f"网格存疑：{gc.get('note')}。在曲库页点「校正网格」"))
        # 把「不在 Mixxx 库」说清楚
        for k, (st, t) in enumerate(zip(s.tracks, tracks)):
            if t is not None and t.id not in mx:
                for iss in c.issues:
                    if iss.where.startswith(f"#{k + 1} ") and "没分析" in iss.msg:
                        iss.msg = "还不在 Mixxx 曲库里（需要让 Mixxx 扫描托管曲库）"
        return c

    # ------------------------------------------------------------ set 文件

    def set_path(self, set_id: str) -> Path:
        return self.cfg.sets_dir / f"{set_id}.json"

    def list_sets(self) -> list[dict[str, Any]]:
        out = []
        for p in sorted(self.cfg.sets_dir.glob("*.json")):
            try:
                s = load_set(p)
                out.append({"id": s.id, "name": s.name, "n": len(s.tracks), "created": s.created, "source": s.source})
            except Exception as e:  # noqa: BLE001
                out.append({"id": p.stem, "name": p.stem, "error": str(e)[:300]})
        return out

    def load(self, set_id: str) -> SetFile:
        p = self.set_path(set_id)
        if not p.exists():
            raise StudioError(f"没有 set {set_id}")
        return load_set(p)

    def save(self, s: SetFile) -> None:
        save_set(s, self.set_path(s.id))

    def fill_hot_cues(self, s: SetFile, c: Compiled) -> SetFile:
        """按播放规范（docs/SET_SPEC.md 第 7 节）给每首放 hot cue：这首在 set 里的进、出和中间要处理的点。"""
        from .setspec import fill_hot_cues

        return fill_hot_cues(s, c)

    def cue_sheet(self, set_id: str) -> str:
        from .setspec import cue_sheet_md

        s = self.load(set_id)
        return cue_sheet_md(s, self.compile(s))

    # ------------------------------------------------------------ 体检

    def doctor(self) -> list[dict[str, str]]:
        out: list[dict[str, str]] = []

        def add(name: str, level: str, detail: str) -> None:
            out.append({"name": name, "level": level, "detail": detail})

        from .engine.bundled import engine_binary

        binary = engine_binary()
        add("解码", "ok" if have_decoder() else "error",
            ("声音引擎（Mixxx 的解码器）" if binary else "ffmpeg") if have_decoder() else "没有解码器：找不到声音引擎，也没有 ffmpeg")
        add("托管曲库", "ok", str(self.cfg.library))
        if self.builtin:
            if binary:
                add("引擎", "ok", f"内置声音引擎（Mixxx 2.5.6 的引擎核心）：{binary}；DJStudio.js {mapping_version()}，不连本机的 Mixxx")
            else:
                miss = _engine_missing()
                add("引擎", "error" if miss else "warn", miss or "没有声音引擎，用 Node 模拟器代替（看得到旋钮，没有声音）")
            return out
        if not self.mixxx.exists():
            add("Mixxx 曲库", "error", f"找不到 {self.cfg.mixxx_db}（先正常打开一次 Mixxx；或设置 DJSTUDIO_MIXXX_DIR）")
        else:
            probs = self.mixxx.schema_problems()
            add("Mixxx 曲库", "error" if probs else "ok", "；".join(probs) or str(self.cfg.mixxx_db))
            dirs = [Path(d) for d in self.mixxx.directories()]
            lib = self.cfg.library.resolve()
            covered = any(lib == d or d in lib.parents for d in dirs)
            add("Mixxx 曲库目录", "ok" if covered else "error",
                f"已包含 {lib}" if covered else
                f"Mixxx 的曲库目录里没有 {lib}：Mixxx → 偏好设置 → 曲库 → 添加，选这个文件夹")
            cfg = process.read_cfg(self.cfg.mixxx_dir / "mixxx.cfg")
            ok, msg = process.mapping_status(cfg)
            add("控制器映射", "ok" if ok else "warn",
                msg if ok else msg + "：Mixxx → 偏好设置 → 控制器 → IAC 总线 → 映射选「DJ Studio」并启用")
            # ReplayGain 默认开（replaygainsettings.cpp）：把响的母带统一压到参考响度，两首叠加才有余量
            rg = cfg.get("[ReplayGain]", {}).get("ReplayGainEnabled", "1").strip()
            add("ReplayGain", "ok" if rg != "0" else "warn",
                "已开启（两首叠加时主输出有余量）" if rg != "0" else
                "关着：现在的母带都很响，长交接两首满音量叠加时主输出会削波。Mixxx → 偏好设置 → Normalization（标准化）→ 勾选 ReplayGain")
        deployed = all((self.cfg.mixxx_controllers / f).exists() and
                       (self.cfg.mixxx_controllers / f).read_bytes() == (MAPPING_DIR / f).read_bytes()
                       for f in MAPPING_FILES)
        add("引擎脚本", "ok" if deployed else "warn",
            f"DJStudio.js {mapping_version()} 已部署" if deployed else "未部署或不是最新（准备 set 时会自动部署）")
        running = process.mixxx_running()
        add("Mixxx 进程", "ok" if running else "warn", "运行中" if running else "没在运行")
        try:
            from .engine.link import fix_port_name, list_ports

            ports = list_ports()
            names = [fix_port_name(p) for p in ports["out"]]
            has = any(self.cfg.midi_port.lower() in n.lower() for n in names)
            add("IAC 总线", "ok" if has else "error",
                f"找到：{names}" if has else f"没有包含 {self.cfg.midi_port!r} 的 MIDI 口（音频 MIDI 设置 → IAC 驱动程序 → 启用）")
        except ImportError:
            add("IAC 总线", "error", "没有安装 python-rtmidi")
        except Exception as e:  # noqa: BLE001
            add("IAC 总线", "error", str(e))
        if running:
            try:
                c = self.client()
                assert c
                online = c.wait_until(c.online, 3.0)
                if online:
                    c.send({"t": "hello"})
                    same = c.version == mapping_version()
                    add("引擎", "ok" if same else "warn",
                        f"在线，版本 {c.version}" + ("" if same else f"（磁盘上是 {mapping_version()}，需要重新准备）"))
                else:
                    add("引擎", "error", "收不到引擎状态：映射没启用、IAC 口不对，或 SysEx 不通（见 docs/DEVICE_TEST.md）")
            except (LinkError, EngineError) as e:
                add("引擎", "error", str(e))
        return out

    # ------------------------------------------------------------ 后台任务

    def start_job(self, name: str, fn: Callable[[Job], Any], stages: list[str] | None = None,
                  weights: list[float] | None = None) -> Job:
        with self._job_lock:
            if self.job and self.job.state == "running":
                raise StudioError(f"已经有任务在跑：{self.job.name}")
            if self.conductor and self.conductor.running:
                raise StudioError("set 正在播放，不能做这个操作")
            job = self.job = Job(name, stages=list(stages or []), weights=list(weights or []))
        self.emit("job", job.to_dict())  # 一开始就告诉网页：首页马上换成进度条（以前只在结束时说，网页还停在「开始分析」）

        def run() -> None:
            try:
                job.result = fn(job)
                job.state = "ok"
                job.say("✓ 完成")
            except Exception as e:  # noqa: BLE001
                job.state = "error"
                job.say(f"!! {e}")
                if not isinstance(e, (StudioError, MixxxDBError, EngineError, LinkError)):
                    job.say(traceback.format_exc(limit=3))
            finally:
                job.finished = time.time()
                self.emit("job", job.to_dict())

        threading.Thread(target=run, name=f"job-{name}", daemon=True).start()
        return job

    # ------------------------------------------------------------ Mixxx 重启 / 部署

    def _ensure_quit(self, job: Job) -> None:
        if not process.mixxx_running():
            return
        c = self.client()
        if c and c.online():
            for d in (1, 2):
                ds = c.deck(d)
                if ds and ds.playing:
                    raise StudioError(f"Mixxx 的 deck{d} 正在播放，先停掉再准备")
        job.say("退出 Mixxx …")
        self.disconnect()
        if not process.quit_mixxx(30):
            raise StudioError("Mixxx 没有在 30 秒内退出（可能弹了对话框），请手动退出后重试")
        job.say("Mixxx 已退出")

    def _deploy(self, job: Job) -> None:
        changed = [f for f in MAPPING_FILES if copy_if_changed(MAPPING_DIR / f, self.cfg.mixxx_controllers / f)]
        job.say(f"引擎脚本 {mapping_version()} " + (f"已更新：{', '.join(changed)}" if changed else "已是最新"))

    def _launch_and_connect(self, job: Job, settle: float) -> EngineClient:
        job.say("启动 Mixxx …")
        process.launch_mixxx()
        deadline = time.monotonic() + 120
        c: EngineClient | None = None
        while time.monotonic() < deadline:
            try:
                c = self.client()
                break
            except LinkError:
                time.sleep(1.0)
        if c is None:
            raise StudioError("连不上 IAC 总线")
        if not c.wait_until(c.online, max(1.0, deadline - time.monotonic())):
            raise StudioError("Mixxx 启动 2 分钟内引擎没有回传状态：检查控制器映射是否启用（docs/DEVICE_TEST.md）")
        c.send({"t": "hello"})
        job.say(f"引擎在线（DJStudio.js {c.version}），等待 Mixxx 安定 {settle:g}s …")
        boots = c.boots
        t_end = time.monotonic() + settle
        while time.monotonic() < t_end:
            if not c.online():
                raise StudioError("Mixxx 启动后引擎又掉线了")
            time.sleep(0.5)
        if c.boots != boots:
            job.say("（期间映射被重载过一次）")
        c.send({"t": "hello"})
        if c.version != mapping_version():
            raise StudioError(f"引擎版本 {c.version} 和磁盘上的 {mapping_version()} 不一致：映射没重载？")
        return c

    # ------------------------------------------------------------ 准备

    def prepare(self, set_id: str, settle: float | None = None) -> Job:
        settle = float(settle if settle is not None else 15.0)
        if self.builtin:
            return self.start_job(f"准备 {set_id}", lambda job: self._prepare_builtin(job, set_id))
        return self.start_job(f"准备 {set_id}", lambda job: self._prepare(job, set_id, settle))

    def _engine_link(self, rows: list[dict[str, Any]], speed: float, audio: bool = False) -> Link:
        if self.rehearsal_link_factory is _default_engine_link:
            return _default_engine_link(rows, speed, audio=audio)
        return self.rehearsal_link_factory(rows, speed)  # 测试 / 开发换上的（两个参数）

    def _sim_rows(self, s: SetFile, c: Compiled) -> list[dict[str, Any]]:
        """内置引擎（模拟器）里的曲目：时长 / BPM / 网格用编译时同一份结果，小节和过渡时刻与编译出的程序一致；
        gain = 按响度统一音量的增益（引擎走 Mixxx 的 ReplayGain）。"""
        rows = []
        for t, info in zip(s.tracks, c.tracks):
            tr = self.store.get(t.id)
            row = {"id": t.id, "dur": info.grid.duration, "bpm": info.grid.bpm, "first_beat": info.grid.first_beat,
                   "path": tr.path if tr else None}
            g = track_gain_db((tr.analysis or {}) if tr else {})
            if g is not None:
                row["gain"] = round(10 ** (g / 20.0), 5)
                row["gain_db"] = g
            rows.append(row)
        return rows

    def _prepare_builtin(self, job: Job, set_id: str) -> dict[str, Any]:
        """内置引擎：校验 set，试启动一次模拟器确认能跑。不碰本机的 Mixxx。"""
        s = self.load(set_id)
        c = self.compile(s)
        errs = [str(i) for i in c.issues if i.level == "error"]
        if errs:
            raise StudioError("set 校验没通过：\n" + "\n".join(errs))
        miss = _engine_missing() if self.rehearsal_link_factory is _default_engine_link else None
        if miss:
            raise StudioError(miss)
        link = self._engine_link(self._sim_rows(s, c), 1.0, audio=True)
        try:
            client = EngineClient(link)
            if not client.wait_until(client.online, 15):
                raise StudioError("内置引擎没有启动起来")
            audio = link.audio() if hasattr(link, "audio") else None
            if audio and audio.get("on"):
                job.say(f"内置引擎就绪（Mixxx 2.5.6 引擎 + DJStudio.js {client.version or mapping_version()}），"
                        f"声音从「{audio.get('device')}」出")
            elif audio:
                job.say(f"!! 内置引擎就绪，但没有声音：{audio.get('error') or '打不开声音输出'}")
            else:
                job.say(f"内置引擎就绪（模拟器 + DJStudio.js {client.version or mapping_version()}，没有声音）")
        finally:
            link.close()
        state = {"set": set_id, "at": time.time(), "engine": "builtin"}
        (self.cfg.home / "prepared.json").write_text(json.dumps(state))
        return state

    def _prepare(self, job: Job, set_id: str, settle: float) -> dict[str, Any]:
        s = self.load(set_id)
        job.say(f"set「{s.name or s.id}」：{len(s.tracks)} 首")
        tracks, mx = self.track_infos(s)
        missing = [f"#{k + 1} {st.title or st.id}" for k, (st, t) in enumerate(zip(s.tracks, tracks)) if t is None]
        if missing:
            raise StudioError("曲库里找不到：" + "、".join(missing))
        not_in_mixxx = [t for t in tracks if t and t.id not in mx]
        if not_in_mixxx:
            raise StudioError(f"{len(not_in_mixxx)} 首还不在 Mixxx 库里：先在「曲库」页点「同步到 Mixxx」")
        c = self.compile(s)
        errs = [str(i) for i in c.issues if i.level == "error"]
        if errs:
            raise StudioError("set 校验没通过：\n" + "\n".join(errs))
        for i in c.issues:
            job.say(f"提示 {i}")
        ids = [mx[t.id].id for t in tracks if t]
        self._ensure_quit(job)
        self._deploy(job)
        self._configure_controller(job)
        bk = self.mixxx.backup(self.cfg.home / "backups")
        job.say(f"已备份 Mixxx 曲库 → {bk.name}")
        self.mixxx.write_autodj_queue(ids)
        job.say(f"AutoDJ 队列已写入 {len(ids)} 首")
        self._launch_and_connect(job, settle)
        q = self.mixxx.autodj_queue()
        if q != ids:
            raise StudioError(f"Mixxx 启动后 AutoDJ 队列不对（{len(q)} 首，期望 {len(ids)}）：可能是上次脏退出，请重试")
        job.say("AutoDJ 队列核对无误")
        state = {"set": set_id, "at": time.time(), "queue": ids, "engine": mapping_version()}
        (self.cfg.home / "prepared.json").write_text(json.dumps(state))
        return state

    def prepared(self) -> dict[str, Any] | None:
        p = self.cfg.home / "prepared.json"
        return json.loads(p.read_text()) if p.exists() else None

    # ------------------------------------------------------------ 同步到 Mixxx（扫描 + 分析）

    def sync_mixxx(self, track_ids: list[str] | None = None, settle: float = 15.0) -> Job:
        self._need_mixxx("同步到 Mixxx")
        return self.start_job("同步到 Mixxx", lambda job: self._sync(job, track_ids, settle))

    def _sync(self, job: Job, track_ids: list[str] | None, settle: float) -> dict[str, Any]:
        tracks = [t for t in self.store.all() if track_ids is None or t.id in track_ids]
        mx = self._mixxx_tracks(tracks)
        need_scan = [t for t in tracks if t.id not in mx]
        if need_scan:
            job.say(f"{len(need_scan)} 首不在 Mixxx 库：开启「启动时重新扫描」并重启 Mixxx")
            self._ensure_quit(job)
            process.set_cfg_value(self.cfg.mixxx_dir / "mixxx.cfg", "[Library]", "RescanOnStartup", "1")
            self._deploy(job)
            self._configure_controller(job)
            self._launch_and_connect(job, settle)
            deadline = time.monotonic() + 180
            while time.monotonic() < deadline:
                mx = self._mixxx_tracks(tracks)
                if all(t.id in mx for t in need_scan):
                    break
                time.sleep(2)
            still = [t.display for t in need_scan if t.id not in mx]
            if still:
                raise StudioError("扫描 3 分钟后仍不在 Mixxx 库：" + "、".join(still[:10]) +
                                  "（托管曲库目录加进 Mixxx 了吗？见体检）")
            job.say("扫描完成")
        unanalyzed = [t for t in tracks if not mx[t.id].analyzed]
        if unanalyzed:
            self._mixxx_analyze(job, unanalyzed, mx, settle)
        for t in tracks:  # 用 Mixxx 网格重新切小节
            self.library.enqueue(t.id)
        return {"scanned": len(need_scan), "analyzed": len(unanalyzed)}

    def _mixxx_analyze(self, job: Job, tracks: list[Track], mx: dict[str, MixxxTrack], settle: float) -> None:
        """让 Mixxx 分析：每首歌只要被装进 deck，Mixxx 就会排队分析（playermanager.cpp slotAnalyzeTrack），
        分析器自己持有曲目引用，弹出后也会做完并写库。

        用 AutoDJ 逐首装载（两边音量都是 0，听不到）：开 AutoDJ → 第 1 首装进 deck1 并播放、第 2 首装进 deck2；
        之后每按一次 skip_next，deck2 换成队列里的下一首（autodjprocessor.cpp skipNext）。全部装过一遍后关掉，
        再轮询数据库直到每首都有真正的分析网格。
        """
        job.say(f"{len(tracks)} 首还没被 Mixxx 分析：逐首静音装载触发分析")
        self._ensure_quit(job)
        self._deploy(job)
        self._configure_controller(job)
        self.mixxx.write_autodj_queue([mx[t.id].id for t in tracks])
        c = self._launch_and_connect(job, settle)
        for d in (1, 2):
            ds = c.deck(d)
            if ds and ds.playing:
                raise StudioError("Mixxx 里有 deck 在播")
        for d in (1, 2):
            c.send({"t": "eject", "deck": d})
            c.send({"t": "vol", "deck": d, "v": 0.0})
        c.wait_until(lambda: not any((x := c.deck(d)) and x.loaded for d in (1, 2)), 5)

        def loads() -> int:
            return sum((x := c.deck(d)) and x.load_seq or 0 for d in (1, 2))

        def autodj_on() -> bool:
            return bool(c.status and c.status.get("ad"))

        # 一直按 skip_next，直到队列用完、AutoDJ 自己关掉（autodjprocessor.cpp loadNextTrackFromQueue）。
        # 每按一次至多两次就会让队首前进一首（skipNext / removeLoadedTrackFromTopOfQueue），所以上限 2n+4 次。
        n0 = loads()
        c.send({"t": "set", "g": "[AutoDJ]", "k": "enabled", "v": 1})
        if not c.wait_until(lambda: loads() > n0, 30):
            raise StudioError("AutoDJ 没有装载第 1 首（队列空？两个 deck 朝向不是左/右？）")
        presses = 0
        while autodj_on() and presses < 2 * len(tracks) + 4:
            before = loads()
            c.wait_until(lambda: loads() > before or not autodj_on(), 3)  # 开启后自动预载的那一首
            time.sleep(0.5)  # 给分析调度一点时间
            before = loads()
            c.send({"t": "set", "g": "[AutoDJ]", "k": "skip_next", "v": 1})
            presses += 1
            c.wait_until(lambda: loads() > before or not autodj_on(), 30)
            job.say(f"  已装载 {loads() - n0} 次")
            job.sub(0.4 * min(1.0, (loads() - n0) / max(1, len(tracks))), f"Mixxx 装载第 {loads() - n0}/{len(tracks)} 首")
        if autodj_on():
            c.send({"t": "set", "g": "[AutoDJ]", "k": "enabled", "v": 0})
        for d in (1, 2):
            c.send({"t": "play", "deck": d, "on": 0})
        c.wait_until(lambda: not any((x := c.deck(d)) and x.playing for d in (1, 2)), 5)
        for d in (1, 2):
            c.send({"t": "eject", "deck": d})
            c.send({"t": "vol", "deck": d, "v": 1.0})
        job.say("全部装载过一遍，等待 Mixxx 分析完成并写库 …")
        deadline = time.monotonic() + 60 + 30 * len(tracks)
        pending = list(tracks)
        while pending and time.monotonic() < deadline:
            time.sleep(3)
            mx2 = self._mixxx_tracks(pending)
            done = [t for t in pending if t.id in mx2 and mx2[t.id].analyzed]
            for t in done:
                job.say(f"  ✓ {t.display}：{mx2[t.id].bpm:.2f} BPM，调 {mx2[t.id].key or '?'}")
            pending = [t for t in pending if t not in done]
            job.sub(0.4 + 0.4 * (len(tracks) - len(pending)) / len(tracks),
                    f"Mixxx 分析完 {len(tracks) - len(pending)}/{len(tracks)} 首")
        if pending:
            raise StudioError("这些歌 Mixxx 还没分析完（或分析失败）：" + "、".join(t.display for t in pending))
        job.say("Mixxx 分析完成")

    def _configure_controller(self, job: Job) -> None:
        """Mixxx 退出时，把 IAC 总线的控制器映射设成 DJ Studio 并启用（mixxx.cfg：
        [ControllerPreset] <设备名> = 映射文件绝对路径，[Controller] <设备名> = 1；controllermanager.cpp）。
        设备名从已有配置里找：原来用 AgentMCP / DJ Studio 映射的那个设备，或名字里含 IAC 的设备。"""
        cfg_path = self.cfg.mixxx_dir / "mixxx.cfg"
        cfg = process.read_cfg(cfg_path)
        presets = cfg.get("[ControllerPreset]", {})
        want = str((self.cfg.mixxx_controllers / "DJStudio.midi.xml").resolve())
        key = next((k for k, v in presets.items() if v.endswith(("AgentMCP.midi.xml", "DJStudio.midi.xml"))), None)
        if key is None:
            key = next((k for k in list(presets) + list(cfg.get("[Controller]", {}))
                        if self.cfg.midi_port.lower() in k.lower()), None)
        if key is None:
            job.say("!! mixxx.cfg 里找不到 IAC 设备：第一次需要在 Mixxx 偏好设置 → 控制器里手动选一次「DJ Studio」映射")
            return
        ch = process.set_cfg_value(cfg_path, "[ControllerPreset]", key, want)
        ch |= process.set_cfg_value(cfg_path, "[Controller]", key, "1")
        job.say(f"控制器 {key}：映射 = DJ Studio" + ("（已更新 mixxx.cfg）" if ch else "（已是）"))

    # ------------------------------------------------------------ 网格校正

    def grid_fix_plan(self, track_ids: list[str] | None = None) -> list[dict[str, Any]]:
        """哪些歌的 Mixxx 网格需要换成自估网格（自估网格的线放在 kick 起音上，见 analysis.kick_phase）。"""
        tracks = [t for t in self.store.all() if track_ids is None or t.id in track_ids]
        mx = self._mixxx_tracks(tracks)
        plan = []
        for t in tracks:
            m = mx.get(t.id)
            a = t.analysis or {}
            gc = a.get("grid_check")
            if not m or not m.analyzed or not gc or gc.get("ok"):
                continue
            if t.grid_from == "score":
                # 网格是按谱的第 1 小节放的（一键流程第 5 步按谱挪过）：自估网格（可能跟着前奏的反拍 bass）不能覆盖它。
                # 只是在网页上确认过小节线的不算：那时 Mixxx 的网格可能本来就在反拍上，照样要校正
                continue
            own = a["own_grid"]
            # BPM 一致（比值 ≈1）就保留 Mixxx 的 BPM 只换相位；Mixxx 判错倍数时整个换成自估
            bpm = m.bpm if abs(gc["ratio"] - 1) < 0.01 else own["bpm"]
            plan.append({"id": t.id, "mixxx_id": m.id, "title": t.display, "note": gc.get("note"),
                         "bpm": bpm, "first_beat": own["first_beat"]})
        return plan

    def fix_grids(self, track_ids: list[str] | None = None) -> Job:
        self._need_mixxx("校正 Mixxx 的网格")
        return self.start_job("校正网格", lambda job: self._fix_grids(job, track_ids))

    def _fix_grids(self, job: Job, track_ids: list[str] | None) -> dict[str, Any]:
        plan = self.grid_fix_plan(track_ids)
        if not plan:
            job.say("没有需要校正的网格")
            return {"fixed": 0}
        self._ensure_quit(job)
        bk = self.mixxx.backup(self.cfg.home / "backups")
        job.say(f"已备份 Mixxx 曲库 → {bk.name}")
        for p in plan:
            self.mixxx.write_grid(p["mixxx_id"], p["bpm"], p["first_beat"])
            job.say(f"  {p['title']}：{p['note']} → {p['bpm']:.3f} BPM，首拍 {p['first_beat']:.4f}s（已锁定）")
            t = self.store.get(p["id"])
            if t and t.bar1_confirmed and t.bar1 is not None:
                # 在旧网格上确认的小节线可能正好落在新网格两拍中间：取整会偏一拍，只能请用户重新确认
                off = (t.bar1 - p["first_beat"]) * p["bpm"] / 60.0
                if abs(off - round(off)) > 0.25:
                    self.store.update(p["id"], bar1_confirmed=False)
                    job.say("    ⚠ 之前确认的小节线不在新网格的拍点上，已取消确认，请在曲库页重新核对小节线")
            self.library.enqueue(p["id"])  # 按新网格重新切小节、重新核对
        self._wait_analysis(job, 0.1, 1.0, "按校正后的网格重新切小节")
        return {"fixed": len(plan)}

    # ------------------------------------------------------------ 一键：放进曲子和打碟谱 → 分析 → 可以演出

    AUTO_STAGES = ["音频分析", "读打碟谱", "Mixxx 分析", "网格核对", "生成 set", "准备 Mixxx"]
    AUTO_WEIGHTS = [0.25, 0.03, 0.40, 0.07, 0.05, 0.20]
    BUILTIN_STAGES = ["音频分析", "读打碟谱", "生成 set", "准备内置引擎"]  # 内置引擎：没有 Mixxx 那几步
    BUILTIN_WEIGHTS = [0.85, 0.03, 0.08, 0.04]

    @property
    def plans_dir(self) -> Path:
        return self.cfg.home / "plans"

    @property
    def inbox_dir(self) -> Path:
        return self.cfg.home / "inbox" / "上传"

    PLAN_SUFFIXES = (".pdf", ".md", ".markdown")  # PDF 模板，或按《打碟谱规范》（docs/SCORE_SPEC.md）写的 Markdown

    def plans(self) -> list[dict[str, Any]]:
        """放进来过的打碟谱（每一份 = 一套 set），新的在前：标题、几首、是不是当前的、生成过的 set。"""
        from .plan.cdw import PdfError, PlanError
        from .plan.convert import _slug

        if not self.plans_dir.exists():
            return []
        cur = self.current_plan()
        out = []
        for path in sorted((p for p in self.plans_dir.iterdir() if p.suffix.lower() in self.PLAN_SUFFIXES
                            and not p.name.startswith(".") and p.is_file()), key=lambda p: -p.stat().st_mtime):
            row: dict[str, Any] = {"file": path.name, "current": path == cur, "mtime": path.stat().st_mtime}
            if self.v5.is_score(path):  # v5 的谱：一份 = 一个项目
                r5 = self.v5.read(path)
                row.update(title=r5.title or path.stem, v5=True)
                if r5.project is None:
                    row["error"] = "；".join(str(i) for i in r5.errors[:3])
                else:
                    row.update(n_tracks=len(r5.project.assets), set=r5.project.id if self.v5.has(r5.project.id) else None)
                out.append(row)
                continue
            try:
                plan = self.load_plan(path)
                row.update(title=plan.title, n_tracks=len(plan.tracks))
            except (PlanError, PdfError) as e:
                row.update(title=path.stem, error=str(e))
            sid = _slug(path.stem)
            row["set"] = sid if self.set_path(sid).exists() else None
            out.append(row)
        return out

    def select_plan(self, name: str) -> dict[str, Any] | None:
        """换成以前放进来的那一份打碟谱（那一套 set）：它变成当前的，曲子齐了就重新生成 set。"""
        path = self.plans_dir / Path(name).name
        if path.suffix.lower() not in self.PLAN_SUFFIXES or not path.is_file():
            raise StudioError(f"没有这份打碟谱：{name}")
        if (self.job and self.job.state == "running") or (self.conductor and self.conductor.running):
            raise StudioError("正在分析或演出，等它完了再换")
        path.touch()  # 最近的 = 当前的
        with self._auto_lock:
            self._auto_key = None
        self.find_plan_tracks()  # 缺的曲子去电脑里找；齐了自动开始分析
        return self.plan_status()

    def current_plan(self) -> Path | None:
        """最近放进来的打碟谱。"""
        if not self.plans_dir.exists():
            return None
        plans = sorted((p for p in self.plans_dir.iterdir()
                        if p.suffix.lower() in self.PLAN_SUFFIXES and not p.name.startswith(".") and p.is_file()),
                       key=lambda p: p.stat().st_mtime)
        return plans[-1] if plans else None

    def load_plan(self, path: Path) -> Any:
        """读打碟谱（按文件修改时间缓存：35 页的 PDF 读一次要一两秒）。"""
        from .plan import cdw, mdplan

        key = (str(path), path.stat().st_mtime)
        if key in self._plan_cache:
            return self._plan_cache[key]
        if self.v5.is_score(path):
            # v5 的谱：按文件名找曲子那一套只看「曲目表」，这里把素材表当曲目表给它
            r5 = self.v5.read(path)
            if r5.project is None:
                raise cdw.PlanError("；".join(str(i) for i in r5.errors[:5]))
            return self.v5.as_plan(r5.project)
        plan = (mdplan.parse if path.suffix.lower() in mdplan.SUFFIXES else cdw.parse)(path)
        self._plan_cache = {k: v for k, v in self._plan_cache.items() if k[0] != key[0]}
        self._plan_cache[key] = plan
        return plan

    def _wait_analysis(self, job: Job, lo: float, hi: float, what: str) -> None:
        """等托管曲库的分析队列做完，把进度报在当前步骤的 [lo, hi] 区间里。"""
        total = None
        while True:
            q = self.library.queue_state()
            left = len(q["queued"]) + (1 if q["busy"] else 0)
            total = max(total or 0, left, 1)
            job.sub(lo + (hi - lo) * (1 - left / total), f"{what}：还有 {left} 首" if left else f"{what}：完成")
            if not left:
                return
            time.sleep(0.5)

    def lib_tracks(self, track_ids: list[str] | None = None) -> list[Any]:
        """曲库 → 打碟谱转换器用的候选曲目（有 Mixxx 网格用 Mixxx 的，否则用自估网格）。"""
        from .plan.convert import LibTrack

        tracks = [t for t in self.store.all() if track_ids is None or t.id in track_ids]
        mx = self._mixxx_tracks(tracks)
        out = []
        for t in tracks:
            a = t.analysis or {}
            m = mx.get(t.id)
            if m and m.grid and m.analyzed:
                g = Grid(m.grid.bpm, m.grid.first_beat, 0, m.duration or t.duration)
            elif t.chosen_grid():  # 手动定的网格，或者自己分析的
                bpm, first, _ = t.chosen_grid()  # type: ignore[misc]
                g = Grid(bpm, first, 0, t.duration)
            else:
                g = None
            if g is not None and t.bar1 is not None:
                g = Grid(g.bpm, g.first_beat, downbeat_from_bar1(g, t.bar1), g.duration)
            out.append(LibTrack(t.id, t.path, t.title, t.artist, t.duration, g, a.get("sections", []),
                                a.get("score_check")))
        return out

    def plan_status(self) -> dict[str, Any] | None:
        """当前打碟谱读出来是什么、每首对上了曲库里的哪个文件（上传完就能看）。"""
        from .plan.cdw import PdfError, PlanError
        from .plan.convert import match_tracks

        path = self.current_plan()
        if not path:
            return None
        if self.v5.is_score(path):
            return self.v5.status(path)
        try:
            plan = self.load_plan(path)
        except (PlanError, PdfError) as e:
            return {"file": path.name, "error": str(e)}
        lib = self.lib_tracks()
        matches, _ = match_tracks(plan, lib)
        by_id = {t.id: t for t in self.store.all()}
        mx = self._mixxx_tracks(list(by_id.values()))
        rows = []
        for pt, lt in zip(plan.tracks, matches):
            t = by_id.get(lt.id) if lt else None
            rows.append({"no": pt.no, "title": pt.title, "bpm": pt.bpm_play, "file": pt.file_name,
                         "track": t.id if t else None, "display": t.display if t else None,
                         "analyzed": bool(t and t.analysis), "mixxx": bool(t and t.id in mx and mx[t.id].analyzed),
                         "grid_ok": bool(t and (t.analysis or {}).get("grid_check", {"ok": True}).get("ok", True))})
        return {"file": path.name, "title": plan.title, "n_tracks": len(plan.tracks),
                "n_transitions": len(plan.transitions), "tracks": rows,
                "techniques": [tr.technique for tr in plan.transitions], "warnings": plan.warnings}

    # ------------------------------------------------------------ 按打碟谱在电脑里找曲子

    FIND_MAX_FILES = 50000
    FIND_MAX_DEPTH = 8

    def _audio_files(self) -> list[Path]:
        """find_dirs 下的音频文件（跳过隐藏目录、托管曲库、Library、.app）。读不了的文件夹（macOS 没给权限）跳过。"""
        skip = {p.resolve() for p in (self.cfg.library, self.cfg.home, self.cfg.mixxx_dir)}
        out: list[Path] = []
        stack = [(d, 0) for d in reversed(self.cfg.find_dirs) if d.is_dir()]
        while stack and len(out) < self.FIND_MAX_FILES:
            d, depth = stack.pop()
            try:
                entries = sorted(os.scandir(d), key=lambda e: e.name)
            except OSError:
                continue
            for e in entries:
                if e.name.startswith("."):
                    continue
                try:
                    if e.is_dir(follow_symlinks=False):
                        sub = Path(e.path)
                        if depth < self.FIND_MAX_DEPTH and e.name not in ("Library", "node_modules") \
                                and sub.suffix != ".app" and sub.resolve() not in skip:
                            stack.append((sub, depth + 1))
                    elif e.is_file() and Path(e.name).suffix.lower() in AUDIO_EXTS:
                        out.append(Path(e.path))
                except OSError:
                    continue
        return out

    def find_plan_tracks(self) -> None:
        """后台：谱上还没进曲库的歌，去 find_dirs 里按文件名找（时长核对），找到就导入。完了试着自动开始一键分析。"""
        with self._find_lock:
            if self.finder.get("state") == "running":
                return
            self.finder = {"state": "running"}
        self.emit("plan", self.finder)
        threading.Thread(target=self._find, daemon=True).start()

    def _find(self) -> None:
        from .plan.convert import duration_ok, file_matches

        res: dict[str, Any] = {"state": "done", "dirs": [str(d) for d in self.cfg.find_dirs], "searched": 0, "found": []}
        try:
            path = self.current_plan()
            st = self.plan_status()
            if path and st and not st.get("error"):
                want = [i for i, r in enumerate(st["tracks"]) if not r["track"]]
                if want:
                    files = self._audio_files()
                    res["searched"] = len(files)
                    plan = self.load_plan(path)
                    picks = {i: f for i, f in file_matches(plan, [str(f) for f in files], want).items()
                             if duration_ok(plan.tracks[i], _duration(Path(f)))}
                    if picks:
                        self.library.import_paths(list(picks.values()), trusted=True)
                    res["found"] = [{"no": plan.tracks[i].no, "file": f} for i, f in sorted(picks.items())]
        except Exception as e:  # noqa: BLE001
            res = {"state": "error", "error": str(e)}
        self.finder = res
        self.emit("plan", res)
        self.maybe_auto()

    def _stale(self, ids: list[str]) -> list[str]:
        """要重新分析的：换了解码器（mp3 开头的编码延迟两边处理可能不同，差几十毫秒；声音引擎的解码修过对齐）；
        内置引擎下以前按 Mixxx 的网格切的段落（内置引擎用自己的网格）。"""
        dec = decoder_name()
        return [i for i in ids if (t := self.store.get(i)) and (
            (t.analysis or {}).get("decoder", "ffmpeg") != dec
            or "loudness" not in (t.analysis or {})  # 0.3.5 起分析里有响度（演出时统一音量用）
            or (t.analysis or {}).get("waveform_version", 1) < WAVEFORM_VERSION  # 0.3.7 起波形是 Denon 三频段
            or (t.analysis or {}).get("grid_version", 1) < GRID_VERSION  # 0.3.20 起节拍搜索不再被第一步的估计困住
            or (self.builtin and (t.analysis or {}).get("grid_source") == "mixxx"))]

    def _grid_from_score(self, job: Job, plan: Any, matches: list[Any]) -> None:
        """网格按谱定：谱上写的原 BPM 和这首的网格不一样 → 按谱上的 BPM 把整首的 kick 对一遍（30 秒一段）。
        对得上就按谱（存成这首的网格，重新切小节）；对不上就还按音频的，生成 set 时提示（不报错）。
        曲库页手动定的网格不动；同一个 BPM 对过的不再对。"""
        todo: dict[str, tuple[Any, float]] = {}
        for pt, lt in zip(plan.tracks, matches):
            if not (lt and pt.bpm_orig):
                continue
            t = self.store.get(lt.id)
            if not t or t.grid_from == "manual":
                continue
            g = t.chosen_grid()
            if g and abs(g[0] - pt.bpm_orig) <= 0.05:
                continue
            sc = (t.analysis or {}).get("score_check") or {}
            if sc.get("bpm") == float(pt.bpm_orig) and sc.get("grid_version") == GRID_VERSION:
                continue
            todo[lt.id] = (pt, float(pt.bpm_orig))
        if not todo:
            return
        job.say(f"{len(todo)} 首谱上写的原 BPM 和自动估的不一样，按谱上的 BPM 把 kick 对一遍 …")
        for tid, (_, bpm) in todo.items():
            self.library.enqueue(tid, bpm_hint=bpm)
        self._wait_analysis(job, 0.5, 1.0, "按谱上的 BPM 对 kick")
        for tid, (pt, bpm) in todo.items():
            t = self.store.get(tid)
            if not t:
                continue
            sc = (t.analysis or {}).get("score_check") or {}
            where = f"#{pt.no:02d} {t.display}"
            if t.grid_from == "score" and abs((t.grid_bpm or 0.0) - bpm) <= 0.11:
                job.say(f"  {where}：网格按谱上的 {bpm:g} BPM（有 kick 的 {sc.get('windows')} 段 30 秒里 {sc.get('on_beat')} 段对得上；"
                        f"自动估的 {sc.get('own_bpm')} 只有 {sc.get('own_on_beat')} 段）")
            elif sc:
                job.say(f"  {where}：谱上的 {bpm:g} BPM 对不上 kick（{sc.get('on_beat')}/{sc.get('windows')} 段），按音频的 {sc.get('own_bpm')}")

    def _plan_set_outdated(self) -> bool:
        """打碟谱生成过的 set 不是按现在这版播放规范（docs/SET_SPEC.md）生成的（比如没有 hot cue）→ 要重新生成。"""
        from .plan.convert import _slug
        from .setspec import SPEC_VERSION

        path = self.current_plan()
        if path and self.v5.is_score(path):
            return False
        if not path or not self.set_path(_slug(path.stem)).exists():
            return False
        try:
            return self.load(_slug(path.stem)).spec != SPEC_VERSION
        except Exception:  # noqa: BLE001  读不了就当过时，重新生成
            return True

    def refresh_stale(self) -> Job | None:
        """谱上的歌是按旧解码器 / 旧方式分析的（升级之后），或者生成的 set 不是按现在的播放规范生成的
        → 重做一键分析（只重新分析过时的歌），拍线、波形、hot cue 才是新的。
        打开应用时不调用（用户说过：还没放谱就开始分析不对）；一键分析本身也会查过时的歌（_auto 里的 _stale）。"""
        try:
            st = self.plan_status()
        except Exception:  # noqa: BLE001  启动时尽力而为
            return None
        if not st or st.get("error") or not all(r["track"] for r in st["tracks"]):
            return None
        if not self._stale([r["track"] for r in st["tracks"]]) and not self._plan_set_outdated():
            return None
        with self._auto_lock:
            self._auto_key = None  # 同一份谱、同一组歌，但分析过时了：要再跑一次
        return self.maybe_auto()

    def maybe_auto(self) -> Job | None:
        """打碟谱和谱上的歌都齐了 → 自动开始一键分析（同一份谱（同一个修改时间）+ 同一组歌只自动开始一次；
        改了谱用同一个文件名再拖进来，修改时间变了，照样自动开始）。"""
        with self._auto_lock:
            if (self.job and self.job.state == "running") or (self.conductor and self.conductor.running):
                return None
            if self.finder.get("state") == "running":
                return None
            st = self.plan_status()
            if not st or st.get("error") or not all(r["track"] for r in st["tracks"]):
                return None
            path = self.current_plan()
            key = (st["file"], path.stat().st_mtime if path else 0, tuple(r["track"] for r in st["tracks"]))
            if key == self._auto_key:
                return None
            try:
                job = self.auto_prepare()
            except StudioError:
                return None
            self._auto_key = key
            return job

    AUTO_SETTLE = 15.0  # Mixxx 启动后等它安定的秒数

    def auto_prepare(self, plan_path: Path | None = None, settle: float | None = None) -> Job:
        settle = self.AUTO_SETTLE if settle is None else settle
        path = plan_path or self.current_plan()
        if not path:
            raise StudioError("还没有打碟谱：把谱（.md 或 PDF）拖进来")
        if self.v5.is_score(path):
            if not self.builtin:
                raise StudioError("v5 的四 Deck 曲谱只能用内置引擎放（连本机 Mixxx 的模式只有两个 Deck，放 v1–v4 的谱）")
            job = self.start_job("分析", lambda job: self.v5.auto(job, path), self.BUILTIN_STAGES, self.BUILTIN_WEIGHTS)
        elif self.builtin:
            job = self.start_job("分析", lambda job: self._auto(job, path, settle), self.BUILTIN_STAGES, self.BUILTIN_WEIGHTS)
        else:
            job = self.start_job("分析", lambda job: self._auto(job, path, settle), self.AUTO_STAGES, self.AUTO_WEIGHTS)
        job.plan = path.name
        return job

    def _auto(self, job: Job, path: Path, settle: float) -> dict[str, Any]:
        from .plan.convert import convert, match_tracks

        def step(name: str, detail: str = "") -> None:
            job.step(job.stages.index(name), detail)

        # 1 音频分析：等托管曲库里排队的分析做完
        step("音频分析")
        self._wait_analysis(job, 0.0, 1.0, "音频分析")
        bad = [t.display for t in self.store.all() if t.analysis_error]
        if bad:
            job.say("!! 这些文件分析失败（不影响别的）：" + "、".join(bad))

        # 2 读打碟谱 + 对上曲库里的文件
        step("读打碟谱", path.name)
        plan = self.load_plan(path)
        job.say(f"「{plan.title}」：{len(plan.tracks)} 首，{len(plan.transitions)} 段过渡")
        matches, notes = match_tracks(plan, self.lib_tracks())
        missing = [f"#{pt.no:02d} {pt.title}" for pt, m in zip(plan.tracks, matches) if m is None]
        if missing:
            raise StudioError("这些歌还没放进来：" + "、".join(missing))
        ids = [m.id for m in matches if m]
        stale = self._stale(ids)
        if stale:
            job.say(f"{len(stale)} 首按现在的解码器 / 网格重新分析 …")
            for i in stale:
                self.library.enqueue(i)
            self._wait_analysis(job, 0.3, 1.0, "重新分析")
        if self.builtin:
            self._grid_from_score(job, plan, matches)

        if not self.builtin:
            # 3 Mixxx 扫描 + 分析（Mixxx 的网格是同步的依据）
            step("Mixxx 分析")
            self._sync(job, ids, settle)
            self._wait_analysis(job, 0.8, 1.0, "按 Mixxx 的网格重新切小节")

            # 4 网格核对：Mixxx 把网格放在反拍上的，换成自估网格并锁定
            step("网格核对")
            fix = self.grid_fix_plan(ids)
            if fix:
                job.say(f"{len(fix)} 首的 Mixxx 网格对不上 kick，自动校正（先备份 Mixxx 曲库）")
                self._fix_grids(job, ids)
            else:
                job.say("网格都对得上")
            job.sub(1.0)

        # 5 打碟谱 → set，并校验。谱上的第 1 小节就是你在 Engine DJ 里打 Hot Cue 1 的位置：
        #   小节相位和这里自动估的不同时，按谱写回曲库（确认过的小节线），重新切段落后再转一次
        step("生成 set")
        conv = convert(plan, self.lib_tracks(ids), source=path.name, keylock_note=not self.builtin)
        # 5a 谱的第 1 小节离网格拍 0.2 拍以上（网格多半跟了前奏的反拍 bass）→ 按谱把网格挪到第 1 小节上，写回去再转一次：
        #    内置引擎写进曲库（这首的网格，来源「按谱」，以后重新分析也按它）；连 Mixxx 时写进 Mixxx 并锁定（先备份）
        shifts = [(pt, lt, al) for pt, lt, al in zip(plan.tracks, conv.matches, conv.alignments)
                  if lt and al and al.grid_shift_s and pt.bar1_s is not None]
        if shifts:
            job.say(f"{len(shifts)} 首的网格离谱的第 1 小节差 0.2 拍以上，按谱把网格挪到第 1 小节上")
            mx: dict[str, Any] = {}
            if not self.builtin:
                self._ensure_quit(job)
                bk = self.mixxx.backup(self.cfg.home / "backups")
                job.say(f"  （先备份了 Mixxx 曲库 → {bk.name}）")
                mx = self._mixxx_tracks([t for _, lt, _ in shifts if (t := self.store.get(lt.id))])
            for pt, lt, al in shifts:
                t = self.store.get(lt.id)
                bpm = lt.grid.bpm
                first = pt.bar1_s % (60.0 / bpm)
                was = " 曲库页手动定的网格也按谱挪了" if t and t.grid_from == "manual" else ""
                if not self.builtin:
                    m = mx.get(lt.id)
                    if not m or not m.grid:
                        raise StudioError(f"#{pt.no:02d} {pt.title}：没有 Mixxx 网格，没法按谱挪")
                    bpm = m.grid.bpm
                    first = pt.bar1_s % (60.0 / bpm)
                    self.mixxx.write_grid(m.id, bpm, first)
                    was += "（Mixxx 里已锁定）"
                # 曲库里也记成「按谱」的网格：以后重新分析按它切小节；连 Mixxx 时「网格核对」不拿自估网格覆盖它
                self.store.update(lt.id, grid_bpm=bpm, grid_first=round(first, 5), grid_from="score",
                                  bar1=al.bar1_s, bar1_confirmed=True)
                self.library.enqueue(lt.id)
                job.say(f"  #{pt.no:02d} {pt.title}：挪 {al.grid_shift_s * 1000:+.0f}ms → 第一拍 {first:.3f}s，{bpm:.3f} BPM{was}")
            self._wait_analysis(job, 0.1, 0.5, "按谱挪过网格，重新切小节")
            conv = convert(plan, self.lib_tracks(ids), source=path.name, keylock_note=not self.builtin)
        moved = []
        for pt, lt, al in zip(plan.tracks, conv.matches, conv.alignments):
            if lt and al and al.rephase:
                t = self.store.get(lt.id)
                if t and t.bar1_confirmed:
                    job.say(f"提示 #{pt.no:02d} {t.display}：曲库里确认过的小节线和谱差 {al.downbeat} 拍相位，按谱改")
                self.store.update(lt.id, bar1=al.bar1_s, bar1_confirmed=True)
                self.library.enqueue(lt.id)
                moved.append(f"#{pt.no:02d}")
        if moved:
            job.say(f"小节线按谱定：{'、'.join(moved)}；重新切段落 …")
            self._wait_analysis(job, 0.1, 0.9, "按谱的小节线重新切段落")
            conv = convert(plan, self.lib_tracks(ids), source=path.name, keylock_note=not self.builtin)
        for n in conv.notes:
            job.say(("!! " if n.level == "error" else "提示 " if n.level == "warn" else "  ") + str(n))
        if not conv.ok or conv.set is None:
            raise StudioError("打碟谱转成 set 没成功：" + "；".join(str(n) for n in conv.notes if n.level == "error"))
        s = conv.set
        c = self.compile(s)
        # 按播放规范（docs/SET_SPEC.md）填 Prime 4+ 的 hot cue / 主 Cue / 保存 loop
        s = self.fill_hot_cues(s, c)
        self.save(s)
        c = self.compile(s)
        errs = [str(i) for i in c.issues if i.level == "error"]
        if errs:
            raise StudioError("生成的 set 校验没通过：\n" + "\n".join(errs))
        job.say(f"set「{s.name}」已生成（{s.id}），约 {c.duration / 60:.1f} 分钟；"
                f"按播放规范 v{s.spec} 填好了 hot cue（Prime 4+ 的打击垫 1–8，表在演出页「Hot Cue 表」）")

        if self.builtin:
            step("准备内置引擎")
            self._prepare_builtin(job, s.id)
        else:
            # 6 准备 Mixxx：部署引擎、写 AutoDJ 队列、启动 Mixxx、等引擎上线
            step("准备 Mixxx")
            self._prepare(job, s.id, settle)
        return {"set": s.id, "plan": path.name, "duration": c.duration,
                "notes": [vars(n) for n in conv.notes if n.level != "info"],
                "issues": [{"level": i.level, "where": i.where, "msg": i.msg} for i in c.issues]}

    # ------------------------------------------------------------ 播放

    def play(self, set_id: str, speed: float = 1.0, from_transition: int = 0, beat: float | None = None) -> Progress:
        if self.v5.has(set_id) and not self.set_path(set_id).exists():
            # v5 的项目：from_transition = 从第几个场景开始（0 = 从头）；beat = 从全场第几拍开始
            if not self._start_lock.acquire(blocking=False):
                raise StudioError("正在启动，稍等")
            try:
                if beat is None:
                    scenes = sorted(self.v5.load(set_id).scenes, key=lambda sc: sc.start)
                    if from_transition and not 1 <= from_transition <= len(scenes):
                        raise StudioError(f"没有第 {from_transition} 个场景")
                    beat = float(scenes[from_transition - 1].start) if from_transition else 0.0
                return self.v5.play(set_id, beat=beat, speed=speed)  # type: ignore[return-value]
            finally:
                self._start_lock.release()
        if self.builtin:  # 内置引擎：倍速、从第 k 段过渡开始都可以
            return self.rehearse(set_id, speed, from_transition, builtin=True)
        if self.conductor and self.conductor.running:
            raise StudioError("正在播放或预演，先停下")
        self._close_rehearsal()
        if self.job and self.job.state == "running":
            raise StudioError(f"任务进行中：{self.job.name}")
        prep = self.prepared()
        if not prep or prep.get("set") != set_id:
            raise StudioError("这套 set 还没准备（先点「准备」）")
        s = self.load(set_id)
        c = self.compile(s)
        if not c.ok:
            raise StudioError("set 校验没通过")
        ids = [m.id for m in self._mixxx_tracks([t for t in self.track_infos(s)[0] if t]).values()]
        q = self.mixxx.autodj_queue()
        if len(q) != len(s.tracks) or sorted(q) != sorted(ids):
            raise StudioError("Mixxx 的 AutoDJ 队列和这套 set 对不上（准备之后 Mixxx 被动过？请重新准备）")
        client = self.client()
        assert client
        if not client.wait_until(client.online, 3):
            raise StudioError("引擎不在线")
        log_path = self.cfg.logs_dir / f"{time.strftime('%Y%m%d-%H%M%S')}-{set_id}.log"

        def on_log(line: str) -> None:
            with open(log_path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
            self.emit("log", line)

        self.conductor = Conductor(client, c, on_progress=lambda p: self.emit("progress", p.to_dict()), on_log=on_log)
        self.conductor.start()
        return self.conductor.progress

    STOP_FADE_BUILTIN = 1.0  # 内置引擎：点「停止」后淡出 1 秒，然后关掉引擎

    def stop(self) -> None:
        """停止：记下停在哪（「继续」用），淡出后停下。内置引擎（演出 / 预演）淡出完就关掉引擎进程——声音一定停。"""
        r = self._rehearsal
        if r and self.conductor and self.conductor.running:
            self.resume_point = self._resume_point()
        if r:
            r["closing"].set()  # 收尾线程不再留 3 秒最后画面，淡出完立刻关引擎
        if self.conductor and self.conductor.running:
            self.conductor.request_stop()
        elif r:
            self._close_rehearsal()

    # ------------------------------------------------------------ 预演（模拟器里跑，不碰 Mixxx）

    REHEARSAL_LEAD_BARS = 8  # 从第 k 段过渡开始预演时，提前几小节起播

    def run_start(self, s: SetFile, from_transition: int = 0, start: tuple[int, float] | None = None) -> tuple[int, float]:
        """这一场从哪开始：(第几首（0 起），第几小节)。from_transition = k（从 1 起）= 第 k 首、过渡前 8 小节；
        start = 停下后「继续」的位置；都没有 = 从头。"""
        if start is not None:
            k, bar = int(start[0]), float(start[1])
            if not 0 <= k < len(s.tracks):
                raise StudioError(f"没有第 {k + 1} 首")
            # 停在打了 loop 的过渡中途：A 自己的小节和时间线对不上了，从这段过渡的开头重来
            if k < len(s.transitions) and _has_loops(s.transitions[k]) and bar > s.transitions[k].start:
                bar = s.transitions[k].start
            return k, max(1.0, bar)
        if from_transition:
            k = from_transition - 1
            if not 0 <= k < len(s.transitions):
                raise StudioError(f"没有第 {from_transition} 段过渡")
            return k, max(1.0, s.transitions[k].start - self.REHEARSAL_LEAD_BARS)
        return 0, s.tracks[0].start

    def rehearsal_set(self, s: SetFile, from_transition: int = 0, start: tuple[int, float] | None = None) -> SetFile:
        """实际要跑的那份：从 run_start 那首起截短，第 1 首从那个小节起播（编号照原来的，网页按 _offset 显示）。"""
        if not from_transition and start is None:
            return s
        k, bar = self.run_start(s, from_transition, start)
        tracks = [t.model_copy() for t in s.tracks[k:]]
        # 第 1 首从 bar 起：起播前（或 loop 中间）的跳段 / loop 不做了
        moves = [m for m in tracks[0].moves if m.bar >= bar - 1e-6]
        tracks[0] = tracks[0].model_copy(update={"start": bar, "moves": moves})
        sid = f"{s.id}-at{k + 1}-{bar:g}" if start is not None else f"{s.id}-from{from_transition}"
        ending = s.ending
        if k == len(s.tracks) - 1 and ending.mode == "fade" and ending.bar is not None and bar > ending.bar:
            # 从最后一首的淡出中途开始：淡出从这里起，到原来淡完的地方结束
            left = ending.bar + ending.bars - bar
            ending = ending.model_copy(update={"bar": bar, "bars": max(1.0, left)}) if left > 0 else \
                ending.model_copy(update={"mode": "playout"})
        return s.model_copy(update={"id": sid, "tracks": tracks, "transitions": s.transitions[k:], "ending": ending})

    def _resume_point(self) -> dict[str, Any] | None:
        """现在停在哪：A 还在放就从 A 当前的拍继续（可以在过渡中途）；A 已经交给 B 了就从 B 继续。"""
        r, cond = self._rehearsal, self.conductor
        if not r or not cond:
            return None
        comp, c = cond.compiled, r["client"]
        i = cond.progress.index or 0
        for k in (i, i + 1):
            if k >= len(comp.tracks):
                break
            ds, info = c.deck(deck_for(k)), comp.tracks[k]
            if ds and ds.playing and info:
                bar = round(info.grid.beat_bar(math.floor(info.grid.time_beat(ds.pos_ms / 1000.0))), 4)
                n = r["track"] + k
                st = comp.set.tracks[k]
                return {"set": r["set"], "track": n, "bar": max(1.0, bar), "speed": r["speed"],
                        "label": f"#{n + 1} {st.title or st.id} 第 {math.floor(max(1.0, bar))} 小节"}
        return None

    SEEK_FADE = 0.15  # 点波形跳过去：先把正在放的声音很快淡掉（不是硬切的爆音），再从点的地方开始

    def seek_target(self, s: SetFile, c: Compiled, track: int, bar: float) -> tuple[int, float]:
        """在第 track 首（0 起）的波形上点了第 bar 小节 → 这一场从哪开始 (第几首, 第几小节)，都按整套 set 算：
        - 点在这首进来的那段过渡里（这首是 B，已经起播了）：换成上一首（A）在那一刻的小节，从过渡中途开始——
          交接已经完成了也一样，回卷到交接里；
        - 点在这首交完以后（A 已经停了）：换成下一首（B）在那一刻的位置；
        - 别的地方：就从这首的这一小节开始（在这首的出曲过渡里 = 从过渡中途开始）。"""
        n = len(s.tracks)
        if not 0 <= track < n:
            raise StudioError(f"没有第 {track + 1} 首")
        b = math.floor((max(1.0, bar) - 1) * 4 + 1e-6) / 4 + 1  # 落在拍上
        from .compiler import own_offset

        def spans(i: int) -> dict[str, list[Any]]:
            return c.loops[i] if i < len(c.loops) else {"A": [], "B": []}

        ex_in = c.expanded[track - 1] if 0 < track <= len(c.expanded) else None
        if ex_in is not None:
            tr = s.transitions[track - 1]
            b_end = tr.b_in + own_offset(spans(track - 1)["B"], ex_in.bars) - ex_in.play_at
            if tr.b_in - 1e-6 <= b < b_end - 1e-6:
                if _has_loops(tr):  # 打了 loop：时间线和这首的小节不是一一对应，从这段过渡的开头重来
                    return track - 1, tr.start
                return track - 1, tr.start + ex_in.play_at + (b - tr.b_in)
        ex_out = c.expanded[track] if track < len(c.expanded) else None
        if ex_out is not None and track + 1 < n:
            tr = s.transitions[track]
            stop = next((float(e[0]) for e in ex_out.events if str(e[1]) == "A.stop"), None)
            t_end = stop if stop is not None else ex_out.bars
            # A 交出去的那一刻，按谱上 A 小节的数法（过渡表里 A 小节按时间数，A 打了 loop 也一样）；没打 loop 时就是 A 自己的小节
            end = tr.start + t_end
            if not ex_out.a_playout and b >= end:
                return track + 1, tr.b_in + own_offset(spans(track)["B"], t_end) - ex_out.play_at + (b - end)
            if _has_loops(tr) and b >= tr.start:  # 点在打了 loop 的过渡里：从这段过渡的开头重来
                return track, tr.start
        return track, b

    def seek(self, track: int, bar: float) -> Progress:
        """演出中在波形上点一下：从那里重新开始（同一套 set、同样的倍速；交接完成了也能回卷）。"""
        r = self._rehearsal
        last = self.last_play
        set_id = (r or {}).get("set") or (last or {}).get("set")
        if not set_id:
            raise StudioError("还没有在演出")
        speed = float((r or last or {}).get("speed") or 1.0)
        builtin = bool(r.get("builtin")) if r else self.builtin
        full = self.load(set_id)
        k, b = self.seek_target(full, self.compile(full), track, bar)
        if not self._start_lock.acquire(blocking=False):
            raise StudioError("正在启动，稍等")
        try:
            cond = self.conductor
            if cond and cond.running:
                cond.stop_fade = self.SEEK_FADE
                cond.request_stop()
                cond.join(10)
            client = r["client"] if r else None
            if r and client is not None and client.online():
                # 引擎还在（演出中 / 刚停下）：不重开引擎，在它上面从点的地方重新开一场——快
                client.wait_until(lambda: not any((x := client.deck(d)) and x.playing for d in (1, 2)), 2.0)
                s = self.rehearsal_set(full, start=(k, b))
                c = self.compile(s, resume=True)
                if not c.ok:
                    raise StudioError("set 校验没通过：" + "；".join(str(i) for i in c.issues if i.level == "error"))
                return self._start_run(r, s, c, 0, k, b, resume=True)
            self._close_rehearsal()  # 引擎已经关了：重开
            return self._rehearse(set_id, speed, 0, builtin, (k, b))
        finally:
            self._start_lock.release()

    def resume(self) -> Progress:
        """停下后「继续」：从停下的那首、那一拍接着放（在过渡中途停的，A、B 和旋钮都回到当时的位置）。"""
        p = self.resume_point
        if not p:
            raise StudioError("没有停下的位置可以继续")
        if p.get("v5"):
            return self.play(p["set"], p["speed"], beat=p["beat"])
        return self.rehearse(p["set"], p["speed"], builtin=self.builtin, start=(p["track"], p["bar"]))

    def rehearse(self, set_id: str, speed: float = 1.0, from_transition: int = 0, builtin: bool = False,
                 start: tuple[int, float] | None = None) -> Progress:
        """在 Node 模拟器里按这套 set 跑一遍（真正的 DJStudio.js，假 Mixxx，没有声音），网页演出页照常显示。
        曲目的时长 / BPM / 网格用和真机一样的解析结果，所以小节、过渡时刻和旋钮动作与真机一致。"""
        if not self._start_lock.acquire(blocking=False):
            raise StudioError("正在启动，稍等")
        try:
            return self._rehearse(set_id, speed, from_transition, builtin, start)
        finally:
            self._start_lock.release()

    def _rehearse(self, set_id: str, speed: float, from_transition: int, builtin: bool,
                  start: tuple[int, float] | None) -> Progress:
        if self.conductor and self.conductor.running:
            raise StudioError("正在播放或预演，先停下")
        if self.recording and self.recording["state"] == "running":
            raise StudioError("正在录 MP3，录完再开始（或者先取消录音）")
        if self.job and self.job.state == "running":
            raise StudioError(f"任务进行中：{self.job.name}")
        miss = _engine_missing() if self.rehearsal_link_factory is _default_engine_link else None
        if miss:
            raise StudioError(miss)
        # 上一场留着最后画面的引擎先关掉：任何时候只有一个引擎在出声
        self._close_rehearsal()
        full = self.load(set_id)
        track0, bar0 = self.run_start(full, from_transition, start)
        s = self.rehearsal_set(full, from_transition, start)
        c = self.compile(s, resume=start is not None)
        if not c.ok:
            raise StudioError("set 校验没通过")
        # 引擎的曲库里放整套 set 的每一首：演出中点波形跳到哪一首（包括往回跳）都不用重开引擎
        c_full = self.compile(full)
        # 演出（内置引擎、原速）出声；预演和倍速不出声
        link = self._engine_link(self._sim_rows(full, c_full), speed, audio=builtin and speed == 1.0)
        client = EngineClient(link)
        if not client.wait_until(client.online, 15):
            link.close()
            raise StudioError("内置引擎没有启动起来")
        audio = link.audio() if hasattr(link, "audio") else None
        # track / bar 一开始就写上：_rehearsal 一挂出去，状态推送（另一个线程）就会来读
        r = {"client": client, "speed": speed, "set": set_id, "from": from_transition, "builtin": builtin,
             "audio": audio, "closing": threading.Event(), "track": track0, "bar": bar0}
        self._rehearsal = r
        return self._start_run(r, s, c, from_transition, track0, bar0, resume=start is not None)

    def _start_run(self, r: dict[str, Any], s: SetFile, c: Compiled, from_transition: int, track0: int, bar0: float,
                   resume: bool) -> Progress:
        """在 r 这个（已经在线的）引擎上从 (track0, bar0) 开始放 s。点波形跳过去时引擎不重开，只重新开一场。"""
        client = r["client"]
        link = client.link
        set_id, speed, builtin = r["set"], r["speed"], r["builtin"]
        link.sim({"cmd": "queue", "ids": [t.id for t in s.tracks]})
        self.last_play = {"set": set_id, "from": from_transition, "speed": speed, "track": track0, "bar": bar0}
        self.resume_point = None  # 开始新的一场：之前停下的位置作废
        r.update(track=track0, bar=bar0, gain_db=[row.get("gain_db") for row in self._sim_rows(s, c)])
        closing = r["closing"]
        log_path = self.cfg.logs_dir / f"{time.strftime('%Y%m%d-%H%M%S')}-{set_id}.log" if builtin else None

        def on_log(line: str) -> None:
            if log_path:
                with open(log_path, "a", encoding="utf-8") as f:
                    f.write(line + "\n")
            self.emit("log", line)

        cond = Conductor(client, c, on_progress=lambda p: self.emit("progress", p.to_dict()), on_log=on_log,
                         stop_fade=self.STOP_FADE_BUILTIN if builtin else 4.0, resume=resume)
        self.conductor = cond

        def reap() -> None:  # 播完后留几秒最后画面再关引擎；手动停止的淡出完立刻关；点波形接着用这个引擎的不关
            cond.join(None)
            closing.wait(3)
            if self.conductor is not cond and self._rehearsal is r:
                return  # 这个引擎被新的一场（点波形跳过去）接着用了
            link.close()  # 先关引擎（声音停）再清状态：状态清了 = 引擎一定已经关了
            if self._rehearsal and self._rehearsal["client"] is client:
                self._rehearsal = None

        cond.start()
        threading.Thread(target=reap, name="rehearsal-reaper", daemon=True).start()
        return cond.progress

    # ------------------------------------------------------------ 整套 set 录成 MP3

    # 先 20 倍速录（90 分钟的 set 约 4.5 分钟）；录完引擎报读盘跟不上（录音里有缺口）就放慢重录。
    # v5 的项目也是这三档，不过那边是上限：四台 Deck 的调度器尽快出块，实际多快看电脑（Service5.record_once）
    RECORD_SPEEDS = (20.0, 8.0, 3.0)

    @property
    def recordings_dir(self) -> Path:
        return self.cfg.library.parent / "DJ Studio 录音"

    def recording_state(self) -> dict[str, Any] | None:
        r = self.recording
        return {k: v for k, v in r.items() if k != "cancel"} if r else None

    def _emit_recording(self) -> None:
        self.emit("recording", self.recording_state())

    def record(self, set_id: str) -> dict[str, Any]:
        """把整套 set 录成 MP3：在 DJ Studio 声音引擎里不出声、倍速放一遍，和演出同一套 DJStudio.js、指挥、旋钮、音量统一，
        引擎时钟（旋钮按音乐时间拧，倍速和原速放出来的一样），Mixxx 的 MP3 编码器（320 kbps）。后台跑，网页看进度。
        v5 的项目（四 Deck）也从这里录：录一遍的那一步在 Service5.record_once（引擎起成调度器模式），
        状态、放慢重录、文件名、标签是同一套。"""
        from .engine.bundled import engine_binary

        with self._record_lock:
            if self.recording and self.recording["state"] == "running":
                raise StudioError("已经在录了")
            if self.conductor and self.conductor.running:
                raise StudioError("正在演出 / 预演，先停下再录")
            binary = engine_binary()
            if not binary:
                raise StudioError("没有声音引擎，录不了（DJ Studio.app 里自带；开发环境先构建 tools/mixxx-engine）")
            rec: dict[str, Any] = {"state": "running", "set": set_id, "title": set_id, "progress": 0.0, "detail": "启动引擎…",
                                   "started": time.time(), "duration": 0.0, "cancel": threading.Event()}
            if self.v5.has(set_id) and not self.set_path(set_id).exists():
                c5 = self.v5.recordable(set_id)
                rec.update(title=c5.project.name or set_id, duration=round(c5.duration, 1))

                def once(speed: float, part: Path, last: bool) -> dict[str, Any]:
                    return self.v5.record_once(rec, c5, speed, part, last)
            else:
                s = self.load(set_id)
                c = self.compile(s)
                if not c.ok:
                    raise StudioError("set 校验没通过")
                rec.update(title=s.name or s.id, duration=round(c.duration, 1))

                def once(speed: float, part: Path, last: bool) -> dict[str, Any]:
                    return self._record_once(rec, s, c, self._sim_rows(s, c), binary, speed, part)
            self.recording = rec
        self._emit_recording()
        threading.Thread(target=self._record, args=(rec, once), name="record", daemon=True).start()
        return self.recording_state()  # type: ignore[return-value]

    def cancel_recording(self) -> None:
        r = self.recording
        if r and r["state"] == "running":
            r["cancel"].set()

    def _record(self, rec: dict[str, Any], once: Callable[[float, Path, bool], dict[str, Any]]) -> None:
        """once(倍速, 临时文件, 是不是最慢的一档) = 录一遍，返回 seconds、cache_misses；v5 的还可能返回 redo（为什么要放慢重录）。"""
        out_dir = self.recordings_dir
        name = _safe_name(f"{rec['title']} {time.strftime('%Y-%m-%d %H%M')}") + ".mp3"
        part = out_dir / f".{name}.part.mp3"  # 引擎按扩展名选编码器
        try:
            out_dir.mkdir(parents=True, exist_ok=True)
            for k, speed in enumerate(self.RECORD_SPEEDS):
                last = k + 1 == len(self.RECORD_SPEEDS)
                res = once(speed, part, last)
                if rec["cancel"].is_set():
                    rec.update(state="cancelled", detail="取消了")
                    part.unlink(missing_ok=True)
                    return
                misses = int(res.get("cache_misses") or 0)
                redo = res.get("redo") or (f"电脑太忙，读盘跟不上 {misses} 次（录音里会有缺口）" if misses > 0 else "")
                if redo and not last:
                    rec["detail"] = f"{redo}，放慢到 {self.RECORD_SPEEDS[k + 1]:g} 倍重录"
                    self._emit_recording()
                    continue
                break
            final = out_dir / name
            with open(final, "wb") as f, open(part, "rb") as src:
                f.write(_id3v2({"TIT2": rec["title"], "TPE1": "DJ Studio", "TYER": time.strftime("%Y")}))
                shutil.copyfileobj(src, f, 1 << 20)
            part.unlink(missing_ok=True)
            extra = {"rate": res["rate"]} if res.get("rate") else {}  # v5：实际录得多快（speed 是上限，多快看电脑）
            rec.update(state="ok", progress=1.0, file=str(final), file_name=name, seconds=round(res["seconds"], 1),
                       size=final.stat().st_size, speed=speed, cache_misses=misses,
                       detail=f"录好了：{_mmss(res['seconds'])}，{final.stat().st_size / 1e6:.0f} MB", **extra)
        except Exception as e:  # noqa: BLE001
            rec.update(state="error", error=str(e), detail=f"没录成：{e}")
            part.unlink(missing_ok=True)
        finally:
            rec["finished"] = time.time()
            self._emit_recording()

    def _record_once(self, rec: dict[str, Any], s: SetFile, c: Compiled, rows: list[dict[str, Any]], binary: Path,
                     speed: float, part: Path) -> dict[str, Any]:
        from .engine.link import EngineLink

        link = EngineLink(binary, rows, speed=speed, audio=False, clock=True)
        client = EngineClient(link)
        try:
            if not client.wait_until(client.online, 15):
                raise StudioError("声音引擎没有启动起来")
            link.sim({"cmd": "queue", "ids": [t.id for t in s.tracks]})
            r = link.sim({"cmd": "record", "path": str(part), "trim": True})
            if not r.get("ok"):
                raise StudioError(f"录音文件打不开：{r.get('err') or part}")
            cond = Conductor(client, c, stop_fade=self.STOP_FADE_BUILTIN)
            cond.start()
            last_emit = 0.0
            while cond.running:
                if rec["cancel"].is_set():
                    cond.request_stop()
                    break
                t = float(link.sim({"cmd": "state"}, timeout=5).get("t") or 0) / 1000.0
                rec["progress"] = round(min(0.99, t / max(1.0, c.duration)), 4)
                rec["detail"] = f"{speed:g} 倍速，录到 {_mmss(t)} / {_mmss(c.duration)}"
                if time.monotonic() - last_emit > 1.0:
                    last_emit = time.monotonic()
                    self._emit_recording()
                time.sleep(0.3)
            cond.join(30)
            stop = link.sim({"cmd": "record_stop"}, timeout=120)
            if not rec["cancel"].is_set() and cond.progress.stage != "done":
                raise StudioError(f"录到一半停了：{cond.progress.error or cond.progress.stage}")
            return stop
        finally:
            try:
                link.sim({"cmd": "quit"}, timeout=5)
            except Exception:  # noqa: BLE001
                pass
            link.close()

    # ------------------------------------------------------------ 真机探测

    def probe(self) -> Job:
        from .probe import run_probe

        self._need_mixxx("真机探测")
        return self.start_job("真机探测", lambda job: run_probe(self, job))
