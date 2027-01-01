"""Minimal OpenAI / Whispering-Speaches compatible local ASR server.

Backed by transcribe.cpp (GGUF) with lazy GPU loading and automatic idle unload.
Only handles speech-to-text; post-processing stays inside Whispering Transformations.
"""

from __future__ import annotations

import asyncio
import functools
import importlib.util
import itertools
import json
import logging
import math
import os
import queue
import re
import struct
import subprocess
import sys
import threading
import time
from concurrent.futures import Future
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Annotated, Any, Callable

import anyio
import numpy as np
import transcribe_cpp
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket
from fastapi.responses import JSONResponse, PlainTextResponse

_SERVER_DIR = str(Path(__file__).resolve().parent)
if _SERVER_DIR not in sys.path:
    sys.path.insert(0, _SERVER_DIR)
import live_asr  # noqa: E402

try:
    import tinyasr_backend  # noqa: E402
except ImportError:  # pragma: no cover
    tinyasr_backend = None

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
IDLE_UNLOAD_SECONDS = int(os.environ.get("ASR_IDLE_UNLOAD_SECONDS", "3600"))
PRELOAD_ON_STARTUP = os.environ.get("ASR_PRELOAD_ON_STARTUP", "1").strip().lower() not in {
    "0",
    "false",
    "off",
    "no",
}
FFMPEG_BIN = os.environ.get("FFMPEG_BIN", "ffmpeg")
ALLOW_REMOTE_LIVE = os.environ.get("ASR_ALLOW_REMOTE_LIVE", "0").strip().lower() in {"1", "true", "yes"}
MAX_LIVE_SESSIONS = max(1, int(os.environ.get("ASR_MAX_LIVE_SESSIONS", "4")))
LIVE_FINALIZE_TTL_SEC = float(os.environ.get("ASR_LIVE_FINALIZE_TTL_SEC", "30.0"))

TARGET_SAMPLE_RATE = 16000
_SQRT_HALF = math.sqrt(0.5)
_GUID_PCM = b"\x01\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"
_GUID_IEEE_FLOAT = b"\x03\x00\x00\x00\x00\x00\x10\x00\x80\x00\x00\xaa\x00\x38\x9b\x71"

# Shared causal 2nd-order Butterworth 80 Hz high-pass FFT kernel from live_asr.py
_HP_IR_LEN = live_asr.HP_IR_LEN
_HP_NFFT = live_asr.HP_NFFT
_HP_BLOCK = live_asr.HP_BLOCK
_HP_80HZ_16K_FFT = live_asr.HP_80HZ_16K_FFT


def has_websocket_support() -> bool:
    """Whether the active Python venv can serve FastAPI/Uvicorn WebSocket upgrades."""
    return (
        importlib.util.find_spec("websockets") is not None
        or importlib.util.find_spec("wsproto") is not None
    )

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


def _is_tinyasr_path(path: Path) -> bool:
    name = path.name.lower()
    return name.endswith(".tzf") or name.endswith(".tzf.gz")


def _model_stem(path: Path) -> str:
    name = path.name
    low = name.lower()
    if low.endswith(".tzf.gz"):
        return name[:-7]
    if low.endswith(".tzf"):
        return name[:-4]
    if low.endswith(".gguf"):
        return name[:-5]
    return path.stem


def _model_display_name(path: Path) -> str:
    # Keep `.gguf` filenames untouched for backward compatibility; expose canonical stem
    # for `.tzf`/`.tzf.gz` so existing Whispering frontend alias matching (`replace(/\.gguf$/i, '')`)
    # matches LED health and quick-switch buttons cleanly without rebuilding the UI.
    if _is_tinyasr_path(path):
        return _model_stem(path)
    return path.name


def _discover_model_files(model_dir: Path | None = None) -> list[Path]:
    root = MODEL_DIR if model_dir is None else model_dir
    if not root.is_dir():
        return []
    files: list[Path] = sorted(root.glob("*.gguf"), key=lambda p: p.name.lower())
    if tinyasr_backend is not None and tinyasr_backend.is_available():
        seen_tzf: dict[str, Path] = {}
        # Prefer uncompressed .tzf over .tzf.gz when both exist for the same stem.
        for pattern in ("*.tzf", "*.tzf.gz"):
            for p in sorted(root.glob(pattern), key=lambda x: x.name.lower()):
                key = _model_stem(p).lower()
                if key not in seen_tzf:
                    seen_tzf[key] = p
        files.extend(sorted(seen_tzf.values(), key=lambda p: p.name.lower()))
    return files


def _model_alias_for_stem(stem: str) -> str | None:
    stripped = _QUANT_SUFFIX_RE.sub("", stem).strip().lower()
    if stripped and stripped != stem.lower():
        return stripped
    return None


def _quant_sort_key(path: Path) -> tuple[int, str]:
    match = _QUANT_SUFFIX_RE.search(_model_stem(path))
    quant = match.group(0)[1:].lower() if match else ""
    return (_QUANT_PRIORITY.get(quant, 50), path.name.lower())


