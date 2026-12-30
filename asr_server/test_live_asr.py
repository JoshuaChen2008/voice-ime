"""Unit, DSP, offline replay, and WebSocket integration tests for pause-based Live ASR."""

from __future__ import annotations

import asyncio
import http.client
import json
import math
import socket
import struct
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import Future
from pathlib import Path
from unittest import mock

import numpy as np
import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parent))
import live_asr  # noqa: E402
import server  # noqa: E402


def _tone(duration_s: float, *, amp: float = 0.12, freq_hz: float = 420.0, sr: int = 16000) -> np.ndarray:
    n = int(round(duration_s * sr))
    t = np.arange(n, dtype=np.float64) / float(sr)
    sig = (
        amp * np.sin(2.0 * math.pi * freq_hz * t)
        + 0.4 * amp * np.sin(2.0 * math.pi * (freq_hz * 2.3) * t)
    )
    return sig.astype(np.float32)


def _noise(duration_s: float, *, rms: float = 0.0005, seed: int = 7, sr: int = 16000) -> np.ndarray:
    rng = np.random.default_rng(seed)
    n = int(round(duration_s * sr))
    return rng.normal(0.0, rms, size=n).astype(np.float32)


def _make_f32_wav(
    samples: np.ndarray,
    *,
    extensible: bool = False,
    extra_before: list[tuple[bytes, bytes]] | None = None,
) -> bytes:
    pcm = np.asarray(samples, dtype="<f4").tobytes()
    if extensible:
        fmt = (
            struct.pack("<HHIIHHHHI", 0xFFFE, 1, 16000, 64000, 4, 32, 22, 32, 0x4)
            + server._GUID_IEEE_FLOAT
        )
    else:
        fmt = struct.pack("<HHIIHH", 3, 1, 16000, 64000, 4, 32)

    def _chunk(cid: bytes, payload: bytes) -> bytes:
        pad = b"\x00" if (len(payload) & 1) else b""
        return cid + struct.pack("<I", len(payload)) + payload + pad

    parts = [b"WAVE", _chunk(b"fmt ", fmt)]
    for cid, payload in extra_before or []:
        parts.append(_chunk(cid, payload))
    parts.append(_chunk(b"data", pcm))
    body = b"".join(parts)
    return b"RIFF" + struct.pack("<I", len(body)) + body


def _build_multipart(fields: dict[str, str], audio: bytes, boundary: str = "----LiveTestBoundary") -> tuple[bytes, str]:
    chunks = [
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="rec.wav"\r\n'
            f"Content-Type: audio/wav\r\n\r\n"
        ).encode("utf-8")
        + audio
    ]
    for k, v in fields.items():
        chunks.append(
            f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}'.encode("utf-8")
        )
    chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


class PauseDetectorTests(unittest.TestCase):
    def test_stateful_overlap_add_hpf_matches_offline_across_irregular_chunks(self) -> None:
        t = np.arange(16000 * 2, dtype=np.float64) / 16000.0
        sig = (
            0.25
            + 0.20 * np.sin(2.0 * math.pi * 50.0 * t)
            + 0.15 * np.sin(2.0 * math.pi * 380.0 * t)
            + 0.10 * np.sin(2.0 * math.pi * 1850.0 * t)
        ).astype(np.float32)

        offline = live_asr.apply_highpass_80hz_16k(sig)
        det = live_asr.PauseDetector(enable_hpf=True)
        out_chunks: list[np.ndarray] = []
        chunk_sizes = [127, 320, 1023, 1600, 3073, 4096, 511, 2048]
        pos = 0
        idx = 0
        while pos < sig.size:
            n = min(chunk_sizes[idx % len(chunk_sizes)], sig.size - pos)
            out_chunks.append(det._filter_hpf_stream(sig[pos : pos + n]))
            pos += n
            idx += 1
        streamed = np.concatenate(out_chunks)

        self.assertEqual(streamed.shape, offline.shape)
        max_diff = float(np.max(np.abs(streamed - offline)))
        self.assertLess(max_diff, 1e-5, f"overlap-add diverged from offline HPF: max_diff={max_diff}")

    def test_normal_speech_pause_clear_and_click_rejection(self) -> None:
        det = live_asr.PauseDetector(enable_hpf=True)
        audio = np.concatenate([
            _noise(0.5, rms=0.0004),
            _tone(1.2, amp=0.10),
            _noise(0.45, rms=0.0004),
        ])
        for offset in range(0, audio.size, 1600):
            det.feed(audio[offset : offset + 1600])

        self.assertTrue(det.speech_started)
        self.assertTrue(det.is_clear)
        self.assertGreaterEqual(det.silence, 0.35)
        pause_pos = det.position

        # Inject a 40 ms keyboard click (2 frames < NEW_SPEECH_FRAMES=5) + silence -> must NOT resume
        click = np.concatenate([_tone(0.04, amp=0.15, freq_hz=1200.0), _noise(0.20, rms=0.0004)])
        det.feed(click)
        self.assertFalse(det.spoke_since(pause_pos))

        # Sustained 160 ms speech (>= 5 frames) -> MUST report spoke_since
        det.feed(_tone(0.16, amp=0.10))
        self.assertTrue(det.spoke_since(pause_pos))

    def test_quiet_46dbfs_speech_with_50hz_hum_and_dc_offset_still_detects_pauses(self) -> None:
        # Room noise ~-62 dBFS + quiet speech ~-46 dBFS (amp ~0.007) + heavy -34 dBFS 50Hz hum + DC offset
        speech = _tone(1.0, amp=0.0075, freq_hz=450.0)
        base = np.concatenate([
            _noise(0.5, rms=0.0006, seed=1),
            speech + _noise(1.0, rms=0.0006, seed=2),
            _noise(0.5, rms=0.0006, seed=3),
        ])
        t = np.arange(base.size, dtype=np.float64) / 16000.0
        rumble = (0.02 + 0.025 * np.sin(2.0 * math.pi * 50.0 * t)).astype(np.float32)
        hummed = base + rumble

        det = live_asr.PauseDetector(enable_hpf=True)
        for offset in range(0, hummed.size, 1600):
            det.feed(hummed[offset : offset + 1600])

        self.assertTrue(det.speech_started)
        self.assertGreaterEqual(det.silence, 0.35)

    def test_room_noise_only_never_starts_speech(self) -> None:
        det = live_asr.PauseDetector(enable_hpf=True)
        room = _noise(2.0, rms=0.0006, seed=99)
        for offset in range(0, room.size, 1600):
            det.feed(room[offset : offset + 1600])
        self.assertFalse(det.speech_started)


