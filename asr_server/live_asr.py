"""Pause-based live speech recognition engine (model-agnostic, Float32 native).

The client streams 16 kHz mono 32-bit IEEE Float (`<f4`) PCM over a loopback WebSocket.
At every natural pause (>= PAUSE_SEC) the uncommitted audio since the last committed piece
(the "tail") is recognized in the background so the floating overlay can preview it and only
the short trailing audio remains when recording stops.

A tail is committed once it is long enough and speech resumes after a real pause, and is never
re-decoded again. The final HTTP upload still sends the full canonical `.wav`. `finalize()`
reuses committed pieces (and the tail when safe) only if the uploaded WAV's raw pre-HPF `<f4`
data begins with the exact streamed bytes; on any mismatch it returns None so the caller
transparently transcribes the full WAV with zero lost words.

Pure stdlib + NumPy (zero I/O, zero FastAPI, zero model imports) so every DSP path and timing
threshold can be unit-tested and replayed deterministically offline.
"""

from __future__ import annotations

import bisect
import math
import os
import re
import threading
from concurrent.futures import Future
from dataclasses import dataclass, field
from typing import Callable

import numpy as np

RATE = 16000
SAMPLE_BYTES = 4  # 32-bit IEEE Float (<f4)
FRAME = 320  # 20 ms energy analysis frame
STEP = 640  # 40 ms pause state-machine cadence

PAUSE_SEC = float(os.environ.get("LIVE_PAUSE_SEC", "0.3"))
COMMIT_MIN_SEC = float(os.environ.get("LIVE_COMMIT_MIN_SEC", "12"))
COMMIT_PAUSE_SEC = float(os.environ.get("LIVE_COMMIT_PAUSE_SEC", "0.5"))
COMMIT_FORCE_SEC = float(os.environ.get("LIVE_COMMIT_FORCE_SEC", "24"))
SENTENCE_PAUSE_SEC = float(os.environ.get("LIVE_SENTENCE_PAUSE_SEC", "1.0"))
NEW_SPEECH_FRAMES = 5  # 100 ms of speech frames required to confirm resumption
CLEAR_DB = float(os.environ.get("LIVE_CLEAR_DB", "18.0"))
MAX_SESSION_SEC = int(os.environ.get("LIVE_MAX_SESSION_SEC", "1800"))

_SQRT_HALF = math.sqrt(0.5)

# Precomputed causal 2nd-order Butterworth 80 Hz high-pass impulse response at 16 kHz
# (matches ffmpeg `highpass=f=80` default poles=2, Q=1/sqrt(2) to ~1e-6).
HP_IR_LEN = 1024
HP_NFFT = 4096
HP_BLOCK = HP_NFFT - HP_IR_LEN + 1  # 3073
HP_OVERLAP = HP_IR_LEN - 1  # 1023


def _build_hp_80hz_16k_fft() -> np.ndarray:
    w0 = 2.0 * math.pi * 80.0 / float(RATE)
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * _SQRT_HALF)
    a0 = 1.0 + alpha
    b0 = ((1.0 + cos_w0) * 0.5) / a0
    b1 = (-(1.0 + cos_w0)) / a0
    b2 = ((1.0 + cos_w0) * 0.5) / a0
    a1 = (-2.0 * cos_w0) / a0
    a2 = (1.0 - alpha) / a0

    h = np.zeros(HP_IR_LEN, dtype=np.float64)
    y1 = y2 = x1 = x2 = 0.0
    for n in range(HP_IR_LEN):
        x0 = 1.0 if n == 0 else 0.0
        y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        h[n] = y0
        x2, x1 = x1, x0
        y2, y1 = y1, y0
    return np.fft.rfft(h, HP_NFFT)


HP_80HZ_16K_FFT = _build_hp_80hz_16k_fft()


