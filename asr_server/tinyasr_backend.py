"""Optional native Telegram TinyASR backend (pure CPU INT4 Zipformer via ctypes).

Loads `tinyasr.dll` built from `dkaraush/tinyasr` (`--features c-api --crate-type cdylib`)
and exposes a duck-typed `Model` / `Session` interface compatible with `server.py`.
Supports both uncompressed `.tzf` and gzipped `.tzf.gz` model files (plus `silero_vad.onnx`
and optional `tinypar.tpar` under `<model_dir>/tinyasr-assets/` or `<model_dir>/`).
"""

from __future__ import annotations

import ctypes
import gzip
import json
import logging
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

log = logging.getLogger("voice_ime.asr.tinyasr")

TINYASR_SUFFIXES = (".tzf", ".tzf.gz")
DEFAULT_THREADS = max(1, int(os.environ.get("TINYASR_THREADS", "4")))
DEFAULT_BEAM = max(1, int(os.environ.get("TINYASR_BEAM", "4")))
ENABLE_PARA = os.environ.get("TINYASR_PARA", "1").strip().lower() not in {"0", "false", "off", "no"}

_LIB: ctypes.CDLL | None = None
_LIB_SEARCHED = False
_LIB_PATH: Path | None = None


def is_tinyasr_file(path: Path) -> bool:
    name = path.name.lower()
    return name.endswith(".tzf") or name.endswith(".tzf.gz")


def strip_tinyasr_suffix(name: str) -> str:
    low = name.lower()
    if low.endswith(".tzf.gz"):
        return name[:-7]
    if low.endswith(".tzf"):
        return name[:-4]
    return name


def _candidate_dll_paths() -> list[Path]:
    cands: list[Path] = []
    env_dll = os.environ.get("TINYASR_DLL", "").strip()
    if env_dll:
        cands.append(Path(env_dll))
    here = Path(__file__).resolve().parent
    cands.append(here / "tinyasr.dll")
    cands.append(Path(r"D:\Whispering\asr_server\tinyasr.dll"))
    cands.append(Path(r"D:\A1\tinyasr\target\release\tinyasr.dll"))
    return cands


def _configure_signatures(lib: ctypes.CDLL) -> ctypes.CDLL:
    c_void_p = ctypes.c_void_p
    c_char_p = ctypes.c_char_p
    c_uint8_p = ctypes.POINTER(ctypes.c_uint8)
    c_float_p = ctypes.POINTER(ctypes.c_float)
    c_size_t = ctypes.c_size_t
    c_uint32 = ctypes.c_uint32
    c_int = ctypes.c_int
    c_float = ctypes.c_float

    lib.tinyasr_version.argtypes = []
    lib.tinyasr_version.restype = c_uint32

    lib.tinyasr_load.argtypes = [c_uint8_p, c_size_t, c_uint8_p, c_size_t, c_char_p, c_size_t]
    lib.tinyasr_load.restype = c_void_p

    lib.tinyasr_load_file.argtypes = [c_char_p, c_char_p, c_char_p, c_size_t]
    lib.tinyasr_load_file.restype = c_void_p

    lib.tinyasr_set_para.argtypes = [c_void_p, c_uint8_p, c_size_t, c_char_p, c_size_t]
    lib.tinyasr_set_para.restype = c_int

    lib.tinyasr_set_para_file.argtypes = [c_void_p, c_char_p, c_char_p, c_size_t]
    lib.tinyasr_set_para_file.restype = c_int

    lib.tinyasr_free.argtypes = [c_void_p]
    lib.tinyasr_free.restype = None

    lib.tinyasr_set_threads.argtypes = [c_void_p, c_uint32]
    lib.tinyasr_set_threads.restype = None

    lib.tinyasr_lang_count.argtypes = [c_void_p]
    lib.tinyasr_lang_count.restype = c_uint32

    lib.tinyasr_lang.argtypes = [c_void_p, c_uint32]
    lib.tinyasr_lang.restype = c_char_p

    lib.tinyasr_file_new.argtypes = [c_void_p, c_char_p, c_uint32, c_char_p, c_size_t]
    lib.tinyasr_file_new.restype = c_void_p

    lib.tinyasr_file_set_context.argtypes = [c_void_p, c_char_p, c_char_p, c_char_p, c_float]
    lib.tinyasr_file_set_context.restype = None

    lib.tinyasr_file_push.argtypes = [c_void_p, c_float_p, c_size_t]
    lib.tinyasr_file_push.restype = None

    lib.tinyasr_file_finish.argtypes = [c_void_p]
    lib.tinyasr_file_finish.restype = None

    lib.tinyasr_file_next.argtypes = [c_void_p]
    lib.tinyasr_file_next.restype = c_char_p

    lib.tinyasr_file_free.argtypes = [c_void_p]
    lib.tinyasr_file_free.restype = None
    return lib