class JoinPiecesTests(unittest.TestCase):
    def test_cjk_en_punctuation_and_spacing_matrix(self) -> None:
        # Short pause (<1.0s) converts CJK stop to comma
        self.assertEqual(
            live_asr.join_pieces([
                live_asr.Piece(0, 100, "测试一下。", pause=0.6),
                live_asr.Piece(100, 200, "然后继续。"),
            ]),
            "测试一下，然后继续。",
        )
        # Long pause (>=1.0s) preserves sentence period
        self.assertEqual(
            live_asr.join_pieces([
                live_asr.Piece(0, 100, "测试一下。", pause=1.2),
                live_asr.Piece(100, 200, "然后继续。"),
            ]),
            "测试一下。然后继续。",
        )
        # CJK word + EN -> single space
        self.assertEqual(
            live_asr.join_pieces([
                live_asr.Piece(0, 100, "我用", pause=0.6),
                live_asr.Piece(100, 200, "DeepSeek"),
            ]),
            "我用 DeepSeek",
        )
        # CJK punctuation + EN -> NO extra space
        self.assertEqual(
            live_asr.join_pieces([
                live_asr.Piece(0, 100, "我用了。", pause=0.6),
                live_asr.Piece(100, 200, "DeepSeek"),
            ]),
            "我用了，DeepSeek",
        )
        # EN + CJK word -> single space; EN + CJK punct -> NO extra space
        self.assertEqual(
            live_asr.join_pieces([
                live_asr.Piece(0, 100, "DeepSeek", pause=0.6),
                live_asr.Piece(100, 200, "模型"),
            ]),
            "DeepSeek 模型",
        )
        self.assertEqual(
            live_asr.join_pieces([
                live_asr.Piece(0, 100, "DeepSeek", pause=0.6),
                live_asr.Piece(100, 200, "，很好"),
            ]),
            "DeepSeek，很好",
        )
        # EN + EN -> single space; CJK + CJK -> no space
        self.assertEqual(
            live_asr.join_pieces([
                live_asr.Piece(0, 100, "Hello.", pause=1.2),
                live_asr.Piece(100, 200, "World"),
            ]),
            "Hello. World",
        )
        self.assertEqual(
            live_asr.join_pieces([
                live_asr.Piece(0, 100, "打开", pause=0.6),
                live_asr.Piece(100, 200, "设置"),
            ]),
            "打开设置",
        )


