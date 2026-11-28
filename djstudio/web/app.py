"""网页后端（FastAPI，只绑 127.0.0.1）。所有业务都委托给 Studio。"""
from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from urllib.parse import quote
from typing import Any

from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import ValidationError

from ..compiler import Compiled
from ..grid import Grid
from ..library.analysis import downbeat_from_bar1
from ..library.audio import AUDIO_EXTS
from ..library.importer import browse
from ..library.store import Track
from ..plan.mdplan import score_doc
from ..mixxx.db import MixxxTrack
from ..engine.bundled import engine_binary
from ..selfupdate import version_text
from ..setfile import SetFile
from ..studio import Studio, StudioError, mapping_version

ENGINE_PUSH_S = 0.5    # 没有新状态帧时多久推一次（失联、age 这些要更新）
ENGINE_POLL_S = 0.03   # 多久看一次有没有新状态帧（引擎 50 毫秒出一帧）：新帧到了就推，旋钮 / 电平表别比声音慢太多。
                       # 每个网页连接各看各的，所以别太勤（以前 15 毫秒：一个连接一秒空转六十几回）

STATIC = Path(__file__).parent / "static"


# 更新代码后浏览器一刷新就是新界面：网页文件每次都向服务确认是否有新版本（不用旧缓存）
NO_CACHE = {"Cache-Control": "no-cache"}


class _NoCacheStatic(StaticFiles):
    def file_response(self, *args: Any, **kwargs: Any) -> Any:
        resp = super().file_response(*args, **kwargs)
        resp.headers.update(NO_CACHE)
        return resp


class EngineFrames:
    """v5 演出时的引擎状态帧，给所有网页连接共用：同一帧只拼一次、只编一次 JSON（开两个窗口不是两倍的活）。
    回执一整场越攒越多（每个动作一条）：平时发不带回执的那一份，网页留着上一份；
    回执变了（或者这个连接是新来的、换了一场）才发带回执的那一份。"""

    def __init__(self, studio: Any) -> None:
        self.studio = studio
        self.stamp: Any = None
        self.json: dict[bool, str] = {}

    def frame(self, stamp: tuple[Any, ...], sent_rc: Any) -> tuple[str, Any]:
        """stamp：Studio.engine_stamp()（第一项 = 哪一场，第三项 = 回执第几版）；sent_rc：这个连接手上的回执是哪一场的第几版。
        返回（这一帧的 JSON, 这个连接现在手上的回执版本）。"""
        rc = (stamp[0], stamp[2])
        full = rc != sent_rc
        if stamp != self.stamp:
            self.stamp, self.json = stamp, {}
        if full not in self.json:
            self.json[full] = json.dumps(self.studio.engine_state(receipts=full), default=str)
        return self.json[full], rc