def _model_candidates_for_name(name: str, files: list[Path]) -> list[Path]:
    clean = name.strip().replace("\\", "/").split("/")[-1]
    if not clean:
        return []
    clean_low = clean.lower()
    candidates: list[Path] = [
        MODEL_DIR / clean,
        MODEL_DIR / f"{clean}.gguf",
    ]
    if tinyasr_backend is not None and tinyasr_backend.is_available():
        candidates.extend([MODEL_DIR / f"{clean}.tzf", MODEL_DIR / f"{clean}.tzf.gz"])
    # Exact case-insensitive filename or stem match
    for p in files:
        p_stem = _model_stem(p).lower()
        if p.name.lower() == clean_low or p.stem.lower() == clean_low or p_stem == clean_low:
            candidates.append(p)
    # Allow alias like "cohere-transcribe-2.0" or "qwen3-asr-1.7b" to match DEFAULT_MODEL or best-quant prefix match.
    if DEFAULT_MODEL.lower().startswith(clean_low):
        candidates.append(MODEL_DIR / DEFAULT_MODEL)
    prefix_matches = [
        p
        for p in files
        if p.name.lower().startswith(clean_low)
        or _model_stem(p).lower().startswith(clean_low)
        or (_model_alias_for_stem(_model_stem(p)) or "") == clean_low
    ]
    prefix_matches.sort(key=_quant_sort_key)
    candidates.extend(prefix_matches)
    return candidates