class LiveSessionTests(unittest.TestCase):
    def test_pause_preview_commit_resilient_hints_and_prefix_verification(self) -> None:
        calls: list[tuple[int, bool]] = []
        previews: list[tuple[str, int]] = []

        def submit(pcm_bytes: bytes, final: bool) -> Future:
            calls.append((len(pcm_bytes), final))
            fut: Future = Future()
            fut.set_result((f"测试第{len(calls)}段。", 12.0))
            return fut

        session = live_asr.LiveSession(submit, on_text=lambda txt, n: previews.append((txt, n)))

        # 13s speech + 0.65s pause + 2.0s speech + 0.45s pause
        seg1 = np.concatenate([_noise(0.3, rms=0.0003), _tone(13.0, amp=0.12), _noise(0.65, rms=0.0003)])
        seg2 = np.concatenate([_tone(2.0, amp=0.12), _noise(0.45, rms=0.0003)])
        full = np.concatenate([seg1, seg2])
        raw = full.astype("<f4").tobytes()

        # Feed in odd unaligned chunks to verify boundary-safe assembly
        pos = 0
        chunk_lens = [13, 6387, 6400, 3201, 3199]
        ci = 0
        while pos < len(raw):
            step = min(chunk_lens[ci % len(chunk_lens)], len(raw) - pos)
            self.assertTrue(session.feed(raw[pos : pos + step]))
            pos += step
            ci += 1

        # Piece 1 committed once speech resumed after 13s + 0.65s pause; piece 2 previewed on second pause
        self.assertEqual(session.committed_count, 1)
        self.assertGreaterEqual(len(previews), 2)
        calls_before_finalize = len(calls)

        # Finalize with byte-exact WAV data -> tail reused, ZERO extra ASR calls!
        res = session.finalize(raw)
        self.assertIsNotNone(res)
        assert res is not None
        self.assertTrue(res.tail_reused)
        self.assertEqual(res.pieces, 2)
        self.assertEqual(len(calls), calls_before_finalize)
        self.assertIn("，", res.text)

        # Verify force_redecode_tail keeps committed piece 1 and re-decodes ONLY uncommitted tail via tail_submit
        session2 = live_asr.LiveSession(submit)
        for off in range(0, len(raw), 6400):
            self.assertTrue(session2.feed(raw[off : off + 6400]))
        self.assertEqual(session2.committed_count, 1)
        tail_calls: list[tuple[int, bool]] = []

        def tail_submit(pcm_bytes: bytes, final: bool) -> Future:
            tail_calls.append((len(pcm_bytes), final))
            fut: Future = Future()
            fut.set_result(("热词尾句。", 8.0))
            return fut

        res2 = session2.finalize(raw, force_redecode_tail=True, tail_submit=tail_submit)
        self.assertIsNotNone(res2)
        assert res2 is not None
        self.assertFalse(res2.tail_reused)
        self.assertEqual(res2.pieces, 2)
        self.assertEqual(len(tail_calls), 1)
        self.assertTrue(tail_calls[0][1])  # urgent=True
        self.assertLess(tail_calls[0][0], len(raw) // 2)  # ONLY the ~2.5s tail, NOT the 13s committed piece!
        self.assertTrue(res2.text.endswith("热词尾句。"))

        # Single-bit flip in prefix -> returns None (transparent fallback)
        session3 = live_asr.LiveSession(submit)
        self.assertTrue(session3.feed(raw))
        corrupted = bytearray(raw)
        corrupted[100] ^= 0x01
        self.assertIsNone(session3.finalize(bytes(corrupted)))

    def test_force_commit_at_24s_and_offline_replay(self) -> None:
        calls: list[int] = []

        def submit(pcm_bytes: bytes, final: bool) -> Future:
            del final
            calls.append(len(pcm_bytes))
            fut: Future = Future()
            fut.set_result((f"段{len(calls)}。", 10.0))
            return fut

        session = live_asr.LiveSession(submit)
        # 24.5s speech with brief natural breath dips (0.12s < PAUSE_SEC=0.3s, so no early pause)
        # + short 0.35s pause (< 0.5s COMMIT_PAUSE_SEC) + 1.5s speech + 0.45s pause
        speech_24s_parts = [_noise(0.3, rms=0.0003)]
        for _ in range(12):
            speech_24s_parts.append(_tone(1.9, amp=0.12))
            speech_24s_parts.append(_noise(0.14, rms=0.0003))
        speech_24s_parts.extend([
            _tone(0.3, amp=0.12),
            _noise(0.38, rms=0.0003),
            _tone(1.5, amp=0.12),
            _noise(0.45, rms=0.0003),
        ])
        audio = np.concatenate(speech_24s_parts)
        raw = audio.astype("<f4").tobytes()
        for off in range(0, len(raw), 6400):
            session.feed(raw[off : off + 6400])

        # Even though pause was 0.35s (< 0.5s), >=24s triggers force-commit upon resumption!
        self.assertEqual(session.committed_count, 1)
        res = session.finalize(raw)
        self.assertIsNotNone(res)
        assert res is not None
        self.assertEqual(res.pieces, 2)
        self.assertTrue(res.tail_reused)

    def test_speechless_trailing_silence_after_commit_is_not_decoded(self) -> None:
        calls: list[tuple[int, bool]] = []

        def submit(pcm_bytes: bytes, final: bool) -> Future:
            calls.append((len(pcm_bytes), final))
            fut: Future = Future()
            fut.set_result((f"段{len(calls)}。", 10.0))
            return fut

        # Commit piece 1 at ~13.3s via speech resumption, then only brief sub-threshold blip
        # (2 frames = 40ms < 5 frames NEW_SPEECH_FRAMES) + 1.8s silence after piece 1 commit.
        audio = np.concatenate([
            _noise(0.3, rms=0.0003),
            _tone(12.6, amp=0.12),
            _noise(0.65, rms=0.0003),
            _tone(0.16, amp=0.12),  # triggers resumption & commits piece 1
            _noise(1.2, rms=0.0003),
        ])
        raw = audio.astype("<f4").tobytes()
        session = live_asr.LiveSession(submit)
        # Feed up to resumption (commits piece 1), then manually advance only pure silence
        # after forcing a commit boundary with zero speech after it.
        piece1_only = np.concatenate([
            _noise(0.3, rms=0.0003),
            _tone(12.6, amp=0.12),
            _noise(0.65, rms=0.0003),
        ])
        p1_bytes = piece1_only.astype("<f4").tobytes()
        for off in range(0, len(p1_bytes), 6400):
            session.feed(p1_bytes[off : off + 6400])
        self.assertEqual(len(calls), 1)

        # Simulate piece 1 already committed at end of p1_bytes, followed by 1.5s room noise only.
        with session._lock:
            assert session._tail is not None
            session._tail.pause = 0.65
            session._pieces.append(session._tail)
            session._tail = None
            session._in_pause = True
            session._pause_end = session._detector.position

        trailing_noise = _noise(1.5, rms=0.0003).astype("<f4").tobytes()
        for off in range(0, len(trailing_noise), 6400):
            session.feed(trailing_noise[off : off + 6400])
        # _start_job MUST NOT decode the speech-less trailing noise after committed piece 1.
        self.assertEqual(len(calls), 1)

        # Even with force_redecode_tail=True, finalize MUST skip decoding the speech-less tail.
        tail_calls: list[int] = []

        def tail_submit(pcm_bytes: bytes, final: bool) -> Future:
            del final
            tail_calls.append(len(pcm_bytes))
            fut: Future = Future()
            fut.set_result(("Agent LLM 热词库 logo QQ", 5.0))
            return fut

        res = session.finalize(p1_bytes + trailing_noise, force_redecode_tail=True, tail_submit=tail_submit)
        self.assertIsNotNone(res)
        assert res is not None
        self.assertTrue(res.tail_reused)
        self.assertEqual(res.pieces, 1)
        self.assertEqual(res.text, "段1。")
        self.assertEqual(len(tail_calls), 0)

    def test_on_quiet_and_on_resume_state_machine_and_close_suppression(self) -> None:
        events: list[tuple[str, object]] = []
        call_idx = 0

        def submit(pcm_bytes: bytes, final: bool) -> Future:
            nonlocal call_idx
            del pcm_bytes, final
            call_idx += 1
            fut: Future = Future()
            fut.set_result((f"停顿文本{call_idx}。", 9.0))
            return fut

        session = live_asr.LiveSession(
            submit,
            on_text=lambda txt, n: events.append(("text", (txt, n))),
            on_quiet=lambda txt, n: events.append(("quiet", (txt, n))),
            on_resume=lambda: events.append(("resume", None)),
        )

        # 1. Speak 1.0s + pause 0.45s -> emits text then quiet ONCE
        seg1 = np.concatenate([_noise(0.3, rms=0.0003), _tone(1.0, amp=0.12), _noise(0.45, rms=0.0003)])
        raw1 = seg1.astype("<f4").tobytes()
        for off in range(0, len(raw1), 6400):
            session.feed(raw1[off : off + 6400])

        quiet_events = [e for e in events if e[0] == "quiet"]
        resume_events = [e for e in events if e[0] == "resume"]
        self.assertEqual(len(quiet_events), 1)
        self.assertEqual(quiet_events[0][1], ("停顿文本1。", 1))
        self.assertEqual(len(resume_events), 0)

        # 2. Extra silence + 40ms keyboard click (<100ms NEW_SPEECH_FRAMES) -> MUST NOT re-fire quiet or resume
        click_seg = np.concatenate([
            _noise(0.3, rms=0.0003),
            _tone(0.04, amp=0.15, freq_hz=1200.0),
            _noise(0.4, rms=0.0003),
        ]).astype("<f4").tobytes()
        for off in range(0, len(click_seg), 6400):
            session.feed(click_seg[off : off + 6400])
        self.assertEqual(len([e for e in events if e[0] == "quiet"]), 1)
        self.assertEqual(len([e for e in events if e[0] == "resume"]), 0)

        # 3. Sustained speech resumption -> fires resume, then new pause -> fires second quiet
        seg2 = np.concatenate([_tone(0.8, amp=0.12), _noise(0.45, rms=0.0003)]).astype("<f4").tobytes()
        for off in range(0, len(seg2), 6400):
            session.feed(seg2[off : off + 6400])
        self.assertEqual(len([e for e in events if e[0] == "resume"]), 1)
        self.assertEqual(len([e for e in events if e[0] == "quiet"]), 2)
        # Verify ordering: resume strictly precedes second text/quiet
        resume_idx = next(i for i, e in enumerate(events) if e[0] == "resume")
        second_quiet_idx = [i for i, e in enumerate(events) if e[0] == "quiet"][1]
        self.assertLess(resume_idx, second_quiet_idx)

        # 4. Hints update during pause invalidates active quiet via resume, then emits updated quiet
        session.mark_tail_dirty()
        self.assertEqual(len([e for e in events if e[0] == "resume"]), 2)
        self.assertEqual(len([e for e in events if e[0] == "quiet"]), 3)

        # 5. After close(), further feeds and late futures NEVER fire callbacks
        events_before_close = len(events)
        session.close()
        session.feed(_tone(0.5, amp=0.12).astype("<f4").tobytes())
        session.mark_tail_dirty()
        self.assertEqual(len(events), events_before_close)

        # 6. Running async future completing after close() must NOT fire on_text or on_quiet
        deferred: list[Future] = []
        late_events: list[str] = []

        def submit_async(_pcm: bytes, _final: bool) -> Future:
            f: Future = Future()
            deferred.append(f)
            return f

        s2 = live_asr.LiveSession(
            submit_async,
            on_text=lambda _t, _n: late_events.append("text"),
            on_quiet=lambda _t, _n: late_events.append("quiet"),
            on_resume=lambda: late_events.append("resume"),
        )
        for off in range(0, len(raw1), 6400):
            s2.feed(raw1[off : off + 6400])
        self.assertEqual(len(deferred), 1)
        # Transition future to RUNNING so close() cannot cancel it, then complete after close()
        self.assertTrue(deferred[0].set_running_or_notify_cancel())
        s2.close()
        deferred[0].set_result(("晚到的文本。", 5.0))
        self.assertEqual(late_events, [])

        # 7. Cross-thread race regression (H-1): resume arriving while _job_done waits to emit
        #    MUST suppress the stale quiet (never emitting resume -> quiet in inverted order).
        race_events: list[str] = []
        race_futures: list[Future] = []

        def submit_race(_pcm: bytes, _final: bool) -> Future:
            f: Future = Future()
            race_futures.append(f)
            return f

        s3 = live_asr.LiveSession(
            submit_race,
            on_text=lambda _t, _n: race_events.append("text"),
            on_quiet=lambda _t, _n: race_events.append("quiet"),
            on_resume=lambda: race_events.append("resume"),
        )
        for off in range(0, len(raw1), 6400):
            s3.feed(raw1[off : off + 6400])
        self.assertEqual(len(race_futures), 1)
        self.assertTrue(race_futures[0].set_running_or_notify_cancel())

        # Hold _emit_lock on main thread while worker completes _job_done (capturing quiet_epoch=0,
        # then blocking on _emit_lock), then feed speech resumption (incrementing quiet_epoch=1)
        # before releasing _emit_lock -> stale quiet MUST be dropped cleanly!
        worker_ready = threading.Event()

        def _complete_in_worker() -> None:
            worker_ready.set()
            race_futures[0].set_result(("竞态片段。", 4.0))

        with s3._emit_lock:
            t = threading.Thread(target=_complete_in_worker)
            t.start()
            self.assertTrue(worker_ready.wait(timeout=2.0))
            # Wait until _job_done updated _quiet_pause_end and reached _emit_lock
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline:
                with s3._lock:
                    if s3._quiet_pause_end is not None:
                        break
                time.sleep(0.005)
            # Simulate speech resumption updating state under _lock before quiet was dispatched
            with s3._lock:
                self.assertIsNotNone(s3._quiet_pause_end)
                s3._in_pause = False
                s3._quiet_pause_end = None
                s3._quiet_epoch += 1
        t.join(timeout=2.0)
        self.assertFalse(t.is_alive())
        self.assertNotIn("quiet", race_events)
        s3.close()


class _RecordingFakeModel:
    def __init__(self, path: str, on_run=None) -> None:
        self.path = path
        self.device = "FakeCUDA"
        self.arch = "qwen3_asr"
        self.closed = False
        self.calls: list[tuple[int, dict[str, object]]] = []
        self._on_run = on_run

    def supports(self, cap: str) -> bool:
        return cap in {"context_prompt", "vocabulary"}

    def session(self):
        model = self

        class _Sess:
            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return None

            def run(self, pcm: np.ndarray, **kwargs):
                model.calls.append((len(pcm), dict(kwargs)))
                if model._on_run is not None:
                    text = model._on_run(pcm, kwargs)
                else:
                    vocab = kwargs.get("vocabulary") or []
                    text = f"测试一下这个功能里的 {', '.join(vocab)} 效果。" if vocab else f"字{len(model.calls)}。"

                class _Res:
                    def __init__(self, t: str) -> None:
                        self.text = t

                return _Res(text)

        return _Sess()

    def close(self) -> None:
        self.closed = True


class LiveServerIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.model_dir = Path(self._tmpdir.name)
        self.model_a = self.model_dir / "Qwen3-ASR-1.7B-Q8_0.gguf"
        self.model_a.write_bytes(b"fake-qwen3")

    def tearDown(self) -> None:
        server._close_all_live_sessions()
        self._tmpdir.cleanup()

    @staticmethod
    def _free_port() -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            return int(s.getsockname()[1])

    @staticmethod
    def _http(
        port: int,
        method: str,
        path: str,
        body: bytes = b"",
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, object], dict[str, str]]:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10.0)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, json.loads(raw.decode("utf-8")), hdrs
        finally:
            conn.close()

    def test_priority_queue_urgent_preempts_live_and_unload_cancels_queued_live(self) -> None:
        order: list[str] = []
        job1_started = threading.Event()
        release_job1 = threading.Event()

        def on_run(pcm: np.ndarray, kwargs: dict[str, object]) -> str:
            del pcm
            tag = str(kwargs.get("prompt") or "")
            order.append(tag)
            if tag == "job1":
                job1_started.set()
                self.assertTrue(release_job1.wait(timeout=5.0))
            return tag

        mgr = server.ModelManager(idle_unload_seconds=300)
        pcm = _tone(0.5, amp=0.15)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=lambda p, backend="auto": _RecordingFakeModel(p, on_run)),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            try:
                f1 = mgr.submit_transcribe(self.model_a, pcm, "zh", "job1", urgent=False)
                self.assertTrue(job1_started.wait(timeout=3.0))

                # Queue live job2, then urgent job3 -> job3 MUST preempt job2!
                f2 = mgr.submit_transcribe(self.model_a, pcm, "zh", "live2", urgent=False)
                f3 = mgr.submit_transcribe(self.model_a, pcm, "zh", "urgent3", urgent=True)
                release_job1.set()

                self.assertEqual(f1.result(timeout=3.0)[0], "job1")
                self.assertEqual(f3.result(timeout=3.0)[0], "urgent3")
                self.assertEqual(f2.result(timeout=3.0)[0], "live2")
                self.assertEqual(order, ["job1", "urgent3", "live2"])

                # Now verify unload() cancels queued live jobs BEFORE acquiring _lock
                order.clear()
                job1_started.clear()
                release_job1.clear()
                fa = mgr.submit_transcribe(self.model_a, pcm, "zh", "job1", urgent=False)
                self.assertTrue(job1_started.wait(timeout=3.0))
                fb_live = mgr.submit_transcribe(self.model_a, pcm, "zh", "live_cancelled", urgent=False)

                unload_box: list[bool] = []
                t_unload = threading.Thread(target=lambda: unload_box.append(mgr.unload(reason="test")))
                t_unload.start()
                time.sleep(0.05)
                self.assertTrue(fb_live.cancelled(), "unload() must cancel queued live jobs before acquiring _lock")
                release_job1.set()
                fa.result(timeout=3.0)
                t_unload.join(timeout=3.0)
                self.assertEqual(unload_box, [True])
                self.assertEqual(order, ["job1"])
            finally:
                mgr.stop()

    def test_health_advertises_live_ws_false_when_websockets_absent(self) -> None:
        mgr = server.ModelManager(idle_unload_seconds=300)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            st_on = mgr.status()
            self.assertTrue(st_on["capabilities"]["live_ws"])  # type: ignore[index]

            with mock.patch.object(server.importlib.util, "find_spec", return_value=None):
                st_off = mgr.status()
                self.assertFalse(st_off["capabilities"]["live_ws"])  # type: ignore[index]
                self.assertEqual(st_off["capabilities"]["live_audio_format"], "f32le_16k_mono")  # type: ignore[index]

    def test_websocket_live_e2e_security_hints_fallback_and_cancel(self) -> None:
        import websockets

        created: list[_RecordingFakeModel] = []

        def fake_ctor(path: str, backend: str = "auto") -> _RecordingFakeModel:
            del backend
            m = _RecordingFakeModel(path)
            created.append(m)
            return m

        test_mgr = server.ModelManager(idle_unload_seconds=300)
        port = self._free_port()
        config = uvicorn.Config(server.app, host="127.0.0.1", port=port, log_level="warning")
        uvi = uvicorn.Server(config)
        uvi.install_signal_handlers = lambda: None  # type: ignore[method-assign]

        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server, "DEFAULT_MODEL", self.model_a.name),
            mock.patch.object(server, "manager", test_mgr),
            mock.patch.object(server, "MAX_LIVE_SESSIONS", 2),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=fake_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            srv_thread = threading.Thread(target=uvi.run, daemon=True)
            srv_thread.start()
            try:
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    try:
                        code, health, _ = self._http(port, "GET", "/health")
                        if code == 200:
                            self.assertTrue(health["capabilities"]["live_ws"])  # type: ignore[index]
                            break
                    except OSError:
                        time.sleep(0.02)

                ws_url = f"ws://127.0.0.1:{port}/v1/live"

                async def _scenario() -> None:
                    # 1. Browser Origin header MUST be rejected (CSWSH guard)
                    with self.assertRaises(Exception):
                        async with websockets.connect(
                            ws_url,
                            additional_headers={"Origin": "https://evil.example"},
                        ):
                            pass

                    # 2. Non-finite (<f4> NaN) binary frame MUST close with 1003 and evict session
                    async with websockets.connect(ws_url) as ws_nan:
                        await ws_nan.send(json.dumps({
                            "type": "start",
                            "session": "sess-nan",
                            "format": "f32le",
                            "sample_rate": 16000,
                            "channels": 1,
                            "model": "qwen3-asr-1.7b",
                            "language": "zh",
                        }))
                        bad = np.array([0.1, float("nan"), 0.2, 0.3], dtype="<f4").tobytes()
                        await ws_nan.send(bad)
                        with self.assertRaises(websockets.exceptions.ConnectionClosed) as ctx:
                            await ws_nan.recv()
                        self.assertEqual(ctx.exception.rcvd.code, 1003)  # type: ignore[union-attr]
                    self.assertNotIn("sess-nan", server._LIVE_SESSIONS)

                    # 3. Happy path: stream 1.2s speech + 0.45s pause -> preview -> hints -> stop -> stopped ACK -> HTTP finalize
                    clip = np.concatenate([
                        _noise(0.3, rms=0.0003),
                        _tone(1.2, amp=0.12),
                        _noise(0.45, rms=0.0003),
                    ])
                    clip_bytes = clip.astype("<f4").tobytes()

                    async with websockets.connect(ws_url) as ws:
                        await ws.send(json.dumps({
                            "type": "start",
                            "session": "sess-ok",
                            "format": "f32le",
                            "sample_rate": 16000,
                            "channels": 1,
                            "model": "qwen3-asr-1.7b",
                            "language": "zh",
                            "vocabulary": ["Whispering"],
                        }))
                        for off in range(0, len(clip_bytes), 6400):
                            await ws.send(clip_bytes[off : off + 6400])

                        # Wait for pause preview + quiet frame
                        msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                        self.assertEqual(msg["type"], "text")
                        self.assertIn("Whispering", msg["text"])
                        q1 = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                        self.assertEqual(q1["type"], "quiet")
                        self.assertEqual(q1["text"], msg["text"])
                        self.assertEqual(q1["pieces"], 1)

                        # Send mid-recording OCR hints -> invalidates active quiet (resume) & re-decodes with enriched vocab
                        await ws.send(json.dumps({
                            "type": "hints",
                            "vocabulary": ["Whispering", "DeepSeek"],
                        }))
                        r1 = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                        self.assertEqual(r1, {"type": "resume"})
                        msg2 = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                        self.assertEqual(msg2["type"], "text")
                        self.assertIn("DeepSeek", msg2["text"])
                        q2 = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                        self.assertEqual(q2["type"], "quiet")
                        self.assertEqual(q2["text"], msg2["text"])

                        # Stop handshake -> stopped ACK
                        await ws.send(json.dumps({"type": "stop"}))
                        stopped = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                        self.assertEqual(stopped, {"type": "stopped", "bytes": len(clip_bytes)})

                    # WS is now closed, but session stays alive in AWAITING_FINALIZE!
                    self.assertIn("sess-ok", server._LIVE_SESSIONS)
                    calls_before_post = len(created[-1].calls)

                    # Upload canonical WAV WITH extra odd-length JUNK chunk to prove non-44B chunk parsing
                    wav_ok = _make_f32_wav(clip, extra_before=[(b"JUNK", b"abc")])
                    body, ct = _build_multipart(
                        {
                            "model": "qwen3-asr-1.7b",
                            "language": "zh",
                            "vocabulary": json.dumps(["Whispering", "DeepSeek"]),
                            "live_session": "sess-ok",
                        },
                        wav_ok,
                    )
                    code, data, hdrs = self._http(
                        port, "POST", "/v1/audio/transcriptions", body=body, headers={"Content-Type": ct}
                    )
                    self.assertEqual(code, 200)
                    self.assertEqual(hdrs.get("x-asr-live-used"), "1")
                    self.assertEqual(hdrs.get("x-asr-live-tail-reused"), "1")
                    self.assertIn("DeepSeek", str(data["text"]))
                    # Zero extra GPU inference on finalize!
                    self.assertEqual(len(created[-1].calls), calls_before_post)

                    # 4. Cancel path immediately evicts session -> HTTP POST falls back transparently
                    async with websockets.connect(ws_url) as ws_cancel:
                        await ws_cancel.send(json.dumps({
                            "type": "start",
                            "session": "sess-cancel",
                            "format": "f32le",
                            "sample_rate": 16000,
                            "channels": 1,
                            "model": "qwen3-asr-1.7b",
                            "language": "zh",
                        }))
                        await ws_cancel.send(clip_bytes[:6400])
                        await ws_cancel.send(json.dumps({"type": "cancel"}))
                        await asyncio.sleep(0.05)
                    self.assertNotIn("sess-cancel", server._LIVE_SESSIONS)

                    body_fb, ct_fb = _build_multipart(
                        {"model": "qwen3-asr-1.7b", "language": "zh", "live_session": "sess-cancel"},
                        wav_ok,
                    )
                    code_fb, data_fb, hdrs_fb = self._http(
                        port, "POST", "/v1/audio/transcriptions", body=body_fb, headers={"Content-Type": ct_fb}
                    )
                    self.assertEqual(code_fb, 200)
                    self.assertEqual(hdrs_fb.get("x-asr-live-used"), "0")
                    self.assertTrue(bool(data_fb["text"]))

                    # 5. MAX_LIVE_SESSIONS (patched to 2) rejects 3rd concurrent connection with 1013
                    async with websockets.connect(ws_url) as w1, websockets.connect(ws_url) as w2:
                        for i, w in enumerate((w1, w2)):
                            await w.send(json.dumps({
                                "type": "start",
                                "session": f"cap-{i}",
                                "format": "f32le",
                                "sample_rate": 16000,
                                "channels": 1,
                                "model": "qwen3-asr-1.7b",
                            }))
                        await asyncio.sleep(0.05)
                        with self.assertRaises(Exception):
                            async with websockets.connect(ws_url) as w3:
                                await w3.recv()

                    # 6. Stale AWAITING_FINALIZE TTL reaper evicts expired session
                    async with websockets.connect(ws_url) as ws_ttl:
                        await ws_ttl.send(json.dumps({
                            "type": "start",
                            "session": "sess-ttl",
                            "format": "f32le",
                            "sample_rate": 16000,
                            "channels": 1,
                            "model": "qwen3-asr-1.7b",
                        }))
                        await ws_ttl.send(json.dumps({"type": "stop"}))
                        await asyncio.wait_for(ws_ttl.recv(), timeout=3.0)
                    self.assertIn("sess-ttl", server._LIVE_SESSIONS)
                    server._LIVE_SESSIONS["sess-ttl"].stopped_at = time.monotonic() - 100.0
                    reaped = server._reap_expired_live_sessions(ttl_sec=30.0)
                    self.assertEqual(reaped, 1)
                    self.assertNotIn("sess-ttl", server._LIVE_SESSIONS)

                    # 7. Late-vocab divergence on HTTP POST preserves committed pieces and re-decodes ONLY tail
                    long_clip = np.concatenate([
                        _noise(0.3, rms=0.0003),
                        _tone(12.5, amp=0.12),
                        _noise(0.65, rms=0.0003),
                        _tone(1.6, amp=0.12),
                        _noise(0.45, rms=0.0003),
                    ])
                    long_bytes = long_clip.astype("<f4").tobytes()
                    async with websockets.connect(ws_url) as ws_late:
                        await ws_late.send(json.dumps({
                            "type": "start",
                            "session": "sess-late-vocab",
                            "format": "f32le",
                            "sample_rate": 16000,
                            "channels": 1,
                            "model": "qwen3-asr-1.7b",
                            "language": "zh",
                            "vocabulary": ["Whispering"],
                        }))
                        for off in range(0, len(long_bytes), 6400):
                            await ws_late.send(long_bytes[off : off + 6400])
                        # Receive committed piece 1 preview + piece 2 preview
                        p_msg = json.loads(await asyncio.wait_for(ws_late.recv(), timeout=5.0))
                        self.assertEqual(p_msg["type"], "text")
                        await ws_late.send(json.dumps({"type": "stop"}))
                        # Drain any second text message before stopped ACK
                        while True:
                            frame = json.loads(await asyncio.wait_for(ws_late.recv(), timeout=5.0))
                            if frame.get("type") == "stopped":
                                self.assertEqual(frame["bytes"], len(long_bytes))
                                break

                    calls_before_late_post = len(created[-1].calls)
                    wav_long = _make_f32_wav(long_clip)
                    body_lv, ct_lv = _build_multipart(
                        {
                            "model": "qwen3-asr-1.7b",
                            "language": "zh",
                            "vocabulary": json.dumps(["Whispering", "LateOcrTerm"]),
                            "live_session": "sess-late-vocab",
                        },
                        wav_long,
                    )
                    code_lv, data_lv, hdrs_lv = self._http(
                        port, "POST", "/v1/audio/transcriptions", body=body_lv, headers={"Content-Type": ct_lv}
                    )
                    self.assertEqual(code_lv, 200)
                    self.assertEqual(hdrs_lv.get("x-asr-live-used"), "1")
                    self.assertEqual(hdrs_lv.get("x-asr-live-pieces"), "2")
                    self.assertEqual(hdrs_lv.get("x-asr-live-tail-reused"), "0")
                    self.assertEqual(len(created[-1].calls), calls_before_late_post + 1)
                    # Only the ~2s tail (not the 12.5s committed piece) was re-decoded with LateOcrTerm
                    redecoded_samples, redecoded_kwargs = created[-1].calls[-1]
                    self.assertLess(redecoded_samples, len(long_clip) // 2)
                    self.assertIn("LateOcrTerm", redecoded_kwargs.get("vocabulary") or [])
                    self.assertIn("LateOcrTerm", str(data_lv["text"]))

                    # 8. Live speech -> pause (quiet) -> click (ignored) -> resume speech (resume) -> pause (quiet)
                    seg_a = np.concatenate([
                        _noise(0.3, rms=0.0003),
                        _tone(1.0, amp=0.12),
                        _noise(0.45, rms=0.0003),
                    ]).astype("<f4").tobytes()
                    click_only = np.concatenate([
                        _tone(0.04, amp=0.15, freq_hz=1200.0),
                        _noise(0.25, rms=0.0003),
                    ]).astype("<f4").tobytes()
                    seg_b = np.concatenate([
                        _tone(0.8, amp=0.12),
                        _noise(0.45, rms=0.0003),
                    ]).astype("<f4").tobytes()

                    async with websockets.connect(ws_url) as ws_spec:
                        await ws_spec.send(json.dumps({
                            "type": "start",
                            "session": "sess-quiet-resume",
                            "format": "f32le",
                            "sample_rate": 16000,
                            "channels": 1,
                            "model": "qwen3-asr-1.7b",
                            "language": "zh",
                        }))
                        for off in range(0, len(seg_a), 6400):
                            await ws_spec.send(seg_a[off : off + 6400])
                        f_t1 = json.loads(await asyncio.wait_for(ws_spec.recv(), timeout=5.0))
                        f_q1 = json.loads(await asyncio.wait_for(ws_spec.recv(), timeout=5.0))
                        self.assertEqual(f_t1["type"], "text")
                        self.assertEqual(f_q1["type"], "quiet")

                        # Short click must NOT emit resume
                        await ws_spec.send(click_only)
                        with self.assertRaises(asyncio.TimeoutError):
                            await asyncio.wait_for(ws_spec.recv(), timeout=0.15)

                        # Sustained speech resumes -> emits resume, then second pause -> text + quiet
                        for off in range(0, len(seg_b), 6400):
                            await ws_spec.send(seg_b[off : off + 6400])
                        f_res = json.loads(await asyncio.wait_for(ws_spec.recv(), timeout=5.0))
                        self.assertEqual(f_res, {"type": "resume"})
                        f_t2 = json.loads(await asyncio.wait_for(ws_spec.recv(), timeout=5.0))
                        f_q2 = json.loads(await asyncio.wait_for(ws_spec.recv(), timeout=5.0))
                        self.assertEqual(f_t2["type"], "text")
                        self.assertEqual(f_q2["type"], "quiet")

                        await ws_spec.send(json.dumps({"type": "cancel"}))

                asyncio.run(_scenario())
            finally:
                uvi.should_exit = True
                srv_thread.join(timeout=5.0)

    def test_live_ws_serializes_concurrent_preview_and_stop_sends(self) -> None:
        """Verify _sender() is the sole ws.send_json writer so preview text + stop never overlap (#44 MF-7)."""
        import websockets
        from starlette.websockets import WebSocket

        in_flight = 0
        max_concurrent = 0
        sent_types: list[str] = []
        orig_send_json = WebSocket.send_json

        async def _tracked_send_json(ws_self, data, mode="text"):
            nonlocal in_flight, max_concurrent
            in_flight += 1
            if in_flight > max_concurrent:
                max_concurrent = in_flight
            sent_types.append(str(data.get("type")))
            try:
                # Yield inside send_json to expose any concurrent writer race.
                await asyncio.sleep(0.03)
                return await orig_send_json(ws_self, data, mode=mode)
            finally:
                in_flight -= 1

        test_mgr = server.ModelManager(idle_unload_seconds=300)
        port = self._free_port()
        config = uvicorn.Config(server.app, host="127.0.0.1", port=port, log_level="warning")
        uvi = uvicorn.Server(config)
        uvi.install_signal_handlers = lambda: None  # type: ignore[method-assign]

        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server, "DEFAULT_MODEL", self.model_a.name),
            mock.patch.object(server, "manager", test_mgr),
            mock.patch.object(WebSocket, "send_json", _tracked_send_json),
            mock.patch.object(
                server.transcribe_cpp,
                "Model",
                side_effect=lambda p, backend="auto": _RecordingFakeModel(p),
            ),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            srv_thread = threading.Thread(target=uvi.run, daemon=True)
            srv_thread.start()
            try:
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    try:
                        code, _, _ = self._http(port, "GET", "/health")
                        if code == 200:
                            break
                    except OSError:
                        time.sleep(0.02)

                ws_url = f"ws://127.0.0.1:{port}/v1/live"
                clip = np.concatenate([
                    _noise(0.3, rms=0.0003),
                    _tone(1.2, amp=0.12),
                    _noise(0.45, rms=0.0003),
                ])
                clip_bytes = clip.astype("<f4").tobytes()

                async def _race_stop_with_preview() -> list[dict[str, object]]:
                    received: list[dict[str, object]] = []
                    async with websockets.connect(ws_url) as ws:
                        await ws.send(json.dumps({
                            "type": "start",
                            "session": "sess-serial",
                            "format": "f32le",
                            "sample_rate": 16000,
                            "channels": 1,
                            "model": "qwen3-asr-1.7b",
                            "language": "zh",
                        }))
                        for off in range(0, len(clip_bytes), 6400):
                            await ws.send(clip_bytes[off : off + 6400])
                        # Immediately send `stop` without waiting for preview, forcing text + stopped onto outbox together.
                        await ws.send(json.dumps({"type": "stop"}))
                        while True:
                            frame = json.loads(await asyncio.wait_for(ws.recv(), timeout=5.0))
                            received.append(frame)
                            if frame.get("type") == "stopped":
                                break
                    return received

                frames = asyncio.run(_race_stop_with_preview())
                self.assertEqual(max_concurrent, 1, "ws.send_json must never run concurrently")
                self.assertEqual(frames[-1]["type"], "stopped")
                self.assertEqual(frames[-1]["bytes"], len(clip_bytes))
                self.assertIn("stopped", sent_types)
            finally:
                uvi.should_exit = True
                srv_thread.join(timeout=5.0)

    def test_vocab_echo_guard_suppresses_hallucination_and_preserves_real_speech(self) -> None:
        vocab5 = ["Agent", "LLM", "热词库", "logo", "QQ"]
        pcm = _tone(0.8, amp=0.12)

        scenarios = [
            # 1) Pure noise echoing 5-term vocabulary verbatim; bare re-run returns '嗯。' -> suppressed
            ("echo_5_terms", vocab5, "Agent LLM 热词库 logo QQ", "嗯。", "", 2),
            # 2) Pure noise echoing 1-term vocabulary; bare re-run returns '' -> suppressed
            ("echo_1_term", ["热词库"], "热词库。", "", "", 2),
            # 3) Real speech legitimately saying a hotword; bare re-run hears homophone -> preserved
            ("real_hotword_spoken", ["热词库"], "热词库。", "热池库。", "热词库。", 2),
            # 4) Speech with leaked vocab suffix; bare re-run returns clean sentence -> suffix stripped
            ("suffix_leak", vocab5, "今天测试一下 Agent LLM 热词库 logo QQ", "今天测试一下。", "今天测试一下。", 2),
            # 5) Normal speech not echoing vocabulary -> ZERO extra bare inference calls
            ("normal_speech", vocab5, "测试一下今天的天气怎么样。", "UNUSED", "测试一下今天的天气怎么样。", 1),
        ]

        for name, vocab, with_vocab_out, bare_out, expected, expected_calls in scenarios:
            with self.subTest(scenario=name):
                seen_calls: list[dict[str, object]] = []

                def on_run(_pcm: np.ndarray, kwargs: dict[str, object], wv=with_vocab_out, bo=bare_out) -> str:
                    seen_calls.append(dict(kwargs))
                    return wv if kwargs.get("vocabulary") else bo

                mgr = server.ModelManager(idle_unload_seconds=300)
                with (
                    mock.patch.object(server, "MODEL_DIR", self.model_dir),
                    mock.patch.object(
                        server.transcribe_cpp,
                        "Model",
                        side_effect=lambda p, backend="auto", fn=on_run: _RecordingFakeModel(p, fn),
                    ),
                    mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
                ):
                    try:
                        text, _ms, _lang, _retried = mgr.transcribe(
                            self.model_a, pcm, "zh", None, vocab
                        )
                        self.assertEqual(text, expected)
                        self.assertEqual(len(seen_calls), expected_calls)
                    finally:
                        mgr.stop()


if __name__ == "__main__":
    unittest.main(verbosity=2)