def apply_highpass_80hz_16k(pcm: np.ndarray) -> np.ndarray:
    """Offline overlap-add 80 Hz Butterworth high-pass filter at 16 kHz."""
    n = len(pcm)
    if n == 0:
        return np.ascontiguousarray(pcm, dtype=np.float32)
    if n <= HP_BLOCK:
        y = np.fft.irfft(np.fft.rfft(pcm, HP_NFFT) * HP_80HZ_16K_FFT, HP_NFFT)[:n]
        return np.ascontiguousarray(y, dtype=np.float32)

    n_blocks = (n + HP_BLOCK - 1) // HP_BLOCK
    pad_len = n_blocks * HP_BLOCK - n
    blocks = np.pad(pcm, (0, pad_len), mode="constant").reshape(n_blocks, HP_BLOCK)
    conv = np.fft.irfft(np.fft.rfft(blocks, HP_NFFT, axis=1) * HP_80HZ_16K_FFT, HP_NFFT, axis=1)
    main = conv[:, :HP_BLOCK]
    main[1:, :HP_OVERLAP] += conv[:-1, HP_BLOCK:]
    return np.ascontiguousarray(main, dtype=np.float32).ravel()[:n]


class PauseDetector:
    """Energy-based speech/silence tracking with an adaptive noise floor on 16 kHz Float32 audio.

    Runs stateful overlap-add 80 Hz HPF on a separate energy buffer (when `enable_hpf=True`)
    so DC offsets and 50/60 Hz mic hum never raise the noise floor or break pause detection on
    quiet `-44` to `-48 dBFS` Windows microphones. Positions are in samples.
    """

    MARGIN_DB = 6.0
    MIN_SPEECH_DB = -64.0
    ONSET_FRAMES = 2

    def __init__(self, *, enable_hpf: bool = True, clear_db: float | None = None) -> None:
        self.position = 0
        self.last_speech_end = 0
        self.speech_started = False
        self._enable_hpf = enable_hpf
        self._clear_db = CLEAR_DB if clear_db is None else float(clear_db)
        self._hp_overlap = np.zeros(HP_OVERLAP, dtype=np.float64)
        self._rest = np.zeros(0, dtype=np.float32)
        self._recent: list[float] = []
        self._floor = -70.0
        self._run = 0
        self._sounds: list[int] = []

    @property
    def silence(self) -> float:
        """Seconds since the last speech frame."""
        return (self.position - self.last_speech_end) / RATE

    @property
    def is_clear(self) -> bool:
        """Whether active speech SNR is high enough to trust silence-after-tail without re-decoding."""
        return bool(self._recent) and (float(np.percentile(self._recent, 90)) - self._floor) >= self._clear_db

    def spoke_since(self, position: int) -> bool:
        """Whether there was sustained speech after `position` (filters out <100 ms clicks/breaths)."""
        return (len(self._sounds) - bisect.bisect_right(self._sounds, position)) >= NEW_SPEECH_FRAMES

    def _filter_hpf_stream(self, x: np.ndarray) -> np.ndarray:
        """Stateful vectorized NumPy overlap-add 80 Hz HPF matching `apply_highpass_80hz_16k`."""
        out = np.empty(x.size, dtype=np.float32)
        pos = 0
        while pos < x.size:
            blk = x[pos : pos + HP_BLOCK]
            n = blk.size
            conv = np.fft.irfft(np.fft.rfft(blk, HP_NFFT) * HP_80HZ_16K_FFT, HP_NFFT)
            y = conv[:n].copy()
            ov = min(n, HP_OVERLAP)
            y[:ov] += self._hp_overlap[:ov]
            next_ov = np.zeros(HP_OVERLAP, dtype=np.float64)
            if n < HP_OVERLAP:
                next_ov[: HP_OVERLAP - n] = self._hp_overlap[n:]
            next_ov += conv[n : n + HP_OVERLAP]
            self._hp_overlap = next_ov
            out[pos : pos + n] = y.astype(np.float32, copy=False)
            pos += n
        return out

    def feed(self, pcm: np.ndarray) -> None:
        if pcm.size == 0:
            return
        samples = np.asarray(pcm, dtype=np.float32)
        if not np.isfinite(samples).all():
            samples = np.nan_to_num(samples, nan=0.0, posinf=1.0, neginf=-1.0)
        if self._enable_hpf:
            samples = self._filter_hpf_stream(samples)

        data = np.concatenate([self._rest, samples]) if self._rest.size else samples
        count = data.size // FRAME
        self._rest = data[count * FRAME :].copy()
        if not count:
            return
        frames = data[: count * FRAME].reshape(count, FRAME).astype(np.float64, copy=False)
        dbs = 10.0 * np.log10(np.mean(frames * frames, axis=1) + 1e-12)
        for db in dbs:
            self._frame(float(db))

    def _frame(self, db: float) -> None:
        self.position += FRAME
        self._recent.append(db)
        if len(self._recent) > 400:
            del self._recent[:100]
        if len(self._recent) % 10 == 0:
            self._floor = float(np.percentile(self._recent, 10))
        if db <= max(min(self._floor + self.MARGIN_DB, -30.0), self.MIN_SPEECH_DB):
            self._run = 0
            return
        self._sounds.append(self.position)
        self._run += 1
        if self._run >= self.ONSET_FRAMES:
            self.speech_started = True
            self.last_speech_end = self.position