def resolve_model_path(requested: str | None) -> Path:
    if not MODEL_DIR.is_dir():
        raise HTTPException(status_code=500, detail=f"Model directory missing: {MODEL_DIR}")

    files = _discover_model_files(MODEL_DIR)
    candidates: list[Path] = []
    if requested and requested.strip():
        candidates.extend(_model_candidates_for_name(requested, files))

    # Resolve DEFAULT_MODEL with full alias support too (handles e.g. ASR_DEFAULT_MODEL="cohere-transcribe-2.0").
    candidates.extend(_model_candidates_for_name(DEFAULT_MODEL, files))
    for path in candidates:
        if path.is_file():
            if _is_tinyasr_path(path) and (tinyasr_backend is None or not tinyasr_backend.is_available()):
                continue
            return path

    if files:
        return files[0]

    raise HTTPException(
        status_code=503,
        detail=f"No .gguf/.tzf model found in {MODEL_DIR} (expected {DEFAULT_MODEL})",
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


_STRIP_PUNCT_SPACE_RE = re.compile(
    r"[\s，。！？,.!?;；：:、~～·…\-—_()（）\[\]【】\"'“”‘’`]+"
)
_NON_SPEECH_HALLUCINATIONS = frozenset({
    "嗯", "嗯嗯", "啊", "啊啊", "哦", "哦哦", "噢", "呃", "额", "唔", "哼", "嘿", "哈", "喂",
    "um", "uh", "hmm", "hm", "ah", "oh", "mm", "mhm",
})


def _compact_for_echo(text: str) -> str:
    return _STRIP_PUNCT_SPACE_RE.sub("", (text or "").strip()).lower()


def _is_non_speech_hallucination(text: str) -> bool:
    core = _compact_for_echo(text)
    if not core:
        return True
    if core in _NON_SPEECH_HALLUCINATIONS:
        return True
    return len(set(core)) == 1 and core[0] in {"嗯", "啊", "哦", "呃", "额", "唔"}


def _looks_like_hint_echo(text: str, vocabulary: list[str], prompt: str) -> bool:
    """Detect when a decoder-only ASR (e.g. Qwen3-ASR) echoes its vocabulary/context prompt."""
    core = _compact_for_echo(text)
    if not core:
        return False

    if vocabulary:
        vocab_cores = [c for c in (_compact_for_echo(t) for t in vocabulary) if c]
        if vocab_cores:
            # 1) Exact match or >=3 consecutive vocabulary terms appearing verbatim in order
            #    (catches full list echoes like "Agent LLM 热词库 logo QQ" and suffix leaks).
            if len(vocab_cores) >= 2:
                if core == "".join(vocab_cores):
                    return True
                if len(vocab_cores) >= 3:
                    for i in range(len(vocab_cores) - 2):
                        run3 = "".join(vocab_cores[i : i + 3])
                        if len(run3) >= 4 and run3 in core:
                            return True
            # 2) Coverage check: >=80% of non-punct output chars are composed strictly of
            #    vocabulary terms (catches 1-term "热词库。" and subset/re-delimited echoes).
            remaining = core
            matched_chars = 0
            for vc in sorted(set(vocab_cores), key=len, reverse=True):
                while vc in remaining:
                    remaining = remaining.replace(vc, "\x00", 1)
                    matched_chars += len(vc)
            if matched_chars > 0 and (matched_chars / len(core)) >= 0.8:
                return True

    if prompt:
        p_core = _compact_for_echo(prompt)
        if len(p_core) >= 8 and (core == p_core or (len(core) >= 8 and core in p_core)):
            return True

    return False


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
    return live_asr.apply_highpass_80hz_16k(pcm)


def _normalize_vocab_terms(raw_terms: list[str] | None, *, cap: int = 100) -> list[str]:
    if not raw_terms:
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in raw_terms:
        term = str(item).strip()
        if not term:
            continue
        key = term.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(term)
        if len(out) >= cap:
            break
    return out


def _resolve_effective_language(language: str | None) -> str:
    req_lang = _normalize_lang(language)
    if not req_lang or req_lang == "auto":
        return DEFAULT_LANGUAGE if DEFAULT_LANGUAGE and DEFAULT_LANGUAGE != "auto" else "auto"
    return req_lang


def preprocess_f32_16k_mono(pcm: np.ndarray) -> tuple[np.ndarray, dict[str, float]]:
    """Shared DSP chain for both HTTP WAV fast-path and Live ASR pieces."""
    arr = np.ascontiguousarray(pcm, dtype=np.float32)
    if AUDIO_PREPROCESS == "gentle":
        arr = _apply_highpass_80hz_16k(arr)
    rms, peak, p95 = _measure_pcm(arr)
    arr, gain = _apply_conservative_gain(arr, peak, p95)
    return arr, {
        "rms": rms,
        "peak": peak,
        "p95": p95,
        "gain_db": round(20.0 * math.log10(gain), 1) if gain > 0 else 0.0,
    }


def is_silent_clip(num_samples: int, peak: float, p95: float) -> bool:
    """Room-noise silence gate (prevents Qwen3-ASR '嗯。' hallucinations on silent holds)."""
    duration_s = num_samples / float(TARGET_SAMPLE_RATE)
    return duration_s < 0.15 or peak < 1e-4 or (p95 < 0.0018 and peak < 0.01)


def _extract_16k_mono_f32_data(raw_bytes: bytes) -> memoryview | None:
    """Extract raw `<f4` `data` chunk memoryview from a 16 kHz mono 32-bit IEEE Float WAV.

    Walks RIFF chunks safely (handles JUNK/fact/LIST chunks and WAVE_FORMAT_EXTENSIBLE);
    never assumes a hardcoded 44-byte header offset. Returns None for any other format or non-finite data.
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
    if channels != 1 or sample_rate != TARGET_SAMPLE_RATE or bits_per_sample != 32 or block_align != 4:
        return None

    if fmt_tag == 0xFFFE:
        if len(fmt_chunk) < 40:
            return None
        cb_size, valid_bits = struct.unpack_from("<HH", fmt_chunk, 16)
        if cb_size < 22 or valid_bits not in (0, 32):
            return None
        if bytes(fmt_chunk[24:40]) != _GUID_IEEE_FLOAT:
            return None
        fmt_tag = 3

    if fmt_tag != 3:
        return None

    n_bytes = len(data_chunk)
    if n_bytes == 0 or n_bytes % 4 != 0:
        return None
    samples = np.frombuffer(data_chunk, dtype="<f4")
    if not np.isfinite(samples).all():
        return None
    return data_chunk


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


_PRIORITY_SHUTDOWN = -1
_PRIORITY_URGENT = 0
_PRIORITY_LIVE = 1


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
        self._warmed_model_path: Path | None = None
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
        self._jobs: queue.PriorityQueue[
            tuple[int, int, Future[Any] | None, Callable[[], Any] | None]
        ] = queue.PriorityQueue()
        self._job_seq = itertools.count()
        self._job_worker: threading.Thread | None = None
        self._pending_live_futures: set[Future[Any]] = set()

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

    def _ensure_job_worker_locked(self) -> None:
        if self._job_worker is not None and self._job_worker.is_alive():
            return
        self._job_worker = threading.Thread(
            target=self._job_worker_loop,
            name="asr-job-worker",
            daemon=True,
        )
        self._job_worker.start()

    def _job_worker_loop(self) -> None:
        while True:
            prio, _seq, future, job_fn = self._jobs.get()
            if prio == _PRIORITY_SHUTDOWN:
                return
            if future is None or job_fn is None:
                continue
            with self._meta_lock:
                self._pending_live_futures.discard(future)
            if not future.set_running_or_notify_cancel():
                continue
            try:
                result = job_fn()
            except BaseException as exc:
                future.set_exception(exc)
            else:
                future.set_result(result)

    def _submit_job(self, job_fn: Callable[[], Any], *, urgent: bool) -> Future[Any]:
        future: Future[Any] = Future()
        prio = _PRIORITY_URGENT if urgent else _PRIORITY_LIVE
        with self._meta_lock:
            if self._stop_event.is_set():
                future.cancel()
                return future
            if not urgent:
                self._pending_live_futures.add(future)
            self._ensure_job_worker_locked()
            self._jobs.put((prio, next(self._job_seq), future, job_fn))
        return future

    def _cancel_pending_live_futures(self) -> int:
        with self._meta_lock:
            pending = list(self._pending_live_futures)
            self._pending_live_futures.clear()
        cancelled = 0
        for fut in pending:
            if fut.cancel():
                cancelled += 1
        return cancelled

    def start(self) -> None:
        if self._idle_unload_seconds() <= 0:
            return
        self._reaper = threading.Thread(target=self._reap_loop, name="asr-idle-reaper", daemon=True)
        self._reaper.start()

    def stop(self) -> None:
        _close_all_live_sessions()
        self._stop_event.set()
        self._cancel_pending_live_futures()
        with self._meta_lock:
            worker = self._job_worker
            if worker is not None:
                self._jobs.put((_PRIORITY_SHUTDOWN, next(self._job_seq), None, None))
        if worker is not None and worker.is_alive():
            worker.join(timeout=2.0)
        self.unload(reason="shutdown")

    def _reap_loop(self) -> None:
        while not self._stop_event.wait(timeout=self._reap_interval):
            _reap_expired_live_sessions()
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
            self._warmed_model_path = None

    def unload(self, reason: str = "manual") -> bool:
        # Cancel queued background live jobs BEFORE waiting on self._lock so manual unload/shutdown
        # never stalls behind pause-time live ASR work.
        self._cancel_pending_live_futures()
        with self._meta_lock:
            self._unload_gen += 1
            self._pending_warmup_path = None
        with self._lock:
            was_loaded = self._model is not None
            self._unload_locked(reason)
            return was_loaded

    def _ensure_loaded_locked(self, path: Path) -> Any:
        if self._model is not None and self._model_path == path:
            with self._meta_lock:
                self._last_used = time.monotonic()
            return self._model
        if self._model is not None:
            self._unload_locked(reason=f"switch to {path.name}")

        with self._meta_lock:
            self._loading_model_path = path

        t0 = time.perf_counter()
        use_tinyasr = _is_tinyasr_path(path)
        log.info("Loading model %s (backend=%s)", path, "tinyasr-cpu" if use_tinyasr else BACKEND_POLICY)
        try:
            if use_tinyasr:
                if tinyasr_backend is None:
                    raise RuntimeError("tinyasr_backend module is unavailable")
                model: Any = tinyasr_backend.TinyAsrModel(path)
            else:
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
        model_label = _model_display_name(model_path)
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
                    "model": model_label,
                    "device": self._loaded_device,
                }
            if model_path in (
                self._loading_model_path,
                self._warmup_inflight_path,
            ):
                # Cancel any superseded pending switch (e.g. A loading -> warmup(B) -> warmup(A))
                # so the worker does not unload A and load B after A finishes.
                if (
                    self._pending_warmup_path is not None
                    and self._pending_warmup_path != model_path
                ):
                    self._pending_warmup_path = None
                return {
                    "status": "loading",
                    "model": model_label,
                }
            if model_path == self._pending_warmup_path:
                return {
                    "status": "loading",
                    "model": model_label,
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
            "model": model_label,
        }

    def _run_warmup_inference_locked(self, model: transcribe_cpp.Model, path: Path) -> None:
        """Run a short silent dummy pass so CUDA kernels and scratch buffers allocate ahead of speech."""
        dummy_pcm = np.zeros(TARGET_SAMPLE_RATE // 2, dtype=np.float32)  # 0.5 s at 16 kHz
        kwargs: dict[str, object] = {}
        eff_lang = _resolve_effective_language(None)
        if eff_lang and eff_lang != "auto":
            supported_langs: set[str] | None = None
            try:
                caps = getattr(model, "capabilities", None)
                langs = getattr(caps, "languages", None) if caps is not None else None
                if langs:
                    supported_langs = {
                        str(code).strip().lower() for code in langs if str(code).strip()
                    }
            except Exception:
                supported_langs = None
            if supported_langs is None and "cohere" in path.name.lower():
                supported_langs = COHERE_V2_LANGUAGES
            if supported_langs is None or eff_lang in supported_langs:
                kwargs["language"] = eff_lang

        t0 = time.perf_counter()
        try:
            with model.session() as session:
                session.run(dummy_pcm, **kwargs)
            dt_ms = (time.perf_counter() - t0) * 1000.0
            log.info("Warmed up CUDA/inference graph for %s in %.0f ms", path.name, dt_ms)
        except Exception:
            log.warning("Dummy warmup inference failed for %s (model remains loaded)", path.name, exc_info=True)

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
                        model = self._ensure_loaded_locked(target)
                        with self._meta_lock:
                            still_valid = not self._stop_event.is_set() and (target_gen == self._unload_gen)
                        if still_valid and self._warmed_model_path != target:
                            self._run_warmup_inference_locked(model, target)
                            self._warmed_model_path = target
                            with self._meta_lock:
                                self._last_used = time.monotonic()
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
            loaded = _model_display_name(self._loaded_model_path) if self._loaded_model_path else None
            idle_for = round(max(0.0, time.monotonic() - self._last_used), 1) if loaded else None
            device = self._loaded_device if loaded else None
            loaded_arch = self._loaded_arch if loaded else None
            loaded_features = list(self._loaded_features) if loaded else []
            active_loading = self._loading_model_path or self._warmup_inflight_path or self._pending_warmup_path
            loading = active_loading is not None
            loading_model = _model_display_name(active_loading) if active_loading else None

        return {
            "model_dir": str(MODEL_DIR),
            "default_model": DEFAULT_MODEL,
            "available_models": [_model_display_name(p) for p in _discover_model_files()],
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
            "capabilities": {
                "live_ws": has_websocket_support(),
                "live_audio_format": "f32le_16k_mono",
            },
        }

    def submit_transcribe(
        self,
        model_path: Path,
        pcm: np.ndarray,
        language: str | None,
        prompt: str | None,
        vocabulary: list[str] | None = None,
        *,
        urgent: bool = True,
    ) -> Future[tuple[str, float, str, bool]]:
        return self._submit_job(
            lambda: self._transcribe_direct(model_path, pcm, language, prompt, vocabulary),
            urgent=urgent,
        )

    def submit_live_piece(
        self,
        model_path: Path,
        pcm_f32_bytes: bytes,
        language: str | None,
        prompt: str | None,
        vocabulary: list[str] | None = None,
        *,
        urgent: bool = False,
    ) -> Future[tuple[str, float]]:
        """Preprocess a raw 16 kHz mono `<f4` live slice and enqueue ASR on the priority worker."""
        if not pcm_f32_bytes or len(pcm_f32_bytes) % 4 != 0:
            done: Future[tuple[str, float]] = Future()
            done.set_result(("", 0.0))
            return done
        raw_pcm = np.frombuffer(pcm_f32_bytes, dtype="<f4")
        if not np.isfinite(raw_pcm).all():
            done = Future()
            done.set_result(("", 0.0))
            return done
        pcm, stats = preprocess_f32_16k_mono(raw_pcm)
        if is_silent_clip(len(pcm), stats["peak"], stats["p95"]):
            done = Future()
            done.set_result(("", 0.0))
            return done

        def _run() -> tuple[str, float]:
            text, elapsed_ms, _used_lang, _retried = self._transcribe_direct(
                model_path, pcm, language, prompt, vocabulary
            )
            return text, elapsed_ms

        return self._submit_job(_run, urgent=urgent)

    def transcribe(
        self,
        model_path: Path,
        pcm: np.ndarray,
        language: str | None,
        prompt: str | None,
        vocabulary: list[str] | None = None,
    ) -> tuple[str, float, str, bool]:
        return self.submit_transcribe(
            model_path, pcm, language, prompt, vocabulary, urgent=True
        ).result()

    def _transcribe_direct(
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

            def _run_once(lang_code: str, *, include_hints: bool = True) -> tuple[str, float, str]:
                kwargs = dict(base_kwargs)
                if not include_hints:
                    kwargs.pop("vocabulary", None)
                    kwargs.pop("prompt", None)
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

            # Guardrail 1: when targeting ZH/EN (not an explicit third language like ko/ja/de),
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

            # Guardrail 2: Qwen3-ASR echoes its `vocabulary` / `prompt` verbatim on non-speech
            # noise/breath slices. Only when output looks like a hint echo, verify via a single
            # hint-free pass: drop if bare output is empty/filler ('嗯。'), or strip leaked suffix.
            has_hints = ("vocabulary" in base_kwargs) or ("prompt" in base_kwargs)
            if has_hints and text and _looks_like_hint_echo(text, clean_vocab, clean_prompt):
                bare_text, bare_ms, _bare_lang = _run_once(used_lang, include_hints=False)
                elapsed_ms += bare_ms
                if _is_non_speech_hallucination(bare_text):
                    log.warning(
                        "Suppressed ASR vocabulary/prompt echo (%d chars; bare=%r)",
                        len(text),
                        bare_text,
                    )
                    text = ""
                else:
                    orig_len = len(_compact_for_echo(text))
                    bare_len = len(_compact_for_echo(bare_text))
                    if (
                        not _looks_like_hint_echo(bare_text, clean_vocab, clean_prompt)
                        and bare_len > 0
                        and orig_len >= bare_len + 4
                        and bare_len < orig_len * 0.75
                    ):
                        log.warning(
                            "Stripped ASR vocabulary/prompt suffix leak (%d -> %d chars)",
                            len(text),
                            len(bare_text),
                        )
                        text = bare_text

            self._warmed_model_path = model_path
            with self._meta_lock:
                self._last_used = time.monotonic()
            return text, elapsed_ms, used_lang, guard_retried


manager = ModelManager()


@dataclass
class LiveDictationEntry:
    session_id: str
    model_path: Path
    req_language: str | None
    effective_language: str
    prompt: str
    vocabulary: list[str]
    session: live_asr.LiveSession
    stopped_at: float | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)

    def snapshot_hints(self) -> tuple[str, list[str]]:
        with self.lock:
            return self.prompt, list(self.vocabulary)

    def update_hints(self, *, prompt: str | None = None, vocabulary: list[str] | None = None) -> bool:
        changed = False
        with self.lock:
            if prompt is not None:
                clean_p = prompt.strip()
                if clean_p != self.prompt:
                    self.prompt = clean_p
                    changed = True
            if vocabulary is not None:
                clean_v = _normalize_vocab_terms(vocabulary, cap=100)
                if clean_v != self.vocabulary:
                    self.vocabulary = clean_v
                    changed = True
        if changed:
            self.session.mark_tail_dirty()
        return changed


_LIVE_LOCK = threading.Lock()
_LIVE_SESSIONS: dict[str, LiveDictationEntry] = {}


def _reap_expired_live_sessions(ttl_sec: float | None = None) -> int:
    limit = LIVE_FINALIZE_TTL_SEC if ttl_sec is None else float(ttl_sec)
    now = time.monotonic()
    expired: list[LiveDictationEntry] = []
    with _LIVE_LOCK:
        for sid, entry in list(_LIVE_SESSIONS.items()):
            if entry.stopped_at is not None and (now - entry.stopped_at) >= limit:
                expired.append(_LIVE_SESSIONS.pop(sid))
    for entry in expired:
        log.debug("Reaping expired live session %s", entry.session_id)
        entry.session.close()
    return len(expired)


def _close_all_live_sessions() -> None:
    with _LIVE_LOCK:
        entries = list(_LIVE_SESSIONS.values())
        _LIVE_SESSIONS.clear()
    for entry in entries:
        entry.session.close()


def _take_live(session_id: str | None) -> LiveDictationEntry | None:
    _reap_expired_live_sessions()
    if not session_id:
        return None
    with _LIVE_LOCK:
        return _LIVE_SESSIONS.pop(session_id.strip(), None)


def _evict_live_if_same(session_id: str, entry: LiveDictationEntry, *, only_if_streaming: bool) -> bool:
    with _LIVE_LOCK:
        cur = _LIVE_SESSIONS.get(session_id)
        if cur is not entry:
            return False
        if only_if_streaming and cur.stopped_at is not None:
            return False
        del _LIVE_SESSIONS[session_id]
    entry.session.close()
    return True


def _is_loopback_host(host: str | None) -> bool:
    if not host:
        return False
    return host in {"127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"}


def _trigger_startup_preload() -> None:
    """Kick off non-blocking background model load + dummy inference on server boot."""
    if not PRELOAD_ON_STARTUP or not MODEL_DIR.is_dir():
        return
    try:
        model_path = resolve_model_path(None)
    except HTTPException:
        log.info("Startup preload skipped: no .gguf model found in %s", MODEL_DIR)
        return
    try:
        res = manager.warmup(model_path)
        log.info("Startup preload scheduled: %s (%s)", model_path.name, res.get("status"))
    except Exception:
        log.warning("Startup preload failed to schedule for %s", model_path.name, exc_info=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    log.info(
        "ASR server starting | model_dir=%s | default=%s | lang=%s | guard=%s | preprocess=%s | idle_unload=%ss | preload=%s | live_ws=%s",
        MODEL_DIR,
        DEFAULT_MODEL,
        DEFAULT_LANGUAGE or "auto",
        LANGUAGE_GUARD,
        AUDIO_PREPROCESS,
        manager._idle_unload_seconds(),
        PRELOAD_ON_STARTUP,
        has_websocket_support(),
    )
    log.info("Available backends: %s", manager.get_backends())
    manager.start()
    _trigger_startup_preload()
    try:
        yield
    finally:
        manager.stop()


app = FastAPI(title="voice-ime local ASR", lifespan=lifespan)


@app.websocket("/v1/live")
async def live_dictation(ws: WebSocket) -> None:
    """Pause-based live recognition over loopback WebSocket (`16kHz mono <f4`).

    Security: rejects ANY `Origin` header (blocks browser CSWSH) and non-loopback clients
    (unless `ASR_ALLOW_REMOTE_LIVE=1`).
    """
    if ws.headers.get("origin") is not None:
        await ws.close(code=1008)
        return
    client_host = ws.client.host if ws.client is not None else None
    if not ALLOW_REMOTE_LIVE and not _is_loopback_host(client_host):
        await ws.close(code=1008)
        return

    _reap_expired_live_sessions()
    with _LIVE_LOCK:
        active_count = len(_LIVE_SESSIONS)
    if active_count >= MAX_LIVE_SESSIONS:
        await ws.close(code=1013)
        return

    await ws.accept()
    loop = asyncio.get_running_loop()
    outbox: asyncio.Queue[tuple[dict[str, Any], asyncio.Event | None]] = asyncio.Queue()

    async def _sender() -> None:
        try:
            while True:
                payload, ack_event = await outbox.get()
                try:
                    await ws.send_json(payload)
                finally:
                    if ack_event is not None:
                        ack_event.set()
        except Exception:
            pass
        finally:
            # Unblock any queued stop waiter if the socket broke or task was cancelled (#44 MF-7).
            while True:
                try:
                    _, pending_ack = outbox.get_nowait()
                except asyncio.QueueEmpty:
                    break
                if pending_ack is not None:
                    pending_ack.set()

    def _post(payload: dict[str, Any]) -> None:
        try:
            loop.call_soon_threadsafe(outbox.put_nowait, (payload, None))
        except RuntimeError:
            pass

    sender_task = asyncio.create_task(_sender())
    entry: LiveDictationEntry | None = None
    session_id = ""
    pending_tail = b""

    try:
        while True:
            try:
                message = await asyncio.wait_for(ws.receive(), timeout=300.0)
            except asyncio.TimeoutError:
                log.info("Live WS idle timeout session=%s", session_id or "-")
                try:
                    await ws.close(code=1000)
                except Exception:
                    pass
                break

            msg_type = message.get("type")
            if msg_type == "websocket.disconnect":
                break

            raw_bytes = message.get("bytes")
            if raw_bytes is not None:
                if entry is None:
                    await ws.close(code=1003)
                    break
                if raw_bytes:
                    combined = pending_tail + raw_bytes
                    aligned = (len(combined) // 4) * 4
                    if aligned > 0:
                        arr = np.frombuffer(combined[:aligned], dtype="<f4")
                        if not np.isfinite(arr).all():
                            log.warning("Rejecting non-finite f32 audio frame on /v1/live session=%s", session_id)
                            _evict_live_if_same(session_id, entry, only_if_streaming=False)
                            await ws.close(code=1003)
                            break
                    pending_tail = combined[aligned:]
                    ok = entry.session.feed(raw_bytes)
                    if not ok:
                        _post({
                            "type": "error",
                            "code": "session_limit",
                            "message": "Max live session duration exceeded",
                        })
                continue

            raw_text = message.get("text")
            if raw_text is None:
                continue
            if len(raw_text) > 65536:
                await ws.close(code=1009)
                break
            try:
                body = json.loads(raw_text)
            except json.JSONDecodeError:
                await ws.close(code=1003)
                break
            if not isinstance(body, dict):
                await ws.close(code=1003)
                break

            kind = body.get("type")
            if kind == "start":
                if entry is not None:
                    await ws.close(code=1003)
                    break
                sid = str(body.get("session") or "").strip()
                fmt = str(body.get("format") or "").strip().lower()
                sr = body.get("sample_rate")
                ch = body.get("channels")
                if (
                    not sid
                    or len(sid) > 128
                    or fmt != "f32le"
                    or sr != TARGET_SAMPLE_RATE
                    or ch != 1
                    or AUDIO_PREPROCESS == "denoise"
                ):
                    await ws.close(code=1003)
                    break

                try:
                    model_path = resolve_model_path(
                        str(body["model"]).strip() if isinstance(body.get("model"), str) else None
                    )
                except HTTPException:
                    await ws.close(code=1011)
                    break

                req_lang = str(body["language"]).strip() if isinstance(body.get("language"), str) else None
                eff_lang = _resolve_effective_language(req_lang)
                clean_prompt = str(body["prompt"]).strip() if isinstance(body.get("prompt"), str) else ""
                raw_vocab = body.get("vocabulary")
                if isinstance(raw_vocab, list):
                    clean_vocab = _normalize_vocab_terms([str(x) for x in raw_vocab], cap=100)
                elif isinstance(raw_vocab, str):
                    clean_vocab = _normalize_vocab_terms(_parse_vocabulary(raw_vocab), cap=100)
                else:
                    clean_vocab = []

                session_id = sid
                holder: list[LiveDictationEntry] = []

                def _submit_live(pcm_bytes: bytes, final: bool) -> Future[tuple[str, float]]:
                    cur_entry = holder[0]
                    cur_prompt, cur_vocab = cur_entry.snapshot_hints()
                    return manager.submit_live_piece(
                        cur_entry.model_path,
                        pcm_bytes,
                        cur_entry.req_language,
                        cur_prompt,
                        cur_vocab,
                        urgent=final,
                    )

                def _on_preview(text: str, pieces: int) -> None:
                    _post({"type": "text", "text": text, "pieces": pieces})

                def _on_quiet(text: str, pieces: int) -> None:
                    _post({"type": "quiet", "text": text, "pieces": pieces})

                def _on_resume() -> None:
                    _post({"type": "resume"})

                live_session = live_asr.LiveSession(
                    _submit_live,
                    on_text=_on_preview,
                    on_quiet=_on_quiet,
                    on_resume=_on_resume,
                    enable_hpf=(AUDIO_PREPROCESS == "gentle"),
                )
                entry = LiveDictationEntry(
                    session_id=sid,
                    model_path=model_path,
                    req_language=req_lang,
                    effective_language=eff_lang,
                    prompt=clean_prompt,
                    vocabulary=clean_vocab,
                    session=live_session,
                )
                holder.append(entry)

                prev_entry: LiveDictationEntry | None = None
                with _LIVE_LOCK:
                    if sid not in _LIVE_SESSIONS and len(_LIVE_SESSIONS) >= MAX_LIVE_SESSIONS:
                        over_limit = True
                    else:
                        over_limit = False
                        prev_entry = _LIVE_SESSIONS.get(sid)
                        _LIVE_SESSIONS[sid] = entry
                if over_limit:
                    entry.session.close()
                    entry = None
                    await ws.close(code=1013)
                    break
                if prev_entry is not None and prev_entry is not entry:
                    prev_entry.session.close()

                # Trigger non-blocking idempotent model warmup as soon as live session starts.
                try:
                    manager.warmup(model_path)
                except Exception:
                    log.exception("Warmup failed during /v1/live start for %s", model_path.name)

            elif kind == "hints" and entry is not None:
                new_prompt = body["prompt"] if isinstance(body.get("prompt"), str) else None
                raw_v = body.get("vocabulary")
                new_vocab: list[str] | None = None
                if isinstance(raw_v, list):
                    new_vocab = [str(x) for x in raw_v]
                elif isinstance(raw_v, str):
                    new_vocab = _parse_vocabulary(raw_v)
                entry.update_hints(prompt=new_prompt, vocabulary=new_vocab)

            elif kind == "stop" and entry is not None:
                entry.stopped_at = time.monotonic()
                stop_ack = asyncio.Event()
                outbox.put_nowait(
                    ({"type": "stopped", "bytes": entry.session.streamed_bytes}, stop_ack)
                )
                try:
                    await asyncio.wait_for(stop_ack.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    pass

            elif kind == "cancel":
                if entry is not None:
                    _evict_live_if_same(session_id, entry, only_if_streaming=False)
                try:
                    await ws.close(code=1000)
                except Exception:
                    pass
                break

    except Exception as exc:
        log.debug("Live WS closed session=%s: %s", session_id or "-", str(exc)[:160])
    finally:
        sender_task.cancel()
        if entry is not None:
            # If the client disconnected WITHOUT sending `stop`, treat it as a cancel and clean up now.
            # If `stop` was sent, keep the session alive in AWAITING_FINALIZE up to LIVE_FINALIZE_TTL_SEC.
            _evict_live_if_same(session_id, entry, only_if_streaming=True)


@app.get("/health")
async def health() -> dict[str, object]:
    return {"status": "ok", **manager.status()}


@app.get("/v1/models")
async def list_models() -> dict[str, object]:
    files = _discover_model_files()
    seen: set[str] = set()
    aliases: list[dict[str, str]] = []
    stems: list[dict[str, str]] = []
    for p in files:
        stem = _model_stem(p)
        alias = _model_alias_for_stem(stem)
        if alias and alias not in seen:
            seen.add(alias)
            aliases.append({"id": alias, "object": "model", "owned_by": "local"})
    for p in files:
        stem = _model_stem(p)
        if stem not in seen:
            seen.add(stem)
            stems.append({"id": stem, "object": "model", "owned_by": "local"})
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


def _try_finalize_live(
    entry: LiveDictationEntry,
    raw_wav: bytes,
    model_path: Path,
    language: str | None,
    clean_prompt: str,
    clean_vocab: list[str],
) -> live_asr.LiveResult | None:
    """Attempt byte-exact live finalization, preserving committed pieces even if late hints differ."""
    if AUDIO_PREPROCESS == "denoise":
        entry.session.close()
        return None
    wav_data = _extract_16k_mono_f32_data(raw_wav)
    eff_lang = _resolve_effective_language(language)
    if (
        wav_data is None
        or entry.model_path != model_path
        or entry.effective_language != eff_lang
    ):
        entry.session.close()
        return None

    live_prompt, live_vocab = entry.snapshot_hints()
    hints_changed = (live_prompt != clean_prompt) or (live_vocab != clean_vocab)

    def _final_tail_submit(pcm_bytes: bytes, final: bool) -> Future[tuple[str, float]]:
        return manager.submit_live_piece(
            model_path,
            pcm_bytes,
            language,
            clean_prompt,
            clean_vocab,
            urgent=final,
        )

    return entry.session.finalize(
        wav_data,
        force_redecode_tail=hints_changed,
        tail_submit=_final_tail_submit if hints_changed else None,
    )


@app.post("/v1/audio/transcriptions")
async def transcribe_audio(
    file: Annotated[UploadFile, File(...)],
    model: Annotated[str | None, Form()] = None,
    language: Annotated[str | None, Form()] = None,
    prompt: Annotated[str | None, Form()] = None,
    vocabulary: Annotated[str | None, Form()] = None,
    temperature: Annotated[str | None, Form()] = None,
    response_format: Annotated[str | None, Form()] = None,
    live_session: Annotated[str | None, Form()] = None,
):
    del temperature  # Accepted for OpenAI/Speaches compatibility; not used by transcribe.cpp GGUF.
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Empty audio upload")

    model_path = resolve_model_path(model)
    clean_prompt = (prompt or "").strip()
    vocab_terms = _normalize_vocab_terms(_parse_vocabulary(vocabulary), cap=100)

    live_entry = _take_live(live_session)
    if live_entry is not None:
        t_live = time.perf_counter()
        live_res = await anyio.to_thread.run_sync(
            _try_finalize_live,
            live_entry,
            raw,
            model_path,
            language,
            clean_prompt,
            vocab_terms,
        )
        if live_res is not None:
            final_ms = (time.perf_counter() - t_live) * 1000.0
            log.info(
                "Transcribed %.2fs -> %d chars in %.0f ms (live pieces=%d, tail_reused=%s, bg_asr=%.0f ms) | model=%s | lang=%s",
                live_res.audio_ms / 1000.0,
                len(live_res.text),
                final_ms,
                live_res.pieces,
                live_res.tail_reused,
                live_res.background_ms,
                model_path.name,
                _resolve_effective_language(language),
            )
            headers = {
                "X-ASR-Live-Used": "1",
                "X-ASR-Live-Pieces": str(live_res.pieces),
                "X-ASR-Live-Tail-Reused": "1" if live_res.tail_reused else "0",
            }
            if response_format == "text":
                return PlainTextResponse(live_res.text, headers=headers)
            return JSONResponse({"text": live_res.text}, headers=headers)

    pcm, stats = await anyio.to_thread.run_sync(decode_audio_to_f32_16k_mono, raw, file.filename)

    duration_s = len(pcm) / float(TARGET_SAMPLE_RATE)
    peak = float(stats["peak"])
    p95 = float(stats["p95"])
    fallback_headers = {"X-ASR-Live-Used": "0", "X-ASR-Live-Pieces": "0", "X-ASR-Live-Tail-Reused": "0"}
    # Skip tiny clips and pure silence/room-noise-only clips (prevents Qwen3-ASR '嗯。' hallucinations
    # on silent mic holds while staying >3.5x below even -51 dBFS whispered speech).
    if is_silent_clip(len(pcm), peak, p95):
        log.info(
            "Skipping tiny/silent audio clip (%.2fs, peak=%.5f, p95=%.5f, decode=%.1fms via %s)",
            duration_s,
            peak,
            p95,
            float(stats["decode_ms"]),
            stats["decode_path"],
        )
        if response_format == "text":
            return PlainTextResponse("", headers=fallback_headers)
        return JSONResponse({"text": ""}, headers=fallback_headers)

    text, elapsed_ms, used_lang, guard_retried = await anyio.to_thread.run_sync(
        manager.transcribe, model_path, pcm, language, clean_prompt, vocab_terms
    )
    rms_db = round(20.0 * math.log10(max(float(stats["rms"]), 1e-6)), 1)
    peak_db = round(20.0 * math.log10(max(peak, 1e-6)), 1)
    hint_parts: list[str] = []
    if clean_prompt:
        hint_parts.append(f"prompt={len(clean_prompt)}ch")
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
        return PlainTextResponse(text, headers=fallback_headers)
    return JSONResponse({"text": text}, headers=fallback_headers)


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("ASR_HOST", "127.0.0.1")
    port = int(os.environ.get("ASR_PORT", "8178"))
    uvicorn.run(app, host=host, port=port, log_level="info")
