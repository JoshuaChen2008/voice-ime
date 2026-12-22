"""Minimal OpenAI / Whispering-Speaches compatible local ASR server.

Backed by transcribe.cpp (GGUF) with lazy GPU loading and automatic idle unload.
Only handles speech-to-text; post-processing stays inside Whispering Transformations.
"""

from __future__ import annotations

import functools
import json
import logging
import math
import os
import re
import struct
import subprocess
import threading
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

import anyio
import numpy as np
import transcribe_cpp
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse

logging.basicConfig(
    level=os.environ.get("ASR_LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s [%(levelname)s] %(message)s",
)
log = logging.getLogger("voice_ime.asr")

MODEL_DIR = Path(os.environ.get("ASR_MODEL_DIR", r"D:\Whispering\Model"))
DEFAULT_MODEL = os.environ.get("ASR_DEFAULT_MODEL", "Qwen3-ASR-1.7B-Q8_0.gguf")
BACKEND_POLICY = os.environ.get("ASR_BACKEND", "auto")
TRANSCRIPT_STYLE = os.environ.get("ASR_TRANSCRIPT_STYLE", "default")
DEFAULT_LANGUAGE = os.environ.get("ASR_DEFAULT_LANGUAGE", "zh").strip().lower()
FALLBACK_LANGUAGE = os.environ.get("ASR_FALLBACK_LANGUAGE", "zh").strip().lower()
LANGUAGE_GUARD = os.environ.get("ASR_LANGUAGE_GUARD", "1").strip().lower() not in {"0", "false", "off", "no"}
AUDIO_PREPROCESS = os.environ.get("ASR_AUDIO_PREPROCESS", "gentle").strip().lower()
IDLE_UNLOAD_SECONDS = int(os.environ.get("ASR_IDLE_UNLOAD_SECONDS", "300"))
FFMPEG_BIN = os.environ.get("FFMPEG_BIN", "ffmpeg")

TARGET_SAMPLE_RATE = 16000
_SQRT_HALF = math.sqrt(0.5)
_GUID_PCM = b"\x01\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
_GUID_IEEE_FLOAT = b"\x03\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"

# Precomputed causal 2nd-order Butterworth 80 Hz high-pass impulse response at 16 kHz
# (matches ffmpeg `highpass=f=80` default poles=2, Q=1/sqrt(2) to ~1e-6).
_HP_IR_LEN = 1024
_HP_NFFT = 4096
_HP_BLOCK = _HP_NFFT - _HP_IR_LEN + 1  # 3073


def _build_hp_80hz_16k_fft() -> np.ndarray:
    w0 = 2.0 * math.pi * 80.0 / float(TARGET_SAMPLE_RATE)
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * _SQRT_HALF)
    a0 = 1.0 + alpha
    b0 = ((1.0 + cos_w0) * 0.5) / a0
    b1 = (-(1.0 + cos_w0)) / a0
    b2 = ((1.0 + cos_w0) * 0.5) / a0
    a1 = (-2.0 * cos_w0) / a0
    a2 = (1.0 - alpha) / a0

    h = np.zeros(_HP_IR_LEN, dtype=np.float64)
    y1 = y2 = x1 = x2 = 0.0
    for n in range(_HP_IR_LEN):
        x0 = 1.0 if n == 0 else 0.0
        y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
        h[n] = y0
        x2, x1 = x1, x0
        y2, y1 = y1, y0
    return np.fft.rfft(h, _HP_NFFT)


_HP_80HZ_16K_FFT = _build_hp_80hz_16k_fft()

COHERE_V2_LANGUAGES = {
    "en", "fr", "de", "it", "es", "pt", "el",
    "nl", "pl", "zh", "ja", "ko", "vi", "ar",
}

_QUANT_SUFFIX_RE = re.compile(r"-(?:q\d(?:_[a-z0-9]+)*|f16|bf16|f32)$", re.IGNORECASE)
_QUANT_PRIORITY = {
    "q8_0": 0,
    "f16": 1,
    "bf16": 2,
    "f32": 3,
    "q6_k": 4,
    "q5_k_m": 5,
    "q5_k": 6,
    "q4_k_m": 7,
    "q4_0": 8,
}

# Scripts outside Chinese/English (Hangul, Kana, Cyrillic, Greek, Arabic/Hebrew,
# Thai, Devanagari, and Latin diacritics like German/French/Vietnamese/Polish).
_DISALLOWED_SCRIPT_RE = re.compile(
    r"[\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF\u0590-\u06FF\u0750-\u077F"
    r"\u0900-\u097F\u0E00-\u0E7F\u1100-\u11FF\u1E00-\u1EFF"
    r"\u3040-\u309F\u30A0-\u30FF\u3130-\u318F\u31F0-\u31FF"
    r"\uA960-\uA97F\uAC00-\uD7AF\uD7B0-\uD7FF\uFF66-\uFF9F]"
)