def create_app(studio: Studio) -> FastAPI:
    app = FastAPI(title="DJ Studio", docs_url="/api/docs")
    app.state.studio = studio

    @app.exception_handler(StudioError)
    async def _studio_err(_: Request, e: StudioError) -> JSONResponse:
        return JSONResponse({"error": str(e)}, status_code=400)

    @app.exception_handler(PermissionError)
    async def _perm_err(_: Request, e: PermissionError) -> JSONResponse:
        return JSONResponse({"error": str(e)}, status_code=403)

    from ..v5.link import Engine5Error

    @app.exception_handler(Engine5Error)
    async def _engine5_err(_: Request, e: Engine5Error) -> JSONResponse:
        # v5 调度器拒绝的操作（没在演出、起点不能恢复……）：原话告诉界面
        return JSONResponse({"error": str(e)}, status_code=400)

    # ------------------------------------------------------------ 状态 / 事件

    def state() -> dict[str, Any]:
        cond = studio.conductor
        return {
            "engine": studio.engine_state(),
            "progress": cond.progress.to_dict() if cond else None,
            "playing": bool(cond and cond.running),
            "job": studio.job.to_dict() if studio.job else None,
            "prepared": studio.prepared(),
            "analysis": studio.library.queue_state(),
            "mapping_version": mapping_version(),
            "version": version_text(),
            "engine_mode": "builtin" if studio.builtin else "mixxx",
            "sound_engine": engine_binary() is not None,  # 有声音引擎（Mixxx 的引擎核心）；没有时内置引擎是没声音的模拟器
            "last_play": studio.last_play,  # 这一场从哪开始（set / 第几首 / 第几小节 / 倍速）：演出画面按它找编译结果
            "resume": studio.resume_point,  # 手动停下的位置：「继续」从这里接着放
            "recording": studio.recording_state(),  # 整套 set 录成 MP3 的进度 / 结果
        }

    @app.get("/api/state")
    def get_state() -> dict[str, Any]:
        return state()

    frames = EngineFrames(studio)

    @app.get("/api/events")
    async def events(request: Request) -> StreamingResponse:
        loop = asyncio.get_running_loop()
        q: asyncio.Queue[tuple[str, Any]] = asyncio.Queue(maxsize=1000)

        def listener(kind: str, payload: Any) -> None:
            def put() -> None:
                if not q.full():
                    q.put_nowait((kind, payload))
            loop.call_soon_threadsafe(put)

        studio.listeners.append(listener)

        async def gen():  # type: ignore[no-untyped-def]
            try:
                yield f"event: state\ndata: {json.dumps(state(), ensure_ascii=False, default=str)}\n\n"
                last_at: Any = None
                last_push = 0.0
                sent_rc: Any = None  # 这个连接手上的回执是哪一版
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        kind, payload = await asyncio.wait_for(q.get(), timeout=ENGINE_POLL_S)
                        yield f"event: {kind}\ndata: {json.dumps(payload, ensure_ascii=False, default=str)}\n\n"
                    except asyncio.TimeoutError:
                        pass
                    # 引擎状态（含旋钮读数）每 100ms 一帧：新帧一到就推（网页混音台靠它动），没有新帧时每 0.5 秒推一次
                    now = time.monotonic()
                    stamp = studio.engine_stamp()
                    if stamp is not None:  # v5 的演出：先看便宜的记号，有新帧（或者该报平安了）才拼
                        if stamp != last_at or now - last_push >= ENGINE_PUSH_S:
                            last_at, last_push = stamp, now
                            data, sent_rc = frames.frame(stamp, sent_rc)
                            yield f"event: engine_state\ndata: {data}\n\n"
                        continue
                    sent_rc = None
                    es = studio.engine_state()
                    if es.get("at") != last_at or now - last_push >= ENGINE_PUSH_S:
                        last_at, last_push = es.get("at"), now
                        yield f"event: engine_state\ndata: {json.dumps(es, default=str)}\n\n"
            finally:
                if listener in studio.listeners:
                    studio.listeners.remove(listener)

        return StreamingResponse(gen(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    # ------------------------------------------------------------ 曲库

    def track_json(t: Track, m: MixxxTrack | None, full: bool = False) -> dict[str, Any]:
        a = t.analysis or {}
        grid = None
        if m and m.grid and m.analyzed:
            g = Grid(m.grid.bpm, m.grid.first_beat, 0, m.duration or t.duration)
            src = "mixxx"
        elif t.chosen_grid():
            bpm, first, src = t.chosen_grid()  # type: ignore[misc]
            g = Grid(bpm, first, 0, t.duration)
        else:
            g = None
            src = None
        if g:
            db = downbeat_from_bar1(g, t.bar1) if t.bar1 is not None else 0
            g = Grid(g.bpm, g.first_beat, db, g.duration)
            grid = {"bpm": g.bpm, "first_beat": g.first_beat, "downbeat": db, "bar1": g.bar_time(1),
                    "bars": int(g.last_bar), "source": src}
        out: dict[str, Any] = {
            "id": t.id, "title": t.title, "artist": t.artist, "album": t.album, "display": t.display,
            "path": t.path, "duration": t.duration, "codec": t.codec, "added_at": t.added_at,
            "bar1": t.bar1, "bar1_confirmed": t.bar1_confirmed, "note": t.note,
            "analyzed": bool(a), "analysis_error": t.analysis_error,
            "own_bpm": a.get("own_grid", {}).get("bpm"),
            "in_mixxx": m is not None,
            "mixxx_analyzed": bool(m and m.analyzed),
            "mixxx_tag_grid": bool(m and m.metadata_grid),
            "mixxx_bpm": m.bpm if m else None,
            "key": m.key if m else None,
            "grid": grid,
            "grid_check": a.get("grid_check"),
            "score_check": a.get("score_check"),  # 按谱上的原 BPM 对 kick 的结果
            "downbeat_conf": a.get("downbeat_conf"),
            "cues": a.get("cues"),
        }
        if full:
            out["sections"] = a.get("sections", [])
            out["bars_feat"] = a.get("bars", [])
        return out

    @app.get("/api/browse")
    def api_browse(path: str | None = None) -> dict[str, Any]:
        try:
            return browse(path, studio.cfg.browse_roots)
        except (FileNotFoundError, NotADirectoryError) as e:
            raise HTTPException(404, str(e)) from e

    @app.put("/api/upload")
    async def api_upload(request: Request, name: str) -> dict[str, Any]:
        """网页拖进来的文件（请求体就是文件内容）。音频进托管曲库并开始分析；PDF / .md 当作打碟谱。"""
        fname = Path(name).name.strip()
        ext = Path(fname).suffix.lower()
        is_plan = ext in studio.PLAN_SUFFIXES
        if not fname or fname.startswith(".") or (not is_plan and ext not in AUDIO_EXTS):
            raise HTTPException(400, f"不认识的文件：{name}（要音频文件，或打碟谱 .md / PDF）")
        dest_dir = studio.plans_dir if is_plan else studio.inbox_dir
        dest_dir.mkdir(parents=True, exist_ok=True)
        tmp = dest_dir / f".{fname}.part"
        size = 0
        with open(tmp, "wb") as f:
            async for chunk in request.stream():
                f.write(chunk)
                size += len(chunk)
        if not size:
            tmp.unlink(missing_ok=True)
            raise HTTPException(400, f"{fname} 是空文件")
        dest = dest_dir / fname
        tmp.replace(dest)
        if is_plan:
            dest.touch()  # 最近放进来的打碟谱 = 当前打碟谱
            st = studio.plan_status()
            if st and st.get("error"):
                dest.replace(dest.with_name(dest.name + ".bad"))
                raise HTTPException(422, f"读不了这份打碟谱：{st['error']}")
            studio.find_plan_tracks()  # 谱上还缺的歌去电脑里找；齐了自动开始分析
            return {"kind": "plan", "plan": st}
        res = studio.library.import_paths([str(dest)], trusted=True)
        dest.unlink(missing_ok=True)  # 已复制进托管曲库
        if res.failed:
            raise HTTPException(422, f"{fname}：{res.failed[0][1]}")
        tid = (res.added or res.existing or [None])[0]
        studio.maybe_auto()
        return {"kind": "audio", "track": tid, "existing": bool(res.existing)}

    @app.get("/api/plan")
    def api_plan() -> dict[str, Any] | None:
        st = studio.plan_status()
        return {**st, "finder": studio.finder} if st else None

    @app.get("/api/plans")
    def api_plans() -> list[dict[str, Any]]:
        """放进来过的打碟谱（一份 = 一套 set），新的在前。"""
        return studio.plans()

    @app.post("/api/plans/select")
    def api_plans_select(body: dict[str, Any] = Body(...)) -> dict[str, Any] | None:
        st = studio.select_plan(str(body.get("file") or ""))
        return {**st, "finder": studio.finder} if st else None

    @app.post("/api/auto")
    def api_auto() -> dict[str, Any]:
        return studio.auto_prepare().to_dict()

    @app.post("/api/import")
    def api_import(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        res = studio.library.import_paths(list(body.get("paths", [])))
        return {"added": res.added, "existing": res.existing, "failed": res.failed}

    @app.get("/api/tracks")
    def api_tracks(q: str | None = None) -> list[dict[str, Any]]:
        tracks = studio.store.search(q, 200) if q else studio.store.all()
        mx = studio._mixxx_tracks(tracks)
        return [track_json(t, mx.get(t.id)) for t in tracks]

    def _track(tid: str) -> Track:
        t = studio.store.get(tid)
        if not t:
            raise HTTPException(404, "没有这首歌")
        return t

    @app.get("/api/tracks/{tid}")
    def api_track(tid: str) -> dict[str, Any]:
        t = _track(tid)
        return track_json(t, studio._mixxx_tracks([t]).get(t.id), full=True)

    @app.patch("/api/tracks/{tid}")
    def api_track_patch(tid: str, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        t = _track(tid)
        allowed = {"title", "artist", "note", "bar1", "bar1_confirmed", "grid_bpm", "grid_first"}
        fields = {k: v for k, v in body.items() if k in allowed}
        if "grid_bpm" in fields:  # 手动定网格：null = 用回自动估的
            try:
                bpm = None if fields["grid_bpm"] in (None, "") else float(fields["grid_bpm"])
                first = None if bpm is None else float(fields.get("grid_first") or 0.0)
            except (TypeError, ValueError) as e:
                raise HTTPException(400, "BPM / 第一拍要是数字") from e
            if bpm is not None and not 60 <= bpm <= 200:
                raise HTTPException(400, f"BPM {bpm:g} 不对（要在 60–200 之间）")
            if first is not None and not 0 <= first < 60.0 / bpm:  # type: ignore[operator]
                first = first % (60.0 / bpm)  # type: ignore[operator]  # 第一拍：一拍以内的位置
            fields["grid_bpm"], fields["grid_first"] = bpm, first
            fields["grid_from"] = "manual" if bpm is not None else None
        studio.store.update(tid, **fields)
        if "bar1" in fields or "grid_bpm" in fields:
            studio.library.enqueue(tid)  # 按新的小节线 / 网格重新切段落
        return api_track(t.id)

    @app.post("/api/tracks/{tid}/reanalyze")
    def api_reanalyze(tid: str) -> dict[str, Any]:
        _track(tid)
        studio.library.enqueue(tid)
        return {"ok": True}

    @app.get("/api/tracks/{tid}/waveform")
    def api_waveform(tid: str) -> FileResponse:
        p = studio.store.waveform_path(_track(tid).id)
        if not p.exists():
            raise HTTPException(404, "还没分析")
        return FileResponse(p, media_type="application/json")

    @app.get("/api/tracks/{tid}/audio")
    def api_audio(tid: str) -> FileResponse:
        # 只按曲库里登记的路径提供文件（不接受任何外部路径）
        p = Path(_track(tid).path)
        if not p.exists():
            raise HTTPException(404, "文件不存在")
        return FileResponse(p)

    @app.get("/api/grids/plan")
    def api_grid_plan() -> list[dict[str, Any]]:
        return studio.grid_fix_plan()

    @app.post("/api/grids/fix")
    def api_grid_fix(body: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        return studio.fix_grids(body.get("track_ids")).to_dict()

    @app.post("/api/sync")
    def api_sync(body: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        return studio.sync_mixxx(body.get("track_ids")).to_dict()

    # ------------------------------------------------------------ set

    def compiled_json(c: Compiled) -> dict[str, Any]:
        tracks = []
        for st, info in zip(c.set.tracks, c.tracks):
            tracks.append({
                "id": st.id, "title": st.title,
                "bpm": info.grid.bpm if info else None,
                "bars": round(info.grid.last_bar, 2) if info and info.grid.duration else None,
                "duration": info.grid.duration if info else None,
                "bar1_time": info.grid.bar_time(1) if info and info.grid.bpm > 0 else None,
            })
        return {
            "ok": c.ok,
            "issues": [{"level": i.level, "where": i.where, "msg": i.msg} for i in c.issues],
            "schedule": [vars(s) for s in c.schedule],
            "duration": c.duration,
            "programs": c.programs,
            "ending": c.ending,
            "tracks": tracks,
        }

    @app.get("/api/sets")
    def api_sets() -> list[dict[str, Any]]:
        return studio.list_sets()

    @app.get("/api/sets/{sid}")
    def api_set(sid: str, rehearse_from: int = 0, track: int | None = None, bar: float | None = None) -> dict[str, Any]:
        """rehearse_from = k：从第 k 段过渡开始时实际跑的那份（截掉前面的曲目）；
        track + bar：停下后「继续」跑的那份（从第 track 首（0 起）第 bar 小节起）。"""
        if studio.v5.has(sid) and not studio.set_path(sid).exists():
            # v5 的项目：演出页画图用的那一份（共轴图、策略、动作，和交给引擎的计划同一次编译）
            ch = studio.v5.chart(sid)
            return {"v5": True, "set": {"id": sid, "name": ch.get("name") or sid}, "chart": ch}
        start = (track, bar) if track is not None and bar is not None else None
        s = studio.rehearsal_set(studio.load(sid), rehearse_from, start)
        return {"set": json.loads(s.to_json()), "compiled": compiled_json(studio.compile(s, resume=start is not None))}

    @app.get("/api/score/{name}")
    def api_score_doc(name: str, download: int = 0) -> Response:
        """《打碟谱规范》和打碟谱模板（docs/SCORE_SPEC.md、docs/score_template.md）：写谱时照着用。"""
        files = {"spec.md": ("SCORE_SPEC.md", "打碟谱规范.md"), "template.md": ("score_template.md", "打碟谱模板.md"),
                 "spec5.md": ("SCORE_SPEC_V5.md", "曲谱规范 v5.md"), "example5.md": ("score_v5_example.md", "四 Deck 场景示例.md"),
                 "fx5.md": ("score_v5_fx_example.md", "效果套路示例.md")}
        if name not in files:
            raise HTTPException(404, name)
        src, save_as = files[name]
        path = score_doc(src)
        if path is None:
            raise HTTPException(404, f"找不到 {src}")
        disp = "attachment" if download else "inline"
        return Response(path.read_text(encoding="utf-8"),
                        media_type=("text/markdown" if download else "text/plain") + "; charset=utf-8",
                        headers={"Content-Disposition": f"{disp}; filename=\"{src}\"; filename*=UTF-8''{quote(save_as)}"})

    @app.get("/api/sets/{sid}/cuesheet.md")
    def api_cuesheet(sid: str, download: int = 0) -> Response:
        """Prime 4+ 的 hot cue 表（Markdown）：照着在 Engine DJ / Prime 4+ 上设 cue。浏览器里直接看；download=1 存成 .md。"""
        disp = "attachment" if download else "inline"
        return Response(studio.cue_sheet(sid), media_type=("text/markdown" if download else "text/plain") + "; charset=utf-8",
                        headers={"Content-Disposition": f'{disp}; filename="{sid}-hotcues.md"'})

    @app.post("/api/sets/{sid}/rehearse")
    def api_rehearse(sid: str, body: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        speed = float(body.get("speed") or 1.0)
        if not 0.25 <= speed <= 16:
            raise HTTPException(400, "预演倍速应在 0.25–16 之间")
        return studio.rehearse(sid, speed, int(body.get("from") or 0)).to_dict()

    @app.post("/api/sets/{sid}/record")
    def api_record(sid: str) -> dict[str, Any]:
        """整套 set 录成 MP3（后台，倍速、不出声）：进度在 /api/state 的 recording 和 SSE「recording」里。"""
        try:
            return studio.record(sid)
        except StudioError as e:
            raise HTTPException(409, str(e)) from e

    @app.post("/api/recording/cancel")
    def api_record_cancel() -> dict[str, Any]:
        studio.cancel_recording()
        return {"ok": True}

    def _recording_file(name: str) -> Path:
        d = studio.recordings_dir.resolve()
        f = (d / name).resolve()
        if f.parent != d or not f.is_file() or f.suffix.lower() != ".mp3":
            raise HTTPException(404, "没有这个录音")
        return f

    @app.get("/api/recordings")
    def api_recordings() -> list[dict[str, Any]]:
        d = studio.recordings_dir
        files = sorted(d.glob("*.mp3"), key=lambda f: f.stat().st_mtime, reverse=True) if d.is_dir() else []
        return [{"name": f.name, "size": f.stat().st_size, "mtime": f.stat().st_mtime} for f in files]

    @app.get("/api/recordings/{name}")
    def api_recording_file(name: str) -> FileResponse:
        return FileResponse(_recording_file(name), media_type="audio/mpeg", filename=name)

    @app.post("/api/recordings/{name}/reveal")
    def api_recording_reveal(name: str) -> dict[str, Any]:
        """在访达里显示（Mac）。"""
        import subprocess
        import sys

        f = _recording_file(name)
        if sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(f)])
            return {"ok": True}
        return {"ok": False, "path": str(f)}

    def parse_set(body: dict[str, Any]) -> SetFile:
        try:
            return SetFile.model_validate(body)
        except ValidationError as e:
            msgs = [f"{'.'.join(map(str, err['loc']))}: {err['msg']}" for err in e.errors()]
            raise HTTPException(422, {"error": "set 格式错误", "details": msgs}) from e

    @app.post("/api/sets/validate")
    def api_validate(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        return compiled_json(studio.compile(parse_set(body)))

    @app.put("/api/sets/{sid}")
    def api_set_put(sid: str, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        s = parse_set(body)
        if s.id != sid:
            raise HTTPException(400, "set id 与地址不一致")
        c = studio.compile(s)
        if s.spec and c.ok:  # 按播放规范写的 set：缺的 hot cue 按规范补上（手写过的垫子不动）
            s = studio.fill_hot_cues(s, c)
            c = studio.compile(s)
        studio.save(s)
        return {"set": json.loads(s.to_json()), "compiled": compiled_json(c)}

    @app.delete("/api/sets/{sid}")
    def api_set_delete(sid: str) -> dict[str, Any]:
        p = studio.set_path(sid)
        if p.exists():
            p.rename(p.with_suffix(".json.deleted"))
        return {"ok": True}

    @app.post("/api/sets/{sid}/prepare")
    def api_prepare(sid: str, body: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        return studio.prepare(sid, body.get("settle")).to_dict()

    @app.post("/api/sets/{sid}/play")
    def api_play(sid: str, body: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        # 内置引擎可以倍速、从第 k 段过渡开始；连 Mixxx 时只能从头按原速
        speed = float(body.get("speed") or 1.0)
        if not 0.25 <= speed <= 16:
            raise HTTPException(400, "倍速应在 0.25–16 之间")
        beat = body.get("beat")
        return studio.play(sid, speed, int(body.get("from") or 0), beat=float(beat) if beat is not None else None).to_dict()

    @app.post("/api/stop")
    def api_stop() -> dict[str, Any]:
        studio.stop()
        return {"ok": True, "resume": studio.resume_point}

    @app.post("/api/seek")
    def api_seek(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        """演出中点波形：从第 track 首（0 起）的第 bar 小节重新开始（交接完成了也能回卷）。"""
        try:
            track, bar = int(body["track"]), float(body["bar"])
        except (KeyError, TypeError, ValueError) as e:
            raise HTTPException(400, "要 track（第几首，0 起）和 bar（小节）") from e
        return studio.seek(track, bar).to_dict()

    @app.post("/api/resume")
    def api_resume() -> dict[str, Any]:
        return studio.resume().to_dict()

    # ------------------------------------------------------------ 曲谱 v5（四 Deck）

    @app.get("/api/v5/caps")
    def api_v5_caps() -> dict[str, Any]:
        """这个引擎的能力表（最多几台 Deck、会哪些效果、几个效果实例 …）。"""
        from ..v5.caps import BUILTIN, MIXXX

        return (BUILTIN if studio.builtin else MIXXX).to_dict()

    @app.post("/api/v5/seek")
    def api_v5_seek(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        """演出中跳到全场第 beat 拍重新开始（从某个场景 / 某一小节练）。跳转会结束手动接管。"""
        try:
            beat = float(body["beat"])
        except (KeyError, TypeError, ValueError) as e:
            raise HTTPException(400, "要 beat（全场拍，1.1 = 0）") from e
        studio.v5.runner().seek(beat)
        return {"ok": True}

    @app.post("/api/v5/pause")
    def api_v5_pause() -> dict[str, Any]:
        studio.v5.runner().pause()
        return {"ok": True}

    @app.post("/api/v5/resume")
    def api_v5_resume() -> dict[str, Any]:
        studio.v5.runner().resume()
        return {"ok": True}

    @app.post("/api/v5/takeover")
    def api_v5_takeover(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        """手动接管一个旋钮：deck（1–4）、param（lo / mid / hi / filter / vol）、value（人读单位：EQ dB、Filter -1..1、推子 0..1）。"""
        from ..compiler import to_native

        try:
            deck, param, value = int(body["deck"]), str(body["param"]), float(body["value"])
        except (KeyError, TypeError, ValueError) as e:
            raise HTTPException(400, "要 deck、param、value") from e
        if param not in ("lo", "mid", "hi", "filter", "vol"):
            raise HTTPException(400, f"没有「{param}」这个旋钮")
        studio.v5.runner().takeover(deck, param, to_native(param, value))
        return {"ok": True}

    @app.post("/api/v5/return")
    def api_v5_return(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        """回谱：when = beat（下一拍）/ bar（下一小节）/ now；ramp = 用几拍走回谱上的位置。"""
        try:
            deck, param = int(body["deck"]), str(body["param"])
        except (KeyError, TypeError, ValueError) as e:
            raise HTTPException(400, "要 deck、param") from e
        when = str(body.get("when") or "beat")
        if when not in ("beat", "bar", "now"):
            raise HTTPException(400, "when 是 beat / bar / now")
        studio.v5.runner().give_back(deck, param, when, float(body.get("ramp") or 1.0))
        return {"ok": True}

    @app.get("/api/v5/{pid}/state_at")
    def api_v5_state_at(pid: str, beat: float) -> dict[str, Any]:
        """全场第 beat 拍时四台 Deck 应该在哪（片段、原曲位置、旋钮的谱值、还在响的效果）。"""
        c = studio.v5.compiled(pid)
        if not c.ok:
            raise HTTPException(422, "曲谱没编过")
        return c.state_at(beat)

    @app.get("/api/v5/{pid}/score.md")
    def api_v5_score(pid: str, download: int = 0) -> Response:
        """这个项目写成 v5 的谱（旧谱另存为 v5）。"""
        disp = "attachment" if download else "inline"
        return Response(studio.v5.score_md(pid), media_type=("text/markdown" if download else "text/plain") + "; charset=utf-8",
                        headers={"Content-Disposition": f"{disp}; filename=\"score.md\"; filename*=UTF-8''{quote(pid + '.v5.md')}"})

    @app.get("/api/v5/{pid}/cuesheet.md")
    def api_v5_cuesheet(pid: str, download: int = 0) -> Response:
        """四 Deck 的谱的 hot cue 表（Markdown）：每份素材的打击垫 1–8（v5/hotcue.py），照着在 Engine DJ / Prime 4+ 上设。"""
        from ..v5.hotcue import cue_sheet_md

        c = studio.v5.compiled(pid)
        if not c.ok:
            raise HTTPException(400, "曲谱没编过，出不了 hot cue 表")
        disp = "attachment" if download else "inline"
        return Response(cue_sheet_md(c), media_type=("text/markdown" if download else "text/plain") + "; charset=utf-8",
                        headers={"Content-Disposition": f"{disp}; filename=\"hotcues.md\"; filename*=UTF-8''{quote(pid + '-hotcues.md')}"})

    @app.get("/api/sets/{sid}/v5.md")
    def api_set_as_v5(sid: str, download: int = 0) -> Response:
        """旧的 set（v1–v4 的谱转出来的）另存为 v5 的谱：一份新文件，原来的不动。"""
        p, _, _ = studio.v5.from_legacy(sid)
        from ..v5.writer import write

        disp = "attachment" if download else "inline"
        return Response(write(p), media_type=("text/markdown" if download else "text/plain") + "; charset=utf-8",
                        headers={"Content-Disposition": f"{disp}; filename=\"score.md\"; filename*=UTF-8''{quote(sid + '.v5.md')}"})

    @app.get("/api/sets/{sid}/v5check")
    def api_set_v5check(sid: str) -> dict[str, Any]:
        """旧的 set 按 v5 的编译器再编一遍，和原来的结果逐点比（动作位置、旋钮、跳段、Loop、曲长）：diffs 空 = 等价。"""
        from ..v5.compile import chart

        p, new, diffs = studio.v5.from_legacy(sid)
        return {"ok": new.ok and not diffs, "diffs": diffs[:200], "n_diffs": len(diffs), "clips": len(p.clips),
                "scenes": len(p.scenes), "chart": chart(new) if new.ok else None}

    @app.post("/api/v5/{pid}/export")
    def api_v5_export(pid: str, body: dict[str, Any] = Body(default={})) -> dict[str, Any]:
        """导出演出包：一个文件夹，谱和选中的全部原曲在同一层（不转码、不出混音）。"""
        parent = Path(body["dir"]).expanduser() if body.get("dir") else None
        return studio.v5.export_package(pid, parent)

    @app.post("/api/v5/{pid}/pin")
    def api_v5_pin(pid: str, body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        """同名不同内容的文件：这份素材用哪一个。"""
        studio.v5.pin(pid, str(body["asset"]), str(body["track"]))
        studio.maybe_auto()
        return {"ok": True}

    @app.post("/api/v5/import_folder")
    def api_v5_import_folder(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        """导入一个文件夹（一份 v5 的谱 + 谱上写的原曲，按谱里的相对路径取）。"""
        return studio.v5.import_folder(Path(str(body.get("path") or "")))

    @app.post("/api/quit")
    def api_quit() -> dict[str, Any]:
        """退出 DJ Studio（应用没有窗口，从网页退出）：停演出、关引擎，然后结束进程。"""
        import os
        import threading

        studio.shutdown()
        threading.Timer(0.5, lambda: os._exit(0)).start()
        return {"ok": True}

    # ------------------------------------------------------------ 体检 / 探测

    @app.get("/api/doctor")
    def api_doctor() -> list[dict[str, str]]:
        return studio.doctor()

    @app.post("/api/probe")
    def api_probe() -> dict[str, Any]:
        return studio.probe().to_dict()

    @app.post("/api/engine/reconnect")
    def api_reconnect() -> dict[str, Any]:
        studio.disconnect()
        try:
            studio.client()
        except Exception as e:  # noqa: BLE001
            raise HTTPException(400, str(e)) from e
        return studio.engine_state()

    # ------------------------------------------------------------ 前端

    app.mount("/static", _NoCacheStatic(directory=STATIC), name="static")

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC / "index.html", headers=NO_CACHE)

    return app