@dataclass
class Piece:
    start: int
    end: int
    text: str
    asr_ms: float = 0.0
    pause: float = 0.0  # seconds of silence after it, known once speech resumes


@dataclass
class LiveResult:
    text: str
    pieces: int
    tail_reused: bool  # True when nothing was left to decode after recording stopped
    background_ms: float  # recognition done while the user was still talking
    audio_ms: int


_CJK_END_RE = re.compile(r"[\u3400-\u9fff][。.]$")
_ASCII_NO_SPACE_BEFORE = frozenset(",.!?;:)]}")
_ASCII_NO_SPACE_AFTER = frozenset("([{")
_CJK_NO_SPACE_BEFORE = frozenset("，。！？；：、）》」】”’")
_CJK_NO_SPACE_AFTER = frozenset("，。！？；：、（《「【“‘")


def _needs_space_between(left: str, right: str) -> bool:
    if not left or not right:
        return False
    prev_ch = left[-1]
    next_ch = right[0]
    if prev_ch.isspace() or next_ch.isspace():
        return False
    prev_ascii = prev_ch.isascii()
    next_ascii = next_ch.isascii()
    if prev_ascii and next_ascii:
        return prev_ch not in _ASCII_NO_SPACE_AFTER and next_ch not in _ASCII_NO_SPACE_BEFORE
    if prev_ascii and not next_ascii:
        return prev_ch not in _ASCII_NO_SPACE_AFTER and next_ch not in _CJK_NO_SPACE_BEFORE
    if not prev_ascii and next_ascii:
        return prev_ch not in _CJK_NO_SPACE_AFTER and next_ch not in _ASCII_NO_SPACE_BEFORE
    return False


def join_pieces(pieces: list[Piece]) -> str:
    """Join recognized pieces with CJK/EN punctuation & spacing normalization."""
    out = ""
    for index, piece in enumerate(pieces):
        text = piece.text.strip()
        if not text:
            continue
        if index < len(pieces) - 1 and piece.pause < SENTENCE_PAUSE_SEC and _CJK_END_RE.search(text):
            text = text[:-1] + "，"
        if _needs_space_between(out, text):
            out += " "
        out += text
    return out


@dataclass
class _Job:
    start: int
    end: int
    future: Future = field(default_factory=Future)