def _model_alias_for_stem(stem: str) -> str | None:
    stripped = _QUANT_SUFFIX_RE.sub("", stem).strip().lower()
    if stripped and stripped != stem.lower():
        return stripped
    return None


def _quant_sort_key(path: Path) -> tuple[int, str]:
    match = _QUANT_SUFFIX_RE.search(path.stem)
    quant = match.group(0)[1:].lower() if match else ""
    return (_QUANT_PRIORITY.get(quant, 50), path.name.lower())


def resolve_model_path(requested: str | None) -> Path:
    if not MODEL_DIR.is_dir():
        raise HTTPException(status_code=500, detail=f"Model directory missing: {MODEL_DIR}")

    ggufs = sorted(MODEL_DIR.glob("*.gguf"), key=lambda p: p.name.lower())
    candidates: list[Path] = []
    if requested:
        clean = requested.strip().replace("\\", "/").split("/")[-1]
        if clean:
            clean_low = clean.lower()
            exact = MODEL_DIR / clean
            with_ext = MODEL_DIR / f"{clean}.gguf"
            candidates.extend([exact, with_ext])
            # Exact case-insensitive filename or stem match
            for p in ggufs:
                if p.name.lower() == clean_low or p.stem.lower() == clean_low:
                    candidates.append(p)
            # Allow alias like "cohere-transcribe-2.0" or "qwen3-asr-1.7b" to match DEFAULT_MODEL or best-quant prefix match.
            if DEFAULT_MODEL.lower().startswith(clean_low):
                candidates.append(MODEL_DIR / DEFAULT_MODEL)
            prefix_matches = [
                p
                for p in ggufs
                if p.name.lower().startswith(clean_low) or (_model_alias_for_stem(p.stem) or "") == clean_low
            ]
            prefix_matches.sort(key=_quant_sort_key)
            candidates.extend(prefix_matches)

    candidates.append(MODEL_DIR / DEFAULT_MODEL)
    for path in candidates:
        if path.is_file():
            return path

    if ggufs:
        return ggufs[0]

    raise HTTPException(
        status_code=503,
        detail=f"No .gguf model found in {MODEL_DIR} (expected {DEFAULT_MODEL})",
    )


def _parse_vocabulary(raw: str | None) -> list[str]:
    text = (raw or "").strip()
    if not text:
        return []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [str(item).strip() for item in parsed if str(item).strip()]
        except json.JSONDecodeError:
            pass
    parts = re.split(r"[\r\n,，;；]+", text)
    return [p.strip() for p in parts if p.strip()]


def _normalize_lang(code: str | None) -> str:
    lang = (code or "").strip().lower()
    if "-" in lang:
        lang = lang.split("-", 1)[0]
    return lang


def _count_disallowed_chars(text: str) -> int:
    return len(_DISALLOWED_SCRIPT_RE.findall(text))


def _measure_pcm(pcm: np.ndarray) -> tuple[float, float, float]:
    if len(pcm) == 0:
        return 0.0, 0.0, 0.0
    rms = float(np.sqrt(np.mean(pcm * pcm)))
    peak = float(np.max(np.abs(pcm)))
    n_frames = len(pcm) // 320  # 20 ms frames at 16 kHz
    if n_frames > 0:
        frames = pcm[: n_frames * 320].reshape(n_frames, 320)
        frms = np.sqrt(np.mean(frames * frames, axis=1))
        p95 = float(np.percentile(frms, 95))
    else:
        p95 = rms
    return rms, peak, p95


def _apply_conservative_gain(pcm: np.ndarray, peak: float, p95: float) -> tuple[np.ndarray, float]:
    # Only boost clearly quiet speech; leave silence/noise floor (<= 0.0028, ~-51 dBFS,
    # keeping margin below -46 dBFS speech after 0.5*(L+R) mono mixdown and above ~-57 dBFS room noise)
    # and already-healthy mics (>= 0.08, ~-22 dBFS) untouched.
    if AUDIO_PREPROCESS == "off" or p95 <= 0.0028 or p95 >= 0.08 or peak <= 1e-6:
        return pcm, 1.0
    target_p95 = 0.10  # ~-20 dBFS active voice level
    # Cap at 12x (~+21.6 dB) while respecting peak headroom (<= 0.92) so -44 to -46 dBFS
    # mics (including -3 dB from 0.5*(L+R) 16k mono mixdown) reach healthy voice level.
    gain = min(target_p95 / p95, 0.92 / peak, 12.0)
    if gain <= 1.05:
        return pcm, 1.0
    boosted = np.clip(pcm * gain, -1.0, 1.0).astype(np.float32, copy=False)
    return np.ascontiguousarray(boosted), float(gain)


@functools.lru_cache(maxsize=32)
def _polyphase_bank(src_sr: int, dst_sr: int = TARGET_SAMPLE_RATE) -> tuple[int, int, int, np.ndarray]:
    g = math.gcd(dst_sr, src_sr)
    up = dst_sr // g
    down = src_sr // g
    scale = min(1.0, dst_sr / float(src_sr))
    half = max(16, int(math.ceil(16.0 / scale)))
    taps = 2 * half

    k = np.arange(-half + 1, half + 1, dtype=np.float64)[None, :]  # (1, taps)
    rem = np.arange(up, dtype=np.float64)[:, None] / float(up)  # (up, 1)
    dt = k - rem  # (up, taps)
    # Match ffmpeg libswresample defaults (filter_size=32 -> half=16/scale, cutoff=0.97, kaiser_beta=9.0).
    cutoff = 0.97 * scale

    u = dt / float(half)
    arg = np.clip(1.0 - u * u, 0.0, 1.0)
    win = np.i0(9.0 * np.sqrt(arg)) / np.i0(9.0)
    win = np.where(np.abs(u) <= 1.0, win, 0.0)

    h = np.sinc(cutoff * dt) * win
    h /= np.sum(h, axis=1, keepdims=True)
    return up, down, half, np.ascontiguousarray(h, dtype=np.float32)


def _resample_to_16k(mono: np.ndarray, src_sr: int) -> np.ndarray:
    if src_sr == TARGET_SAMPLE_RATE or len(mono) == 0:
        return np.ascontiguousarray(mono, dtype=np.float32)

    up, down, half, bank = _polyphase_bank(src_sr, TARGET_SAMPLE_RATE)
    n_in = len(mono)
    n_out = (n_in * up + down - 1) // down
    taps = 2 * half
    padded = np.pad(mono.astype(np.float32, copy=False), (half - 1, half + 1), mode="constant")

    if up == 1:
        win = np.lib.stride_tricks.sliding_window_view(padded, taps)
        return np.ascontiguousarray(win[::down][:n_out] @ bank[0], dtype=np.float32)

    out = np.empty(n_out, dtype=np.float32)
    offsets = np.arange(taps, dtype=np.int64)[None, :]
    chunk = 8192
    for start in range(0, n_out, chunk):
        end = min(start + chunk, n_out)
        m = np.arange(start, end, dtype=np.int64)
        idx = (m * down) // up
        rem = (m * down) % up
        win = padded[idx[:, None] + offsets]
        out[start:end] = np.sum(win * bank[rem], axis=1)
    return out


def _apply_highpass_80hz_16k(pcm: np.ndarray) -> np.ndarray:
    n = len(pcm)
    if n == 0:
        return np.ascontiguousarray(pcm, dtype=np.float32)
    if n <= _HP_BLOCK:
        y = np.fft.irfft(np.fft.rfft(pcm, _HP_NFFT) * _HP_80HZ_16K_FFT, _HP_NFFT)[:n]
        return np.ascontiguousarray(y, dtype=np.float32)

    n_blocks = (n + _HP_BLOCK - 1) // _HP_BLOCK
    pad_len = n_blocks * _HP_BLOCK - n
    blocks = np.pad(pcm, (0, pad_len), mode="constant").reshape(n_blocks, _HP_BLOCK)
    conv = np.fft.irfft(np.fft.rfft(blocks, _HP_NFFT, axis=1) * _HP_80HZ_16K_FFT, _HP_NFFT, axis=1)
    overlap = _HP_IR_LEN - 1
    main = conv[:, :_HP_BLOCK]
    main[1:, :overlap] += conv[:-1, _HP_BLOCK:]
    return np.ascontiguousarray(main, dtype=np.float32).ravel()[:n]


def _parse_wav_to_mono_f32(raw_bytes: bytes) -> tuple[np.ndarray, int] | None:
    """Parse standard RIFF/WAVE PCM16/24/32, IEEE Float32/64, or WAVE_FORMAT_EXTENSIBLE.

    Returns (mono_f32, sample_rate) or None to signal fallback to ffmpeg.
    """
    total_len = len(raw_bytes)
    if total_len < 12 or raw_bytes[:4] != b"RIFF" or raw_bytes[8:12] != b"WAVE":
        return None

    mv = memoryview(raw_bytes)
    fmt_chunk: memoryview | None = None
    data_chunk: memoryview | None = None
    pos = 12

    while pos + 8 <= total_len:
        cid = raw_bytes[pos : pos + 4]
        csz = struct.unpack_from("<I", raw_bytes, pos + 4)[0]
        payload_start = pos + 8
        payload_end = payload_start + csz
        if payload_end > total_len:
            return None
        if cid == b"fmt ":
            if fmt_chunk is not None:
                return None
            fmt_chunk = mv[payload_start:payload_end]
        elif cid == b"data":
            if data_chunk is not None:
                return None
            data_chunk = mv[payload_start:payload_end]
        pos = payload_end + (csz & 1)

    if fmt_chunk is None or data_chunk is None or len(fmt_chunk) < 16:
        return None

    fmt_tag, channels, sample_rate, _byte_rate, block_align, bits_per_sample = struct.unpack_from(
        "<HHIIHH", fmt_chunk, 0
    )
    if channels not in (1, 2):
        return None
    if sample_rate < 4000 or sample_rate > 192000:
        return None
    if bits_per_sample not in (16, 24, 32, 64):
        return None
    bytes_per_sample = bits_per_sample // 8
    if block_align != channels * bytes_per_sample:
        return None

    if fmt_tag == 0xFFFE:  # WAVE_FORMAT_EXTENSIBLE
        if len(fmt_chunk) < 40:
            return None
        cb_size, valid_bits = struct.unpack_from("<HH", fmt_chunk, 16)
        if cb_size < 22 or valid_bits not in (0, bits_per_sample):
            return None
        subformat = bytes(fmt_chunk[24:40])
        if subformat == _GUID_PCM:
            fmt_tag = 1
        elif subformat == _GUID_IEEE_FLOAT:
            fmt_tag = 3
        else:
            return None

    if (fmt_tag, bits_per_sample) not in {(1, 16), (1, 24), (1, 32), (3, 32), (3, 64)}:
        return None

    g = math.gcd(TARGET_SAMPLE_RATE, sample_rate)
    if (TARGET_SAMPLE_RATE // g) > 1024:
        return None

    n_bytes = len(data_chunk)
    if n_bytes == 0:
        return np.empty(0, dtype=np.float32), sample_rate
    if n_bytes % block_align != 0:
        return None

    n_frames = n_bytes // block_align
    n_samples = n_frames * channels

    if fmt_tag == 1 and bits_per_sample == 16:
        samples = np.frombuffer(data_chunk, dtype="<i2").astype(np.float32) * np.float32(1.0 / 32768.0)
    elif fmt_tag == 1 and bits_per_sample == 24:
        u8 = np.frombuffer(data_chunk, dtype=np.uint8).reshape(n_samples, 3)
        buf = np.zeros((n_samples, 4), dtype=np.uint8)
        buf[:, 1:] = u8
        samples = (buf.view("<i4").ravel().astype(np.float64) * (1.0 / 2147483648.0)).astype(np.float32)
    elif fmt_tag == 1 and bits_per_sample == 32:
        samples = (np.frombuffer(data_chunk, dtype="<i4").astype(np.float64) * (1.0 / 2147483648.0)).astype(
            np.float32
        )
    elif fmt_tag == 3 and bits_per_sample == 32:
        samples = np.frombuffer(data_chunk, dtype="<f4")
        if not np.isfinite(samples).all():
            return None
    else:  # fmt_tag == 3 and bits_per_sample == 64
        raw_f64 = np.frombuffer(data_chunk, dtype="<f8")
        if not np.isfinite(raw_f64).all():
            return None
        samples = raw_f64.astype(np.float32)

    if channels == 2:
        frames = samples.reshape(n_frames, 2)
        # Match ffmpeg swresample float32 stereo-to-mono downmix coefficient (1/sqrt(2)).
        mono = (frames[:, 0] + frames[:, 1]) * np.float32(_SQRT_HALF)
    else:
        mono = np.array(samples, dtype=np.float32, copy=True)

    return np.ascontiguousarray(mono, dtype=np.float32), sample_rate


def _decode_wav_to_f32_16k_mono(raw_bytes: bytes) -> np.ndarray | None:
    if AUDIO_PREPROCESS == "denoise":
        return None
    parsed = _parse_wav_to_mono_f32(raw_bytes)
    if parsed is None:
        return None
    mono, sample_rate = parsed
    pcm = _resample_to_16k(mono, sample_rate)
    if AUDIO_PREPROCESS == "gentle":
        pcm = _apply_highpass_80hz_16k(pcm)
    return np.ascontiguousarray(pcm, dtype=np.float32)


def _decode_audio_via_ffmpeg(raw_bytes: bytes, filename: str | None) -> np.ndarray:
    af: str | None = None
    if AUDIO_PREPROCESS == "gentle":
        af = "highpass=f=80"
    elif AUDIO_PREPROCESS == "denoise":
        af = "highpass=f=100,afftdn=nr=12:nf=-25"

    cmd = [
        FFMPEG_BIN,
        "-hide_banner",
        "-loglevel", "error",
        "-i", "pipe:0",
    ]
    if af:
        cmd.extend(["-af", af])
    cmd.extend([
        "-ac", "1",
        "-ar", str(TARGET_SAMPLE_RATE),
        "-f", "f32le",
        "-acodec", "pcm_f32le",
        "pipe:1",
    ])
    try:
        proc = subprocess.run(
            cmd,
            input=raw_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
            check=False,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=500, detail=f"ffmpeg not found: {FFMPEG_BIN}") from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(status_code=504, detail="ffmpeg audio decode timed out") from exc

    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        log.error("ffmpeg failed for %s: %s", filename, err)
        raise HTTPException(status_code=400, detail=f"Failed to decode audio: {err or 'ffmpeg error'}")

    return np.ascontiguousarray(np.frombuffer(proc.stdout, dtype=np.float32))


# Pre-warm the common 48 kHz -> 16 kHz polyphase kernel at import time.
_polyphase_bank(48000, TARGET_SAMPLE_RATE)


def decode_audio_to_f32_16k_mono(raw_bytes: bytes, filename: str | None) -> tuple[np.ndarray, dict[str, float | str]]:
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Empty audio upload")

    t0 = time.perf_counter()
    pcm = _decode_wav_to_f32_16k_mono(raw_bytes)
    if pcm is not None:
        decode_path = "wav-mem"
    else:
        pcm = _decode_audio_via_ffmpeg(raw_bytes, filename)
        decode_path = "ffmpeg"

    raw_rms, raw_peak, raw_p95 = _measure_pcm(pcm)
    pcm, gain = _apply_conservative_gain(pcm, raw_peak, raw_p95)
    decode_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    stats: dict[str, float | str] = {
        "rms": raw_rms,
        "peak": raw_peak,
        "p95": raw_p95,
        "gain_db": round(20.0 * math.log10(gain), 1) if gain > 0 else 0.0,
        "decode_ms": decode_ms,
        "decode_path": decode_path,
    }
    return pcm, stats


class ModelManager:
    def __init__(
        self,
        idle_unload_seconds: int | None = None,
        reap_interval: float = 10.0,
    ) -> None:
        # Lock ordering invariant: always acquire `_lock` before `_meta_lock` when both are needed.
        # `_meta_lock` is only held for O(1) metadata snapshots so `/health` and `/v1/warmup` never block.
        self._lock = threading.Lock()
        self._meta_lock = threading.Lock()
        self._model: transcribe_cpp.Model | None = None
        self._model_path: Path | None = None
        self._loaded_model_path: Path | None = None
        self._loaded_device: str | None = None
        self._loaded_arch: str | None = None
        self._loaded_features: list[str] = []
        self._last_used: float = 0.0
        self._loading_model_path: Path | None = None
        self._warmup_inflight_path: Path | None = None
        self._pending_warmup_path: Path | None = None
        self._pending_warmup_gen: int = 0
        self._warmup_active: bool = False
        self._unload_gen: int = 0
        self._backends_cache: list[str] | None = None
        self._idle_unload_seconds_override = idle_unload_seconds
        self._reap_interval = reap_interval
        self._stop_event = threading.Event()
        self._reaper: threading.Thread | None = None

    def _idle_unload_seconds(self) -> int:
        if self._idle_unload_seconds_override is not None:
            return self._idle_unload_seconds_override
        return IDLE_UNLOAD_SECONDS

    def get_backends(self) -> list[str]:
        if self._backends_cache is None:
            try:
                self._backends_cache = [str(b) for b in transcribe_cpp.backends()]
            except Exception:
                log.exception("Failed listing backends")
                return []
        return list(self._backends_cache)

    def start(self) -> None:
        if self._idle_unload_seconds() <= 0:
            return
        self._reaper = threading.Thread(target=self._reap_loop, name="asr-idle-reaper", daemon=True)
        self._reaper.start()

    def stop(self) -> None:
        self._stop_event.set()
        self.unload(reason="shutdown")

    def _reap_loop(self) -> None:
        while not self._stop_event.wait(timeout=self._reap_interval):
            idle_limit = self._idle_unload_seconds()
            if idle_limit <= 0:
                continue
            with self._meta_lock:
                should_check = (
                    self._loaded_model_path is not None
                    and (time.monotonic() - self._last_used) >= idle_limit
                )
            if not should_check:
                continue
            with self._lock:
                with self._meta_lock:
                    still_idle = (
                        self._model is not None
                        and (time.monotonic() - self._last_used) >= idle_limit
                    )
                if still_idle:
                    self._unload_locked(reason=f"idle {idle_limit}s")

    def _unload_locked(self, reason: str) -> None:
        if self._model is None:
            with self._meta_lock:
                self._loaded_model_path = None
                self._loaded_device = None
                self._loaded_arch = None
                self._loaded_features = []
            return
        name = self._model_path.name if self._model_path else "unknown"
        log.info("Unloading model %s (%s)", name, reason)
        with self._meta_lock:
            self._loaded_model_path = None
            self._loaded_device = None
            self._loaded_arch = None
            self._loaded_features = []
        try:
            self._model.close()
        except Exception:
            log.exception("Error while closing model %s", name)
        finally:
            self._model = None
            self._model_path = None

    def unload(self, reason: str = "manual") -> bool:
        with self._meta_lock:
            self._unload_gen += 1
            self._pending_warmup_path = None
        with self._lock:
            was_loaded = self._model is not None
            self._unload_locked(reason)
            return was_loaded

    def _ensure_loaded_locked(self, path: Path) -> transcribe_cpp.Model:
        if self._model is not None and self._model_path == path:
            with self._meta_lock:
                self._last_used = time.monotonic()
            return self._model
        if self._model is not None:
            self._unload_locked(reason=f"switch to {path.name}")

        with self._meta_lock:
            self._loading_model_path = path

        t0 = time.perf_counter()
        log.info("Loading model %s (backend=%s)", path, BACKEND_POLICY)
        try:
            model = transcribe_cpp.Model(str(path), backend=BACKEND_POLICY)
        except Exception:
            with self._meta_lock:
                if self._loading_model_path == path:
                    self._loading_model_path = None
            raise

        dt = (time.perf_counter() - t0) * 1000
        device = str(getattr(model, "device", ""))
        arch = str(getattr(model, "arch", "")) or None
        features: list[str] = []
        for feat in ("context_prompt", "vocabulary", "transcript_style", "long_form"):
            try:
                if model.supports(feat):
                    features.append(feat)
            except Exception:
                pass
        log.info(
            "Loaded %s (arch=%s, features=%s) on %s in %.0f ms",
            path.name,
            arch or "unknown",
            ",".join(features) or "none",
            device or "unknown",
            dt,
        )
        self._model = model
        self._model_path = path
        with self._meta_lock:
            self._loaded_model_path = path
            self._loaded_device = device
            self._loaded_arch = arch
            self._loaded_features = features
            self._last_used = time.monotonic()
            if self._loading_model_path == path:
                self._loading_model_path = None
        return model

    def warmup(self, model_path: Path) -> dict[str, object]:
        thread_to_start: threading.Thread | None = None
        with self._meta_lock:
            if (
                self._loaded_model_path == model_path
                and self._loading_model_path is None
                and self._warmup_inflight_path is None
                and self._pending_warmup_path is None
            ):
                self._last_used = time.monotonic()
                return {
                    "status": "ready",
                    "model": model_path.name,
                    "device": self._loaded_device,
                }
            if model_path in (
                self._loading_model_path,
                self._warmup_inflight_path,
                self._pending_warmup_path,
            ):
                return {
                    "status": "loading",
                    "model": model_path.name,
                }
            self._pending_warmup_path = model_path
            self._pending_warmup_gen = self._unload_gen
            if not self._warmup_active:
                self._warmup_active = True
                thread_to_start = threading.Thread(
                    target=self._warmup_worker,
                    name="asr-warmup",
                    daemon=True,
                )

        if thread_to_start is not None:
            try:
                thread_to_start.start()
            except Exception:
                with self._meta_lock:
                    self._warmup_active = False
                    if self._pending_warmup_path == model_path:
                        self._pending_warmup_path = None
                raise

        return {
            "status": "loading",
            "model": model_path.name,
        }

    def _warmup_worker(self) -> None:
        while True:
            with self._meta_lock:
                target = self._pending_warmup_path
                target_gen = self._pending_warmup_gen
                self._pending_warmup_path = None
                if target is None or self._stop_event.is_set():
                    self._warmup_active = False
                    return
                if target_gen != self._unload_gen:
                    continue
                self._warmup_inflight_path = target

            try:
                with self._lock:
                    with self._meta_lock:
                        cancelled = self._stop_event.is_set() or (target_gen != self._unload_gen)
                    if not cancelled:
                        self._ensure_loaded_locked(target)
                        if self._stop_event.is_set():
                            self._unload_locked(reason="shutdown")
                    with self._meta_lock:
                        if self._warmup_inflight_path == target:
                            self._warmup_inflight_path = None
            except Exception:
                log.exception("Background warmup failed for %s", target.name)
            finally:
                with self._meta_lock:
                    if self._warmup_inflight_path == target:
                        self._warmup_inflight_path = None

    def status(self) -> dict[str, object]:
        with self._meta_lock:
            loaded = self._loaded_model_path.name if self._loaded_model_path else None
            idle_for = round(max(0.0, time.monotonic() - self._last_used), 1) if loaded else None
            device = self._loaded_device if loaded else None
            loaded_arch = self._loaded_arch if loaded else None
            loaded_features = list(self._loaded_features) if loaded else []
            active_loading = self._loading_model_path or self._warmup_inflight_path or self._pending_warmup_path
            loading = active_loading is not None
            loading_model = active_loading.name if active_loading else None

        return {
            "model_dir": str(MODEL_DIR),
            "default_model": DEFAULT_MODEL,
            "available_models": [p.name for p in sorted(MODEL_DIR.glob("*.gguf"))] if MODEL_DIR.is_dir() else [],
            "loaded_model": loaded,
            "loaded_arch": loaded_arch,
            "loaded_features": loaded_features,
            "loading": loading,
            "loading_model": loading_model,
            "device": device,
            "idle_seconds": idle_for,
            "idle_unload_seconds": self._idle_unload_seconds(),
            "default_language": DEFAULT_LANGUAGE or "auto",
            "fallback_language": FALLBACK_LANGUAGE or "zh",
            "language_guard": LANGUAGE_GUARD,
            "audio_preprocess": AUDIO_PREPROCESS,
            "backends": self.get_backends(),
        }

    def transcribe(
        self,
        model_path: Path,
        pcm: np.ndarray,
        language: str | None,
        prompt: str | None,
        vocabulary: list[str] | None = None,
    ) -> tuple[str, float, str, bool]:
        with self._lock:
            model = self._ensure_loaded_locked(model_path)
            with self._meta_lock:
                self._last_used = time.monotonic()

            base_kwargs: dict[str, object] = {}
            if TRANSCRIPT_STYLE and TRANSCRIPT_STYLE != "default":
                try:
                    if model.supports("transcript_style"):
                        base_kwargs["transcript_style"] = TRANSCRIPT_STYLE
                except Exception:
                    pass

            clean_prompt = (prompt or "").strip()
            if clean_prompt:
                try:
                    if model.supports("context_prompt"):
                        base_kwargs["prompt"] = clean_prompt
                except Exception:
                    pass

            clean_vocab = [t.strip() for t in (vocabulary or []) if t and t.strip()]
            if clean_vocab:
                try:
                    if model.supports("vocabulary"):
                        base_kwargs["vocabulary"] = clean_vocab
                except Exception:
                    pass

            req_lang = _normalize_lang(language)
            if not req_lang or req_lang == "auto":
                eff_lang = DEFAULT_LANGUAGE if DEFAULT_LANGUAGE and DEFAULT_LANGUAGE != "auto" else "auto"
            else:
                eff_lang = req_lang

            supported_langs: set[str] | None = None
            try:
                caps = getattr(model, "capabilities", None)
                langs = getattr(caps, "languages", None) if caps is not None else None
                if langs:
                    supported_langs = {str(code).strip().lower() for code in langs if str(code).strip()}
            except Exception:
                supported_langs = None
            if supported_langs is None and "cohere" in model_path.name.lower():
                supported_langs = COHERE_V2_LANGUAGES

            def _run_once(lang_code: str) -> tuple[str, float, str]:
                kwargs = dict(base_kwargs)
                used = "auto"
                if lang_code and lang_code != "auto":
                    if supported_langs is None or lang_code in supported_langs:
                        kwargs["language"] = lang_code
                        used = lang_code
                    else:
                        log.warning(
                            "Ignoring unsupported language code %r for %s; using auto",
                            lang_code,
                            model_path.name,
                        )
                t0 = time.perf_counter()
                with model.session() as session:
                    result = session.run(pcm, **kwargs)
                elapsed = (time.perf_counter() - t0) * 1000
                return (getattr(result, "text", "") or "").strip(), elapsed, used

            text, elapsed_ms, used_lang = _run_once(eff_lang)
            guard_retried = False

            # Guardrail: when targeting ZH/EN (not an explicit third language like ko/ja/de),
            # if disallowed scripts leak into output, re-run locked to FALLBACK_LANGUAGE (zh).
            explicit_other = bool(req_lang and req_lang not in {"auto", "zh", "en"})
            if LANGUAGE_GUARD and not explicit_other and text:
                bad_count = _count_disallowed_chars(text)
                if bad_count > 0:
                    fallback = FALLBACK_LANGUAGE or "zh"
                    if used_lang != fallback:
                        retry_text, retry_ms, retry_lang = _run_once(fallback)
                        elapsed_ms += retry_ms
                        guard_retried = True
                        if _count_disallowed_chars(retry_text) <= bad_count:
                            log.warning(
                                "Language guard re-ran %s -> %s (disallowed %d -> %d)",
                                used_lang,
                                retry_lang,
                                bad_count,
                                _count_disallowed_chars(retry_text),
                            )
                            text = retry_text
                            used_lang = retry_lang
                    else:
                        log.warning(
                            "Output under lang=%s still contains %d non-ZH/EN char(s)",
                            used_lang,
                            bad_count,
                        )

            with self._meta_lock:
                self._last_used = time.monotonic()
            return text, elapsed_ms, used_lang, guard_retried


manager = ModelManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    log.info(
        "ASR server starting | model_dir=%s | default=%s | lang=%s | guard=%s | preprocess=%s | idle_unload=%ss",
        MODEL_DIR,
        DEFAULT_MODEL,
        DEFAULT_LANGUAGE or "auto",
        LANGUAGE_GUARD,
        AUDIO_PREPROCESS,
        IDLE_UNLOAD_SECONDS,
    )
    log.info("Available backends: %s", manager.get_backends())
    manager.start()
    try:
        yield
    finally:
        manager.stop()


app = FastAPI(title="voice-ime local ASR", lifespan=lifespan)


@app.get("/health")
async def health() -> dict[str, object]:
    return {"status": "ok", **manager.status()}


@app.get("/v1/models")
async def list_models() -> dict[str, object]:
    files = sorted(MODEL_DIR.glob("*.gguf"), key=lambda p: p.name.lower()) if MODEL_DIR.is_dir() else []
    seen: set[str] = set()
    aliases: list[dict[str, str]] = []
    stems: list[dict[str, str]] = []
    for p in files:
        alias = _model_alias_for_stem(p.stem)
        if alias and alias not in seen:
            seen.add(alias)
            aliases.append({"id": alias, "object": "model", "owned_by": "local"})
    for p in files:
        if p.stem not in seen:
            seen.add(p.stem)
            stems.append({"id": p.stem, "object": "model", "owned_by": "local"})
    return {"object": "list", "data": aliases + stems}


async def _extract_warmup_model(request: Request, query_model: str | None) -> str | None:
    body_model: str | None = None
    content_type = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if content_type == "application/json":
        raw = await request.body()
        if raw.strip():
            try:
                payload = json.loads(raw)
            except json.JSONDecodeError as exc:
                raise HTTPException(status_code=400, detail="Invalid JSON body") from exc
            if isinstance(payload, dict):
                val = payload.get("model")
                if isinstance(val, str) and val.strip():
                    body_model = val.strip()
    elif content_type in {"application/x-www-form-urlencoded", "multipart/form-data"}:
        form = await request.form()
        val = form.get("model")
        if isinstance(val, str) and val.strip():
            body_model = val.strip()
    elif not content_type:
        raw = await request.body()
        if raw.strip().startswith(b"{"):
            try:
                payload = json.loads(raw)
                if isinstance(payload, dict) and isinstance(payload.get("model"), str):
                    body_model = payload["model"].strip() or None
            except json.JSONDecodeError:
                pass
    if body_model:
        return body_model
    if query_model and query_model.strip():
        return query_model.strip()
    return None


@app.post("/v1/warmup")
async def warmup_model(request: Request, model: str | None = None) -> dict[str, object]:
    requested = await _extract_warmup_model(request, model)
    model_path = resolve_model_path(requested)
    return manager.warmup(model_path)


@app.post("/v1/unload")
def unload_model() -> dict[str, object]:
    unloaded = manager.unload(reason="api")
    return {"unloaded": unloaded}


@app.post("/v1/audio/transcriptions")
async def transcribe_audio(
    file: Annotated[UploadFile, File(...)],
    model: Annotated[str | None, Form()] = None,
    language: Annotated[str | None, Form()] = None,
    prompt: Annotated[str | None, Form()] = None,
    vocabulary: Annotated[str | None, Form()] = None,
    temperature: Annotated[str | None, Form()] = None,
    response_format: Annotated[str | None, Form()] = None,
):
    del temperature  # Accepted for OpenAI/Speaches compatibility; not used by transcribe.cpp GGUF.
    raw = await file.read()
    model_path = resolve_model_path(model)
    vocab_terms = _parse_vocabulary(vocabulary)
    pcm, stats = await anyio.to_thread.run_sync(decode_audio_to_f32_16k_mono, raw, file.filename)

    duration_s = len(pcm) / float(TARGET_SAMPLE_RATE)
    peak = float(stats["peak"])
    p95 = float(stats["p95"])
    # Skip tiny clips and pure silence/room-noise-only clips (prevents Qwen3-ASR '嗯。' hallucinations
    # on silent mic holds while staying >3.5x below even -51 dBFS whispered speech).
    if duration_s < 0.15 or peak < 1e-4 or (p95 < 0.0018 and peak < 0.01):
        log.info(
            "Skipping tiny/silent audio clip (%.2fs, peak=%.5f, p95=%.5f, decode=%.1fms via %s)",
            duration_s,
            peak,
            p95,
            float(stats["decode_ms"]),
            stats["decode_path"],
        )
        return "" if response_format == "text" else JSONResponse({"text": ""})

    text, elapsed_ms, used_lang, guard_retried = await anyio.to_thread.run_sync(
        manager.transcribe, model_path, pcm, language, prompt, vocab_terms
    )
    rms_db = round(20.0 * math.log10(max(float(stats["rms"]), 1e-6)), 1)
    peak_db = round(20.0 * math.log10(max(peak, 1e-6)), 1)
    hint_parts: list[str] = []
    if prompt and prompt.strip():
        hint_parts.append(f"prompt={len(prompt.strip())}ch")
    if vocab_terms:
        hint_parts.append(f"vocab={len(vocab_terms)}")
    hint_suffix = f" | {' '.join(hint_parts)}" if hint_parts else ""
    log.info(
        "Transcribed %.2fs -> %d chars in %.0f ms (decode %.1f ms via %s) | model=%s | lang=%s->%s%s | rms=%.1fdB peak=%.1fdB gain=+%.1fdB%s",
        duration_s,
        len(text),
        elapsed_ms,
        float(stats["decode_ms"]),
        stats["decode_path"],
        model_path.name,
        language or "auto",
        used_lang,
        " (guard-retry)" if guard_retried else "",
        rms_db,
        peak_db,
        float(stats["gain_db"]),
        hint_suffix,
    )

    if response_format == "text":
        return text
    return JSONResponse({"text": text})


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("ASR_HOST", "127.0.0.1")
    port = int(os.environ.get("ASR_PORT", "8178"))
    uvicorn.run(app, host=host, port=port, log_level="info")