def get_library() -> ctypes.CDLL | None:
    global _LIB, _LIB_SEARCHED, _LIB_PATH
    if _LIB_SEARCHED:
        return _LIB
    _LIB_SEARCHED = True
    for cand in _candidate_dll_paths():
        if not cand.is_file():
            continue
        try:
            lib = _configure_signatures(ctypes.CDLL(str(cand)))
            ver = int(lib.tinyasr_version())
            _LIB = lib
            _LIB_PATH = cand
            log.info("Loaded TinyASR native library %s (API v%d)", cand, ver)
            return _LIB
        except Exception:
            log.warning("Failed loading TinyASR DLL at %s", cand, exc_info=True)
    return None


def is_available() -> bool:
    return get_library() is not None


def _find_companion(model_path: Path, names: tuple[str, ...]) -> Path | None:
    parent = model_path.parent
    search_dirs = [
        parent / "tinyasr-assets",
        parent,
        Path(r"D:\A1\tinyasr\models-unpacked"),
        Path(r"D:\A1\tinyasr\models"),
    ]
    for d in search_dirs:
        if not d.is_dir():
            continue
        for name in names:
            p = d / name
            if p.is_file():
                return p
    return None


def _read_maybe_gzip(path: Path) -> bytes:
    raw = path.read_bytes()
    if path.name.lower().endswith(".gz"):
        return gzip.decompress(raw)
    return raw


def _format_words_json(pieces: list[list[dict[str, Any]]]) -> str:
    out: list[str] = []
    first = True
    for words in pieces:
        for w in words:
            text = str(w.get("text") or "")
            if not text:
                continue
            join = bool(w.get("join", False))
            if not first and not join and not text.startswith("\n") and (not out or not out[-1].endswith("\n")):
                out.append(" ")
            out.append(text)
            first = False
    return "".join(out).strip()


@dataclass
class _Capabilities:
    languages: list[str]


@dataclass
class _Result:
    text: str


class _TinyAsrSession:
    def __init__(self, model: TinyAsrModel) -> None:
        self._model = model

    def __enter__(self) -> _TinyAsrSession:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        return None

    def run(
        self,
        pcm: np.ndarray,
        *,
        language: str | None = None,
        prompt: str | None = None,
        vocabulary: list[str] | None = None,
        **_extra: Any,
    ) -> _Result:
        text = self._model._transcribe(
            pcm,
            language=language,
            prompt=prompt,
            vocabulary=vocabulary,
        )
        return _Result(text=text)