class LiveSession:
    """One recording's pause-based live recognition state machine.

    `feed`, `mark_tail_dirty`, `close`, `finalize`, and job completion callbacks can run on
    different threads; `self._lock` (RLock) guards all mutable state.

    `submit_asr(pcm_f32_bytes, final)` returns a `Future[(text, asr_ms)]`; non-final (`final=False`)
    jobs must be cancellable while queued.
    """

    def __init__(
        self,
        submit_asr: Callable[[bytes, bool], Future],
        *,
        on_text: Callable[[str, int], None] = lambda _text, _pieces: None,
        on_quiet: Callable[[str, int], None] = lambda _text, _pieces: None,
        on_resume: Callable[[], None] = lambda: None,
        enable_hpf: bool = True,
        clear_db: float | None = None,
    ) -> None:
        self._submit = submit_asr
        self._on_text = on_text
        self._on_quiet = on_quiet
        self._on_resume = on_resume
        self._lock = threading.RLock()
        # Dedicated lock serializing outbound callback dispatch (`_emit_lock` -> `_lock` order strictly).
        # Prevents cross-thread inversion where `feed()`/`mark_tail_dirty()` emits `resume` before
        # a concurrently finishing `_job_done()` emits `quiet`, or emits callbacks after `close()`.
        self._emit_lock = threading.Lock()
        self._quiet_epoch = 0
        self._pcm = bytearray()
        self._fed_samples = 0
        self._detector = PauseDetector(enable_hpf=enable_hpf, clear_db=clear_db)
        self._pieces: list[Piece] = []
        self._tail: Piece | None = None
        self._tail_dirty = False
        self._job: _Job | None = None
        self._pause_end: int | None = None
        self._pause_start = 0
        self._pauses: dict[int, float] = {}
        self._in_pause = False
        self._quiet_pause_end: int | None = None
        self._closed = False
        self._limit_exceeded = False
        self.background_ms = 0.0

    @property
    def streamed_bytes(self) -> int:
        with self._lock:
            return len(self._pcm)

    @property
    def committed_count(self) -> int:
        with self._lock:
            return len(self._pieces)

    def feed(self, data: bytes) -> bool:
        """Append raw 16 kHz mono `<f4` PCM bytes. Returns False if session limit was exceeded."""
        if not data:
            return True
        max_bytes = MAX_SESSION_SEC * RATE * SAMPLE_BYTES
        should_emit_resume = False
        pending_job: tuple[_Job, Future] | None = None
        with self._lock:
            if self._closed or self._limit_exceeded:
                return not self._limit_exceeded
            if len(self._pcm) + len(data) > max_bytes:
                self._limit_exceeded = True
                return False
            self._pcm.extend(data)
            total_samples = len(self._pcm) // SAMPLE_BYTES
            if total_samples > self._fed_samples:
                raw_view = memoryview(self._pcm)[
                    self._fed_samples * SAMPLE_BYTES : total_samples * SAMPLE_BYTES
                ]
                try:
                    samples = np.frombuffer(raw_view, dtype="<f4").copy()
                finally:
                    raw_view.release()
                self._fed_samples = total_samples
                for offset in range(0, samples.size, STEP):
                    if self._advance(samples[offset : offset + STEP]):
                        should_emit_resume = True
            pending_job = self._start_job_locked()
        if should_emit_resume:
            with self._emit_lock:
                with self._lock:
                    still_open = not self._closed
                if still_open:
                    self._on_resume()
        if pending_job is not None:
            job, future = pending_job
            future.add_done_callback(lambda done: self._job_done(job, done))
        return True

    def mark_tail_dirty(self) -> None:
        """Invalidate any cached uncommitted tail when hints (vocabulary/prompt) update mid-recording."""
        should_emit_resume = False
        pending_job: tuple[_Job, Future] | None = None
        with self._lock:
            if self._closed:
                return
            self._tail_dirty = True
            self._tail = None
            if self._quiet_pause_end is not None:
                self._quiet_pause_end = None
                self._quiet_epoch += 1
                should_emit_resume = True
            if self._job is not None and self._job.future.cancel():
                self._job = None
            pending_job = self._start_job_locked()
        if should_emit_resume:
            with self._emit_lock:
                with self._lock:
                    still_open = not self._closed
                if still_open:
                    self._on_resume()
        if pending_job is not None:
            job, future = pending_job
            future.add_done_callback(lambda done: self._job_done(job, done))

    def _advance(self, samples: np.ndarray) -> bool:
        """Advance pause detector by one step. Returns True if speech resumed after an emitted quiet."""
        detector = self._detector
        detector.feed(samples)
        resumed_after_quiet = False
        if self._in_pause and self._pause_end is not None and detector.spoke_since(self._pause_end):
            self._in_pause = False
            self._pauses[self._pause_end] = (detector.last_speech_end - self._pause_start) / RATE
            self._commit()
            if self._quiet_pause_end is not None:
                self._quiet_pause_end = None
                self._quiet_epoch += 1
                resumed_after_quiet = True
        if not self._in_pause and detector.speech_started and detector.silence >= PAUSE_SEC:
            self._in_pause = True
            self._pause_start = detector.last_speech_end
            self._pause_end = detector.position
        return resumed_after_quiet

    def _start_job_locked(self) -> tuple[_Job, Future] | None:
        """Recognize the uncommitted tail up to the current pause (at most one live job at a time).

        Caller MUST attach `future.add_done_callback(...)` AFTER releasing `self._lock` so
        already-completed futures never fire external callbacks while holding the lock.
        """
        if self._closed or self._job is not None or not self._in_pause or self._pause_end is None:
            return None
        start = self._pieces[-1].end if self._pieces else 0
        end = self._pause_end
        if end <= start:
            return None
        # Never submit a speech-less trailing slice after a committed piece (prevents LLM-ASR
        # vocabulary prompt hallucinations on room noise/breaths between commits).
        if start > 0 and not self._detector.spoke_since(start):
            return None
        if not self._tail_dirty and self._tail is not None and self._tail.end == end:
            return None
        job = _Job(start, end)
        self._job = job
        self._tail_dirty = False
        pcm_slice = bytes(self._pcm[start * SAMPLE_BYTES : end * SAMPLE_BYTES])
        future = self._submit(pcm_slice, False)
        job.future = future
        return job, future

    def _job_done(self, job: _Job, done: Future) -> None:
        preview = ""
        pieces_count = 0
        should_emit = False
        should_emit_quiet = False
        captured_quiet_epoch = -1
        next_job: tuple[_Job, Future] | None = None
        with self._lock:
            if self._job is not job:
                return
            self._job = None
            if done.cancelled() or done.exception() is not None:
                return
            text, ms = done.result()
            self.background_ms += ms
            if not self._tail_dirty:
                self._tail = Piece(job.start, job.end, text, ms)
                self._commit()
            preview = self._text()
            pieces_count = len(self._pieces) + (1 if self._tail is not None else 0)
            if self._closed:
                return
            should_emit = bool(preview)
            if (
                should_emit
                and self._in_pause
                and self._pause_end is not None
                and not self._tail_dirty
                and self._tail is not None
                and self._tail.end == self._pause_end
                and self._quiet_pause_end != self._pause_end
            ):
                self._quiet_pause_end = self._pause_end
                captured_quiet_epoch = self._quiet_epoch
                should_emit_quiet = True
            next_job = self._start_job_locked()
        if should_emit or should_emit_quiet:
            with self._emit_lock:
                with self._lock:
                    still_open = not self._closed
                    still_quiet = (
                        still_open
                        and should_emit_quiet
                        and self._quiet_epoch == captured_quiet_epoch
                    )
                if still_open and should_emit:
                    self._on_text(preview, pieces_count)
                if still_quiet:
                    self._on_quiet(preview, pieces_count)
        if next_job is not None:
            n_job, n_future = next_job
            n_future.add_done_callback(lambda d: self._job_done(n_job, d))

    def _commit(self) -> None:
        tail = self._tail
        if tail is None or tail.end not in self._pauses:
            return
        pause = self._pauses[tail.end]
        length = (tail.end - tail.start) / RATE
        if (length >= COMMIT_MIN_SEC and pause >= COMMIT_PAUSE_SEC) or length >= COMMIT_FORCE_SEC:
            tail.pause = pause
            self._pieces.append(tail)
            self._tail = None

    def _text(self) -> str:
        return join_pieces(self._pieces + ([self._tail] if self._tail is not None else []))

    def close(self) -> None:
        """Stop starting work and cancel any queued live job. Safe to call multiple times."""
        with self._lock:
            self._closed = True
            self._quiet_pause_end = None
            self._quiet_epoch += 1
            job = self._job
            self._job = None
            self._pcm.clear()
        if job is not None:
            job.future.cancel()

    def finalize(
        self,
        wav_f32_bytes: bytes | memoryview,
        *,
        force_redecode_tail: bool = False,
        tail_submit: Callable[[bytes, bool], Future] | None = None,
    ) -> LiveResult | None:
        """Finalize the recording against uploaded raw 16 kHz mono `<f4` WAV data.

        Returns `LiveResult` if the uploaded WAV starts with the byte-exact streamed prefix and
        recognition succeeds, or `None` to signal transparent full-WAV fallback.
        """
        wav_mv = memoryview(wav_f32_bytes).cast("B")
        with self._lock:
            streamed = len(self._pcm)
            prefix_ok = False
            if (
                not self._closed
                and not self._limit_exceeded
                and streamed > 0
                and streamed % SAMPLE_BYTES == 0
                and len(wav_mv) >= streamed
                and len(wav_mv) % SAMPLE_BYTES == 0
            ):
                pcm_mv = memoryview(self._pcm)
                try:
                    prefix_ok = pcm_mv == wav_mv[:streamed]
                finally:
                    pcm_mv.release()
            if not prefix_ok:
                self._closed = True
                job = self._job
                self._job = None
                self._pcm.clear()
                if job is not None:
                    job.future.cancel()
                return None

            self._closed = True
            self._quiet_pause_end = None
            self._quiet_epoch += 1
            if force_redecode_tail:
                self._tail_dirty = True
            total_samples = len(wav_mv) // SAMPLE_BYTES
            if total_samples > self._fed_samples:
                rest_view = wav_mv[self._fed_samples * SAMPLE_BYTES : total_samples * SAMPLE_BYTES]
                rest = np.frombuffer(rest_view, dtype="<f4").copy()
                self._fed_samples = total_samples
                for offset in range(0, rest.size, STEP):
                    self._advance(rest[offset : offset + STEP])
            job = self._job

        if job is not None:
            if job.future.cancel():
                with self._lock:
                    if self._job is job:
                        self._job = None
            else:
                # Already running on GPU; await it and absorb its result rather than wasting GPU work.
                try:
                    job.future.result(timeout=30)
                except Exception:
                    with self._lock:
                        self._pcm.clear()
                    return None
                self._job_done(job, job.future)

        with self._lock:
            audio_ms = total_samples * 1000 // RATE
            start = self._pieces[-1].end if self._pieces else 0
            tail = None if (self._tail_dirty or force_redecode_tail) else self._tail
            if tail is None and start == 0:
                self._pcm.clear()
                return None  # Nothing committed or reusable -> fall back to full WAV path cleanly.
            # If no sustained speech occurred after the last committed piece, skip decoding
            # the trailing silence/room-noise tail altogether (even when force_redecode_tail=True).
            if start > 0 and not self._detector.spoke_since(start):
                reused = True
                tail = None
                tail_bytes = b""
            else:
                covered = tail.end if tail is not None else start
                reused = (
                    (not self._tail_dirty)
                    and (not force_redecode_tail)
                    and self._detector.is_clear
                    and (not self._detector.spoke_since(covered))
                )
                tail_bytes = b"" if reused else bytes(wav_mv[start * SAMPLE_BYTES :])
            self._pcm.clear()

        if not reused:
            if tail_bytes:
                submit_fn = tail_submit or self._submit
                try:
                    text, ms = submit_fn(tail_bytes, True).result(timeout=120)
                except Exception:
                    return None
                tail = Piece(start, total_samples, text, ms)
            else:
                tail = None

        with self._lock:
            combined_pieces = self._pieces + ([tail] if tail is not None else [])
            text = join_pieces(combined_pieces)
            pieces_count = len(combined_pieces)

        return LiveResult(text, pieces_count, reused, round(self.background_ms, 1), audio_ms) if text else None