class TinyAsrModel:
    """Drop-in adapter matching the subset of `transcribe_cpp.Model` used by `server.py`."""

    def __init__(self, model_path: str | Path, *, threads: int | None = None) -> None:
        lib = get_library()
        if lib is None:
            raise RuntimeError("tinyasr.dll not found; cannot load TinyASR model")

        path = Path(model_path)
        vad_path = _find_companion(path, ("silero_vad.onnx", "silero_vad.onnx.gz"))
        if vad_path is None:
            raise RuntimeError(
                f"Missing silero_vad.onnx for TinyASR (looked in {path.parent / 'tinyasr-assets'} and {path.parent})"
            )

        err_buf = ctypes.create_string_buffer(512)
        use_memory_load = path.name.lower().endswith(".gz") or vad_path.name.lower().endswith(".gz")
        if use_memory_load:
            asr_bytes = _read_maybe_gzip(path)
            vad_bytes = _read_maybe_gzip(vad_path)
            asr_arr = (ctypes.c_uint8 * len(asr_bytes)).from_buffer_copy(asr_bytes)
            vad_arr = (ctypes.c_uint8 * len(vad_bytes)).from_buffer_copy(vad_bytes)
            handle = lib.tinyasr_load(asr_arr, len(asr_bytes), vad_arr, len(vad_bytes), err_buf, len(err_buf))
        else:
            handle = lib.tinyasr_load_file(
                str(path).encode("utf-8"),
                str(vad_path).encode("utf-8"),
                err_buf,
                len(err_buf),
            )

        if not handle:
            msg = err_buf.value.decode("utf-8", errors="replace") or "unknown load error"
            raise RuntimeError(f"tinyasr_load failed for {path.name}: {msg}")

        self._lib = lib
        self._handle: int | None = int(handle)
        self._path = path
        n_threads = max(1, int(threads if threads is not None else DEFAULT_THREADS))
        lib.tinyasr_set_threads(self._handle, n_threads)

        if ENABLE_PARA:
            para_path = _find_companion(path, ("tinypar.tpar", "tinypar.tpar.gz"))
            if para_path is not None:
                try:
                    if para_path.name.lower().endswith(".gz"):
                        para_bytes = _read_maybe_gzip(para_path)
                        para_arr = (ctypes.c_uint8 * len(para_bytes)).from_buffer_copy(para_bytes)
                        ok = lib.tinyasr_set_para(self._handle, para_arr, len(para_bytes), err_buf, len(err_buf))
                    else:
                        ok = lib.tinyasr_set_para_file(
                            self._handle, str(para_path).encode("utf-8"), err_buf, len(err_buf)
                        )
                    if not ok:
                        log.warning(
                            "tinyasr_set_para failed: %s",
                            err_buf.value.decode("utf-8", errors="replace"),
                        )
                except Exception:
                    log.warning("Failed enabling tinypar from %s", para_path, exc_info=True)

        count = int(lib.tinyasr_lang_count(self._handle))
        raw_langs: list[str] = []
        for i in range(count):
            ptr = lib.tinyasr_lang(self._handle, i)
            if ptr:
                raw_langs.append(ptr.decode("utf-8", errors="replace"))
        self._raw_langs = raw_langs or ["zh-Hans"]

        cap_langs: set[str] = set()
        for code in self._raw_langs:
            low = code.lower()
            cap_langs.add(low)
            if "-" in low:
                cap_langs.add(low.split("-", 1)[0])
        self.capabilities = _Capabilities(languages=sorted(cap_langs))
        self.device = f"CPU (TinyASR INT4, {n_threads}T)"
        self.arch = "tinyasr_zipformer"

    def supports(self, feature: str) -> bool:
        return feature in {"vocabulary", "context_prompt"}

    def session(self) -> _TinyAsrSession:
        return _TinyAsrSession(self)

    def _resolve_lang(self, requested: str | None) -> str:
        req = (requested or "").strip().lower().replace("_", "-")
        if not req or req == "auto":
            return self._raw_langs[0]
        # Exact match first
        for code in self._raw_langs:
            if code.lower() == req:
                return code
        # Traditional Chinese hints
        if req in {"zh-tw", "zh-hk", "zh-mo", "zh-hant"}:
            for code in self._raw_langs:
                if code.lower() == "zh-hant":
                    return code
        # Base language prefix match (e.g. "zh" -> "zh-Hans", "en" -> "en")
        base = req.split("-", 1)[0]
        for code in self._raw_langs:
            if code.lower().split("-", 1)[0] == base:
                return code
        return self._raw_langs[0]

    def _transcribe(
        self,
        pcm: np.ndarray,
        *,
        language: str | None = None,
        prompt: str | None = None,
        vocabulary: list[str] | None = None,
    ) -> str:
        if not self._handle:
            raise RuntimeError("TinyAsrModel is closed")

        arr = np.ascontiguousarray(pcm, dtype=np.float32)
        if arr.size == 0:
            return ""

        lang_code = self._resolve_lang(language)
        err_buf = ctypes.create_string_buffer(512)
        f_handle = self._lib.tinyasr_file_new(
            self._handle,
            lang_code.encode("utf-8"),
            DEFAULT_BEAM,
            err_buf,
            len(err_buf),
        )
        if not f_handle:
            msg = err_buf.value.decode("utf-8", errors="replace") or "tinyasr_file_new failed"
            raise RuntimeError(f"TinyASR failed starting transcription ({lang_code}): {msg}")

        try:
            vocab_str = ", ".join(t.strip() for t in (vocabulary or []) if t and t.strip())
            prompt_str = (prompt or "").strip()
            if vocab_str or prompt_str:
                self._lib.tinyasr_file_set_context(
                    f_handle,
                    vocab_str.encode("utf-8") if vocab_str else None,
                    prompt_str.encode("utf-8") if prompt_str else None,
                    None,
                    ctypes.c_float(0.0),  # 0.0 => library default score (1.5)
                )

            ptr = arr.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            self._lib.tinyasr_file_push(f_handle, ptr, int(arr.size))
            self._lib.tinyasr_file_finish(f_handle)

            pieces: list[list[dict[str, Any]]] = []
            while True:
                raw_json = self._lib.tinyasr_file_next(f_handle)
                if not raw_json:
                    break
                decoded = raw_json.decode("utf-8", errors="replace")
                if not decoded:
                    continue
                parsed = json.loads(decoded)
                if isinstance(parsed, list) and parsed:
                    pieces.append(parsed)
            return _format_words_json(pieces)
        finally:
            self._lib.tinyasr_file_free(f_handle)

    def close(self) -> None:
        handle = self._handle
        self._handle = None
        if handle:
            self._lib.tinyasr_free(handle)

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass
