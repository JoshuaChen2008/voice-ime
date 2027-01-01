"""Unit and integration tests for voice-ime local ASR server."""

from __future__ import annotations

import http.client
import json
import math
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import uvicorn

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server  # noqa: E402

_HAS_FFMPEG = shutil.which(server.FFMPEG_BIN) is not None


def _make_wav_bytes(
    samples: np.ndarray,
    sample_rate: int,
    *,
    fmt_tag: int = 3,
    bits_per_sample: int = 32,
    extensible: bool = False,
    extra_chunks_before_data: list[tuple[bytes, bytes]] | None = None,
    extra_chunks_after_data: list[tuple[bytes, bytes]] | None = None,
) -> bytes:
    """Build a valid RIFF/WAVE payload in PCM16/24/32 or Float32/64 (or WAVE_FORMAT_EXTENSIBLE)."""
    arr = np.asarray(samples)
    if arr.ndim == 1:
        arr = arr[:, None]
    n_frames, channels = arr.shape

    if fmt_tag == 1 and bits_per_sample == 16:
        pcm_bytes = np.clip(np.round(arr * 32768.0), -32768, 32767).astype("<i2").tobytes()
    elif fmt_tag == 1 and bits_per_sample == 24:
        scaled = np.clip(np.round(arr * 8388608.0), -8388608, 8388607).astype("<i4").ravel()
        raw32 = scaled.view(np.uint8).reshape(-1, 4)
        pcm_bytes = raw32[:, :3].tobytes()
    elif fmt_tag == 1 and bits_per_sample == 32:
        pcm_bytes = np.clip(np.round(arr * 2147483648.0), -2147483648, 2147483647).astype("<i4").tobytes()
    elif fmt_tag == 3 and bits_per_sample == 32:
        pcm_bytes = arr.astype("<f4").tobytes()
    elif fmt_tag == 3 and bits_per_sample == 64:
        pcm_bytes = arr.astype("<f8").tobytes()
    else:
        raise ValueError(f"Unsupported format ({fmt_tag}, {bits_per_sample})")

    block_align = channels * (bits_per_sample // 8)
    byte_rate = sample_rate * block_align

    if extensible:
        subformat = server._GUID_PCM if fmt_tag == 1 else server._GUID_IEEE_FLOAT
        channel_mask = 0x3 if channels == 2 else 0x4
        fmt_payload = (
            struct.pack(
                "<HHIIHHHHI",
                0xFFFE,
                channels,
                sample_rate,
                byte_rate,
                block_align,
                bits_per_sample,
                22,
                bits_per_sample,
                channel_mask,
            )
            + subformat
        )
    else:
        fmt_payload = struct.pack(
            "<HHIIHH",
            fmt_tag,
            channels,
            sample_rate,
            byte_rate,
            block_align,
            bits_per_sample,
        )

    def _chunk(cid: bytes, payload: bytes) -> bytes:
        pad = b"\x00" if (len(payload) & 1) else b""
        return cid + struct.pack("<I", len(payload)) + payload + pad

    parts = [b"WAVE", _chunk(b"fmt ", fmt_payload)]
    for cid, payload in extra_chunks_before_data or []:
        parts.append(_chunk(cid, payload))
    parts.append(_chunk(b"data", pcm_bytes))
    for cid, payload in extra_chunks_after_data or []:
        parts.append(_chunk(cid, payload))

    body = b"".join(parts)
    return b"RIFF" + struct.pack("<I", len(body)) + body


def _signal_metrics(ref: np.ndarray, got: np.ndarray, trim: int = 64) -> tuple[float, float]:
    n = min(len(ref), len(got))
    s = trim if n > 2 * trim + 16 else 0
    e = n - trim if n > 2 * trim + 16 else n
    a = ref[s:e].astype(np.float64)
    b = got[s:e].astype(np.float64)
    corr = float(np.corrcoef(a, b)[0, 1])
    sig_pow = float(np.mean(a * a))
    err_pow = float(np.mean((a - b) ** 2))
    snr_db = 10.0 * math.log10(max(sig_pow, 1e-18) / max(err_pow, 1e-18))
    return corr, snr_db


def _make_test_signal(sample_rate: int, duration_s: float = 1.5, channels: int = 2) -> np.ndarray:
    t = np.arange(int(sample_rate * duration_s), dtype=np.float64) / float(sample_rate)
    # Mix sub-80Hz rumble (35Hz) + speech-band tones (280Hz, 950Hz, 2600Hz)
    base = (
        0.15 * np.sin(2.0 * math.pi * 35.0 * t)
        + 0.25 * np.sin(2.0 * math.pi * 280.0 * t)
        + 0.18 * np.sin(2.0 * math.pi * 950.0 * t)
        + 0.12 * np.sin(2.0 * math.pi * 2600.0 * t)
    )
    if channels == 1:
        return base.astype(np.float32)
    right = (
        0.12 * np.sin(2.0 * math.pi * 35.0 * t + 0.3)
        + 0.22 * np.sin(2.0 * math.pi * 280.0 * t + 0.1)
        + 0.16 * np.sin(2.0 * math.pi * 1100.0 * t)
        + 0.10 * np.sin(2.0 * math.pi * 2600.0 * t - 0.2)
    )
    return np.stack([base, right], axis=1).astype(np.float32)


class FakeSession:
    def __init__(self, transcript: str, record_calls: list[dict[str, object]] | None = None) -> None:
        self._transcript = transcript
        self._record_calls = record_calls

    def __enter__(self) -> FakeSession:
        return self

    def __exit__(self, *_exc) -> None:
        return None

    def run(self, pcm: np.ndarray, **kwargs) -> object:
        del pcm
        if self._record_calls is not None:
            self._record_calls.append(dict(kwargs))

        class _Result:
            def __init__(self, text: str) -> None:
                self.text = text

        return _Result(self._transcript)


class FakeCapabilities:
    def __init__(self, languages: tuple[str, ...]) -> None:
        self.languages = languages


class FakeModel:
    def __init__(
        self,
        path: str,
        device: str = "FakeCUDA",
        transcript: str = "hello world",
        *,
        arch: str = "fake_arch",
        features: set[str] | None = None,
        languages: tuple[str, ...] | None = None,
    ) -> None:
        self.path = path
        self.device = device
        self.arch = arch
        self.closed = False
        self._transcript = transcript
        self._features = set(features or ())
        self.capabilities = FakeCapabilities(languages) if languages is not None else None
        self.run_calls: list[dict[str, object]] = []

    def supports(self, cap: str) -> bool:
        return cap in self._features

    def session(self) -> FakeSession:
        return FakeSession(self._transcript, self.run_calls)

    def close(self) -> None:
        self.closed = True


class WavDecodeTests(unittest.TestCase):
    @unittest.skipUnless(_HAS_FFMPEG, "ffmpeg not available on PATH")
    def test_float32_stereo_48k_matches_ffmpeg_and_anti_aliases(self) -> None:
        sr = 48000
        sig = _make_test_signal(sr, duration_s=1.5, channels=2)
        # Add 12 kHz tone above 16 kHz Nyquist (8 kHz) to verify anti-aliasing.
        t = np.arange(len(sig), dtype=np.float64) / float(sr)
        sig[:, 0] += (0.20 * np.sin(2.0 * math.pi * 12000.0 * t)).astype(np.float32)
        sig[:, 1] += (0.20 * np.sin(2.0 * math.pi * 12000.0 * t)).astype(np.float32)

        raw = _make_wav_bytes(sig, sr, fmt_tag=3, bits_per_sample=32)
        with mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"):
            pcm_mem, stats = server.decode_audio_to_f32_16k_mono(raw, "rec.wav")
            pcm_ff = server._decode_audio_via_ffmpeg(raw, "rec.wav")
            # Apply same conservative gain to ffmpeg raw for apples-to-apples check
            _, ff_peak, ff_p95 = server._measure_pcm(pcm_ff)
            pcm_ff, _ = server._apply_conservative_gain(pcm_ff, ff_peak, ff_p95)

        self.assertEqual(stats["decode_path"], "wav-mem")
        self.assertEqual(len(pcm_mem), len(pcm_ff))
        corr, snr_db = _signal_metrics(pcm_ff, pcm_mem)
        self.assertGreater(corr, 0.9999, f"corr={corr}")
        self.assertGreater(snr_db, 48.0, f"snr_db={snr_db}")

        # Verify pure 12 kHz tone is heavily attenuated (>65 dB) when resampled to 16 kHz.
        hi_tone = (0.5 * np.sin(2.0 * math.pi * 12000.0 * t)).astype(np.float32)
        hi_wav = _make_wav_bytes(hi_tone, sr, fmt_tag=3, bits_per_sample=32)
        with mock.patch.object(server, "AUDIO_PREPROCESS", "off"):
            hi_out, hi_stats = server.decode_audio_to_f32_16k_mono(hi_wav, "hi.wav")
        self.assertEqual(hi_stats["decode_path"], "wav-mem")
        in_rms = float(np.sqrt(np.mean(hi_tone**2)))
        out_rms = float(np.sqrt(np.mean(hi_out[64:-64] ** 2)))
        atten_db = 20.0 * math.log10(in_rms / max(out_rms, 1e-12))
        self.assertGreater(atten_db, 65.0, f"12kHz alias attenuation only {atten_db:.1f} dB")

        # Verify 35 Hz low-frequency rumble is attenuated by the 80 Hz highpass filter.
        lo_tone = (0.5 * np.sin(2.0 * math.pi * 35.0 * t)).astype(np.float32)
        lo_wav = _make_wav_bytes(lo_tone, sr, fmt_tag=3, bits_per_sample=32)
        with mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"):
            lo_hp = server._decode_wav_to_f32_16k_mono(lo_wav)
        assert lo_hp is not None
        lo_in_rms = float(np.sqrt(np.mean(lo_tone**2)))
        lo_out_rms = float(np.sqrt(np.mean(lo_hp[1024:-256] ** 2)))
        hp_atten_db = 20.0 * math.log10(lo_in_rms / max(lo_out_rms, 1e-12))
        # 2nd-order Butterworth HPF at 80 Hz attenuates 35 Hz by ~14.5 dB
        self.assertGreater(hp_atten_db, 12.0)
        self.assertLess(hp_atten_db, 17.0)

    @unittest.skipUnless(_HAS_FFMPEG, "ffmpeg not available on PATH")
    def test_pcm16_various_rates_and_channels_match_ffmpeg(self) -> None:
        cases = [
            (48000, 2),
            (48000, 1),
            (44100, 2),
            (44100, 1),
            (24000, 1),
            (16000, 1),
            (8000, 1),
        ]
        with mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"):
            for sr, ch in cases:
                with self.subTest(sr=sr, ch=ch):
                    sig = _make_test_signal(sr, duration_s=1.0, channels=ch)
                    raw = _make_wav_bytes(sig, sr, fmt_tag=1, bits_per_sample=16)
                    pcm_mem = server._decode_wav_to_f32_16k_mono(raw)
                    self.assertIsNotNone(pcm_mem)
                    assert pcm_mem is not None
                    pcm_ff = server._decode_audio_via_ffmpeg(raw, "pcm16.wav")
                    self.assertEqual(len(pcm_mem), len(pcm_ff))
                    corr, snr_db = _signal_metrics(pcm_ff, pcm_mem)
                    self.assertGreater(corr, 0.9999, f"sr={sr} ch={ch} corr={corr}")
                    self.assertGreater(snr_db, 45.0, f"sr={sr} ch={ch} snr={snr_db}")

    @unittest.skipUnless(_HAS_FFMPEG, "ffmpeg not available on PATH")
    def test_pcm24_pcm32_and_extensible_with_extra_chunks_match_ffmpeg(self) -> None:
        sig = _make_test_signal(48000, duration_s=0.8, channels=2)
        extra_before = [(b"JUNK", b"abc"), (b"fact", struct.pack("<I", len(sig)))]  # odd-length JUNK!
        extra_after = [(b"LIST", b"INFOtest")]

        variants = [
            ("pcm24", dict(fmt_tag=1, bits_per_sample=24, extensible=False)),
            ("pcm32", dict(fmt_tag=1, bits_per_sample=32, extensible=False)),
            ("ext-pcm16", dict(fmt_tag=1, bits_per_sample=16, extensible=True)),
            ("ext-pcm24", dict(fmt_tag=1, bits_per_sample=24, extensible=True)),
            ("ext-f32", dict(fmt_tag=3, bits_per_sample=32, extensible=True)),
        ]
        with mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"):
            for label, kwargs in variants:
                with self.subTest(variant=label):
                    raw = _make_wav_bytes(
                        sig,
                        48000,
                        extra_chunks_before_data=extra_before,
                        extra_chunks_after_data=extra_after,
                        **kwargs,
                    )
                    pcm_mem, stats = server.decode_audio_to_f32_16k_mono(raw, f"{label}.wav")
                    self.assertEqual(stats["decode_path"], "wav-mem")
                    pcm_ff = server._decode_audio_via_ffmpeg(raw, f"{label}.wav")
                    _, ff_peak, ff_p95 = server._measure_pcm(pcm_ff)
                    pcm_ff, _ = server._apply_conservative_gain(pcm_ff, ff_peak, ff_p95)
                    self.assertEqual(len(pcm_mem), len(pcm_ff))
                    corr, snr_db = _signal_metrics(pcm_ff, pcm_mem)
                    self.assertGreater(corr, 0.9999, f"{label} corr={corr}")
                    self.assertGreater(snr_db, 48.0, f"{label} snr={snr_db}")

    def test_empty_wav_data_chunk_handled_without_ffmpeg(self) -> None:
        empty = np.empty((0, 2), dtype=np.float32)
        raw = _make_wav_bytes(empty, 48000, fmt_tag=3, bits_per_sample=32)
        with mock.patch.object(server, "_decode_audio_via_ffmpeg", side_effect=AssertionError("should not call ffmpeg")):
            pcm, stats = server.decode_audio_to_f32_16k_mono(raw, "empty.wav")
        self.assertEqual(len(pcm), 0)
        self.assertEqual(stats["decode_path"], "wav-mem")

    @unittest.skipUnless(_HAS_FFMPEG, "ffmpeg not available on PATH")
    def test_preprocess_off_and_denoise_fallback(self) -> None:
        sig = _make_test_signal(48000, duration_s=0.6, channels=2)
        raw = _make_wav_bytes(sig, 48000, fmt_tag=3, bits_per_sample=32)

        with mock.patch.object(server, "AUDIO_PREPROCESS", "off"):
            pcm_mem, stats = server.decode_audio_to_f32_16k_mono(raw, "off.wav")
            pcm_ff = server._decode_audio_via_ffmpeg(raw, "off.wav")
        self.assertEqual(stats["decode_path"], "wav-mem")
        corr, snr_db = _signal_metrics(pcm_ff, pcm_mem)
        self.assertGreater(corr, 0.9999)
        self.assertGreater(snr_db, 50.0)

        with mock.patch.object(server, "AUDIO_PREPROCESS", "denoise"):
            pcm_dn, stats_dn = server.decode_audio_to_f32_16k_mono(raw, "denoise.wav")
        self.assertEqual(stats_dn["decode_path"], "ffmpeg")
        self.assertGreater(len(pcm_dn), 0)

    @unittest.skipUnless(_HAS_FFMPEG, "ffmpeg not available on PATH")
    def test_non_wav_and_unsupported_wav_fallback_to_ffmpeg(self) -> None:
        # Encode a tiny OGG/Opus or MP3 clip using ffmpeg to verify non-WAV fallback.
        sig = _make_test_signal(16000, duration_s=0.5, channels=1)
        wav_raw = _make_wav_bytes(sig, 16000, fmt_tag=1, bits_per_sample=16)
        proc = subprocess.run(
            [
                server.FFMPEG_BIN,
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                "pipe:0",
                "-f",
                "flac",
                "pipe:1",
            ],
            input=wav_raw,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        flac_bytes = proc.stdout
        with mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"):
            pcm, stats = server.decode_audio_to_f32_16k_mono(flac_bytes, "clip.flac")
        self.assertEqual(stats["decode_path"], "ffmpeg")
        self.assertEqual(len(pcm), 8000)

        # Unsupported WAV variant: 8-bit unsigned PCM -> must fall back to ffmpeg.
        u8_samples = ((sig * 127.0) + 128.0).clip(0, 255).astype(np.uint8).tobytes()
        fmt = struct.pack("<HHIIHH", 1, 1, 16000, 16000, 1, 8)
        body = b"WAVE" + b"fmt " + struct.pack("<I", len(fmt)) + fmt + b"data" + struct.pack("<I", len(u8_samples)) + u8_samples
        u8_wav = b"RIFF" + struct.pack("<I", len(body)) + body
        self.assertIsNone(server._decode_wav_to_f32_16k_mono(u8_wav))
        with mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"):
            pcm_u8, stats_u8 = server.decode_audio_to_f32_16k_mono(u8_wav, "u8.wav")
        self.assertEqual(stats_u8["decode_path"], "ffmpeg")
        self.assertEqual(len(pcm_u8), 8000)

    @unittest.skipUnless(_HAS_FFMPEG, "ffmpeg not available on PATH")
    def test_real_recordings_match_ffmpeg_if_present(self) -> None:
        rec_dir = Path(r"D:\Whispering\data\recordings")
        if not rec_dir.is_dir():
            self.skipTest("D:\\Whispering\\data\\recordings not present")
        wavs = sorted(rec_dir.glob("*.wav"))
        if not wavs:
            self.skipTest("No WAV files in recordings dir")

        with mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"):
            for wav_path in wavs:
                raw = wav_path.read_bytes()
                pcm_mem, stats = server.decode_audio_to_f32_16k_mono(raw, wav_path.name)
                self.assertEqual(stats["decode_path"], "wav-mem", wav_path.name)
                pcm_ff = server._decode_audio_via_ffmpeg(raw, wav_path.name)
                _, ff_peak, ff_p95 = server._measure_pcm(pcm_ff)
                pcm_ff, _ = server._apply_conservative_gain(pcm_ff, ff_peak, ff_p95)
                self.assertEqual(len(pcm_mem), len(pcm_ff), wav_path.name)
                if len(pcm_ff) > 1000:
                    corr, snr_db = _signal_metrics(pcm_ff, pcm_mem)
                    self.assertGreater(corr, 0.9999, f"{wav_path.name}: corr={corr}")
                    self.assertGreater(snr_db, 48.0, f"{wav_path.name}: snr={snr_db}")

    @unittest.skipUnless(_HAS_FFMPEG, "ffmpeg not available on PATH")
    def test_16k_mono_pcm16_takes_zero_resampling_fast_path(self) -> None:
        sig = _make_test_signal(16000, duration_s=1.2, channels=1)
        raw = _make_wav_bytes(sig, 16000, fmt_tag=1, bits_per_sample=16)

        with (
            mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"),
            mock.patch.object(
                server,
                "_polyphase_bank",
                side_effect=AssertionError("16kHz input must not invoke resampler"),
            ),
        ):
            pcm_mem, stats = server.decode_audio_to_f32_16k_mono(raw, "16k_mono.wav")

        self.assertEqual(stats["decode_path"], "wav-mem")
        self.assertEqual(len(pcm_mem), len(sig))

        # Compare against float32-precision ffmpeg HPF (avoiding ffmpeg's default s16p re-quantization).
        proc = subprocess.run(
            [
                server.FFMPEG_BIN,
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                "pipe:0",
                "-af",
                "aformat=sample_fmts=flt,highpass=f=80",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "f32le",
                "-acodec",
                "pcm_f32le",
                "pipe:1",
            ],
            input=raw,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        pcm_ff = np.frombuffer(proc.stdout, dtype=np.float32)
        _, ff_peak, ff_p95 = server._measure_pcm(pcm_ff)
        pcm_ff, _ = server._apply_conservative_gain(pcm_ff, ff_peak, ff_p95)
        corr, snr_db = _signal_metrics(pcm_ff, pcm_mem, trim=0)
        self.assertGreater(corr, 0.999999)
        self.assertGreater(snr_db, 75.0, f"snr_db={snr_db}")

    @unittest.skipUnless(_HAS_FFMPEG, "ffmpeg not available on PATH")
    def test_quiet_45dbfs_parity_48k_f32_and_16k_mono_pcm16(self) -> None:
        # Build quiet ~-45 dBFS 48kHz stereo Float32 speech-band signal + -48 dBFS 16kHz mono PCM16
        # (simulating 0.5*(L+R) downmix from -45 dBFS stereo) and near-silence (-60 dBFS) noise floor.
        sig_48k = _make_test_signal(48000, duration_s=1.2, channels=2)
        cur_rms = float(np.sqrt(np.mean((sig_48k * server._SQRT_HALF).sum(axis=1) ** 2)))
        target_rms = 10.0 ** (-45.0 / 20.0)
        quiet_48k = (sig_48k * (target_rms / cur_rms)).astype(np.float32)
        wav_48k = _make_wav_bytes(quiet_48k, 48000, fmt_tag=3, bits_per_sample=32)

        mono_avg_16k = server._resample_to_16k((quiet_48k[:, 0] + quiet_48k[:, 1]) * np.float32(0.5), 48000)
        wav_16k_pcm16 = _make_wav_bytes(mono_avg_16k, 16000, fmt_tag=1, bits_per_sample=16)

        with mock.patch.object(server, "AUDIO_PREPROCESS", "gentle"):
            # 1) Quiet 48kHz stereo Float32 (-45 dBFS)
            pcm_48_mem, st_48 = server.decode_audio_to_f32_16k_mono(wav_48k, "quiet_48k.wav")
            pcm_48_ff = server._decode_audio_via_ffmpeg(wav_48k, "quiet_48k.wav")
            ff_rms, ff_peak, ff_p95 = server._measure_pcm(pcm_48_ff)
            pcm_48_ff, ff_gain = server._apply_conservative_gain(pcm_48_ff, ff_peak, ff_p95)
            ff_gain_db = round(20.0 * math.log10(ff_gain), 1)

            self.assertEqual(st_48["decode_path"], "wav-mem")
            self.assertAlmostEqual(float(st_48["rms"]), ff_rms, places=5)
            self.assertAlmostEqual(float(st_48["p95"]), ff_p95, places=5)
            self.assertAlmostEqual(float(st_48["gain_db"]), ff_gain_db, places=1)
            self.assertGreater(float(st_48["gain_db"]), 15.6)  # Above old 6x cap
            self.assertLessEqual(float(st_48["gain_db"]), 21.6)  # Within 12x cap
            self.assertLessEqual(float(np.max(np.abs(pcm_48_mem))), 0.921)
            corr48, snr48 = _signal_metrics(pcm_48_ff, pcm_48_mem, trim=32)
            self.assertGreater(corr48, 0.9999)
            self.assertGreater(snr48, 55.0)

            # 2) Quiet 16kHz mono PCM16 (~-48 dBFS after 0.5*(L+R) mixdown)
            pcm_16_mem, st_16 = server.decode_audio_to_f32_16k_mono(wav_16k_pcm16, "quiet_16k.wav")
            proc = subprocess.run(
                [
                    server.FFMPEG_BIN,
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    "pipe:0",
                    "-af",
                    "aformat=sample_fmts=flt,highpass=f=80",
                    "-ac",
                    "1",
                    "-ar",
                    "16000",
                    "-f",
                    "f32le",
                    "-acodec",
                    "pcm_f32le",
                    "pipe:1",
                ],
                input=wav_16k_pcm16,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=True,
            )
            pcm_16_ff = np.frombuffer(proc.stdout, dtype=np.float32)
            ff16_rms, ff16_peak, ff16_p95 = server._measure_pcm(pcm_16_ff)
            pcm_16_ff, ff16_gain = server._apply_conservative_gain(pcm_16_ff, ff16_peak, ff16_p95)
            ff16_gain_db = round(20.0 * math.log10(ff16_gain), 1)

            self.assertEqual(st_16["decode_path"], "wav-mem")
            self.assertAlmostEqual(float(st_16["rms"]), ff16_rms, places=5)
            self.assertAlmostEqual(float(st_16["p95"]), ff16_p95, places=5)
            self.assertAlmostEqual(float(st_16["gain_db"]), ff16_gain_db, places=1)
            self.assertGreater(float(st_16["gain_db"]), 15.6)
            self.assertLessEqual(float(st_16["gain_db"]), 21.6)
            corr16, snr16 = _signal_metrics(pcm_16_ff, pcm_16_mem, trim=0)
            self.assertGreater(corr16, 0.999999)
            self.assertGreater(snr16, 75.0)

            # 3) Silence / low room noise (-60 dBFS, p95 <= 0.004) must remain untouched (+0.0 dB)
            noise = (sig_48k[:, 0] * (10.0 ** (-60.0 / 20.0) / cur_rms)).astype(np.float32)
            wav_noise = _make_wav_bytes(noise, 48000, fmt_tag=3, bits_per_sample=32)
            _, st_noise = server.decode_audio_to_f32_16k_mono(wav_noise, "noise.wav")
            self.assertEqual(st_noise["gain_db"], 0.0)


class ModelManagerConcurrencyTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.model_dir = Path(self._tmpdir.name)
        self.model_a = self.model_dir / "cohere-transcribe-2.0-Q8_0.gguf"
        self.model_b = self.model_dir / "other-model.gguf"
        self.model_a.write_bytes(b"fake-gguf-a")
        self.model_b.write_bytes(b"fake-gguf-b")

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_warmup_idempotency_and_nonblocking_status_during_load(self) -> None:
        load_started = threading.Event()
        release_load = threading.Event()
        created: list[FakeModel] = []

        def fake_model_ctor(path: str, backend: str = "auto") -> FakeModel:
            del backend
            load_started.set()
            self.assertTrue(release_load.wait(timeout=5.0), "load gate timed out")
            m = FakeModel(path)
            created.append(m)
            return m

        mgr = server.ModelManager(idle_unload_seconds=300)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=fake_model_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            t0 = time.perf_counter()
            r1 = mgr.warmup(self.model_a)
            dt_ms = (time.perf_counter() - t0) * 1000.0
            self.assertLess(dt_ms, 50.0)
            self.assertEqual(r1, {"status": "loading", "model": self.model_a.name})

            self.assertTrue(load_started.wait(timeout=2.0), "warmup thread did not start loading")

            # While Model.__init__ holds self._lock, status() MUST return immediately.
            st_t0 = time.perf_counter()
            st = mgr.status()
            st_ms = (time.perf_counter() - st_t0) * 1000.0
            self.assertLess(st_ms, 50.0)
            self.assertIsNone(st["loaded_model"])
            self.assertTrue(st["loading"])
            self.assertEqual(st["loading_model"], self.model_a.name)

            # Repeated warmup calls while loading must deduplicate and not spawn extra loads.
            for _ in range(5):
                r_dup = mgr.warmup(self.model_a)
                self.assertEqual(r_dup, {"status": "loading", "model": self.model_a.name})

            release_load.set()
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                if mgr.status()["loaded_model"] == self.model_a.name and not mgr.status()["loading"]:
                    break
                time.sleep(0.01)

            st_ready = mgr.status()
            self.assertEqual(st_ready["loaded_model"], self.model_a.name)
            self.assertFalse(st_ready["loading"])
            self.assertIsNone(st_ready["loading_model"])
            self.assertEqual(st_ready["device"], "FakeCUDA")
            self.assertEqual(len(created), 1)

            # Warmup when already loaded returns ready and refreshes _last_used.
            with mgr._meta_lock:
                mgr._last_used -= 100.0
            before_refresh = mgr._last_used
            r_ready = mgr.warmup(self.model_a)
            self.assertEqual(
                r_ready,
                {"status": "ready", "model": self.model_a.name, "device": "FakeCUDA"},
            )
            self.assertGreater(mgr._last_used, before_refresh + 50.0)
            self.assertEqual(len(created), 1)
            mgr.stop()

    def test_concurrent_warmup_and_transcribe_reuses_single_load(self) -> None:
        load_started = threading.Event()
        release_load = threading.Event()
        load_count = 0

        def fake_model_ctor(path: str, backend: str = "auto") -> FakeModel:
            nonlocal load_count
            del backend
            load_count += 1
            load_started.set()
            self.assertTrue(release_load.wait(timeout=5.0))
            return FakeModel(path, transcript="你好世界")

        mgr = server.ModelManager(idle_unload_seconds=300)
        pcm = np.full(16000, 0.1, dtype=np.float32)

        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=fake_model_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            mgr.warmup(self.model_a)
            self.assertTrue(load_started.wait(timeout=2.0))

            result_box: dict[str, object] = {}

            def _run_transcribe() -> None:
                result_box["res"] = mgr.transcribe(self.model_a, pcm, language="zh", prompt=None)

            tr_thread = threading.Thread(target=_run_transcribe)
            tr_thread.start()
            time.sleep(0.05)  # Give transcribe thread time to block on self._lock

            # status() must still be non-blocking while transcribe waits on _lock.
            t0 = time.perf_counter()
            st = mgr.status()
            self.assertLess((time.perf_counter() - t0) * 1000.0, 50.0)
            self.assertTrue(st["loading"])

            release_load.set()
            tr_thread.join(timeout=3.0)
            self.assertFalse(tr_thread.is_alive())
            self.assertEqual(load_count, 1)
            text, _elapsed, used_lang, _retried = result_box["res"]  # type: ignore[misc]
            self.assertEqual(text, "你好世界")
            self.assertEqual(used_lang, "zh")
            mgr.stop()

    def test_concurrent_unload_during_warmup(self) -> None:
        load_started = threading.Event()
        release_load = threading.Event()
        created: list[FakeModel] = []

        def fake_model_ctor(path: str, backend: str = "auto") -> FakeModel:
            load_started.set()
            self.assertTrue(release_load.wait(timeout=5.0))
            m = FakeModel(path)
            created.append(m)
            return m

        mgr = server.ModelManager(idle_unload_seconds=300)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=fake_model_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            # Case A: unload called while load is in flight -> waits for lock, then closes loaded model.
            mgr.warmup(self.model_a)
            self.assertTrue(load_started.wait(timeout=2.0))

            unload_result: list[bool] = []
            unload_thread = threading.Thread(target=lambda: unload_result.append(mgr.unload(reason="test")))
            unload_thread.start()
            time.sleep(0.05)
            release_load.set()
            unload_thread.join(timeout=3.0)
            self.assertFalse(unload_thread.is_alive())
            self.assertEqual(unload_result, [True])
            self.assertEqual(len(created), 1)
            self.assertTrue(created[0].closed)
            self.assertIsNone(mgr.status()["loaded_model"])
            self.assertFalse(mgr.status()["loading"])

            # Case B: warmup queued while lock is held, then unload cancels it before load runs.
            load_started.clear()
            with mgr._lock:
                mgr.warmup(self.model_a)
                time.sleep(0.05)  # Worker dequeues and waits on _lock
                with mgr._meta_lock:
                    mgr._unload_gen += 1
                    mgr._pending_warmup_path = None
            time.sleep(0.1)
            self.assertFalse(load_started.is_set(), "cancelled warmup should not load model")
            self.assertIsNone(mgr.status()["loaded_model"])
            self.assertFalse(mgr.status()["loading"])
            mgr.stop()

    def test_idle_unload_after_warmup_and_refresh(self) -> None:
        created: list[FakeModel] = []

        def fake_model_ctor(path: str, backend: str = "auto") -> FakeModel:
            m = FakeModel(path)
            created.append(m)
            return m

        mgr = server.ModelManager(idle_unload_seconds=1, reap_interval=0.05)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=fake_model_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            mgr.start()
            try:
                mgr.warmup(self.model_a)
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline and mgr.status()["loaded_model"] is None:
                    time.sleep(0.01)
                self.assertEqual(mgr.status()["loaded_model"], self.model_a.name)

                # Refresh at ~0.55s; model must stay loaded past original 1.0s mark.
                time.sleep(0.55)
                r = mgr.warmup(self.model_a)
                self.assertEqual(r["status"], "ready")
                time.sleep(0.60)
                self.assertEqual(mgr.status()["loaded_model"], self.model_a.name)

                # Let idle timeout expire (~1.0s from refresh) -> auto-unloaded.
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline and mgr.status()["loaded_model"] is not None:
                    time.sleep(0.05)
                self.assertIsNone(mgr.status()["loaded_model"])
                self.assertTrue(created[0].closed)
            finally:
                mgr.stop()

    def test_warmup_failure_clears_loading_and_allows_retry(self) -> None:
        calls = 0

        def flaky_ctor(path: str, backend: str = "auto") -> FakeModel:
            nonlocal calls
            del backend
            calls += 1
            if calls == 1:
                raise RuntimeError("simulated CUDA OOM")
            return FakeModel(path)

        mgr = server.ModelManager(idle_unload_seconds=300)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=flaky_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            r1 = mgr.warmup(self.model_a)
            self.assertEqual(r1["status"], "loading")
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and mgr.status()["loading"]:
                time.sleep(0.01)
            self.assertFalse(mgr.status()["loading"])
            self.assertIsNone(mgr.status()["loaded_model"])
            self.assertEqual(calls, 1)

            # Retry warmup should succeed cleanly
            r2 = mgr.warmup(self.model_a)
            self.assertEqual(r2["status"], "loading")
            deadline = time.monotonic() + 2.0
            while time.monotonic() < deadline and mgr.status()["loaded_model"] is None:
                time.sleep(0.01)
            self.assertEqual(mgr.status()["loaded_model"], self.model_a.name)
            self.assertFalse(mgr.status()["loading"])
            self.assertEqual(calls, 2)
            mgr.stop()

    def test_warmup_aba_switch_cancels_superseded_pending_model(self) -> None:
        load_started = threading.Event()
        release_load = threading.Event()
        loaded_names: list[str] = []

        def fake_ctor(path: str, backend: str = "auto") -> FakeModel:
            del backend
            name = Path(path).name
            loaded_names.append(name)
            if name == self.model_a.name:
                load_started.set()
                self.assertTrue(release_load.wait(timeout=5.0))
            return FakeModel(path)

        mgr = server.ModelManager(idle_unload_seconds=3600)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=fake_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            try:
                self.assertEqual(mgr.warmup(self.model_a)["status"], "loading")
                self.assertTrue(load_started.wait(timeout=2.0))
                # Queue switch to B while A is still loading, then switch back to A before A finishes
                self.assertEqual(mgr.warmup(self.model_b)["status"], "loading")
                self.assertEqual(mgr.warmup(self.model_a)["status"], "loading")
                release_load.set()
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    st = mgr.status()
                    if st["loaded_model"] == self.model_a.name and not st["loading"]:
                        break
                    time.sleep(0.01)
                time.sleep(0.05)
                st = mgr.status()
                self.assertEqual(st["loaded_model"], self.model_a.name)
                self.assertFalse(st["loading"])
                self.assertEqual(loaded_names, [self.model_a.name])
            finally:
                mgr.stop()


class HttpApiIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.model_dir = Path(self._tmpdir.name)
        self.model_a = self.model_dir / "cohere-transcribe-2.0-Q8_0.gguf"
        self.model_a.write_bytes(b"fake-gguf")

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    @staticmethod
    def _free_port() -> int:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            return int(s.getsockname()[1])

    @staticmethod
    def _http_request(
        port: int,
        method: str,
        path: str,
        body: bytes = b"",
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, object], float]:
        t0 = time.perf_counter()
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10.0)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            dt_ms = (time.perf_counter() - t0) * 1000.0
            return resp.status, json.loads(raw.decode("utf-8")), dt_ms
        finally:
            conn.close()

    def test_http_warmup_variants_and_nonblocking_health_while_transcribe_waits(self) -> None:
        load_started = threading.Event()
        release_load = threading.Event()
        load_count = 0

        def fake_model_ctor(path: str, backend: str = "auto") -> FakeModel:
            nonlocal load_count
            del backend
            load_count += 1
            load_started.set()
            self.assertTrue(release_load.wait(timeout=8.0))
            return FakeModel(path, transcript="测试成功")

        test_mgr = server.ModelManager(idle_unload_seconds=300)
        port = self._free_port()
        config = uvicorn.Config(server.app, host="127.0.0.1", port=port, log_level="warning")
        uvi = uvicorn.Server(config)
        uvi.install_signal_handlers = lambda: None  # type: ignore[method-assign]

        self.assertEqual(server.DEFAULT_MODEL, "Qwen3-ASR-1.7B-Q8_0.gguf")
        self.assertEqual(server.IDLE_UNLOAD_SECONDS, 3600)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server, "DEFAULT_MODEL", self.model_a.name),
            mock.patch.object(server, "PRELOAD_ON_STARTUP", False),
            mock.patch.object(server, "manager", test_mgr),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=fake_model_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            srv_thread = threading.Thread(target=uvi.run, daemon=True)
            srv_thread.start()
            try:
                # Wait for server to bind
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    try:
                        code, _, _ = self._http_request(port, "GET", "/health")
                        if code == 200:
                            break
                    except OSError:
                        time.sleep(0.02)

                # 1. JSON warmup triggers background load
                code, data, dt_ms = self._http_request(
                    port,
                    "POST",
                    "/v1/warmup",
                    body=json.dumps({"model": "cohere-transcribe-2.0"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                )
                self.assertEqual(code, 200)
                self.assertEqual(data, {"status": "loading", "model": self.model_a.name})
                self.assertLess(dt_ms, 100.0)
                self.assertTrue(load_started.wait(timeout=2.0))

                # 2. Form, query, and empty warmup calls all deduplicate cleanly
                for label, path, body, hdrs in [
                    ("form", "/v1/warmup", b"model=cohere-transcribe-2.0", {"Content-Type": "application/x-www-form-urlencoded"}),
                    ("query", "/v1/warmup?model=cohere-transcribe-2.0", b"", {}),
                    ("empty", "/v1/warmup", b"", {}),
                ]:
                    c, d, ms = self._http_request(port, "POST", path, body=body, headers=hdrs)
                    self.assertEqual(c, 200, label)
                    self.assertEqual(d, {"status": "loading", "model": self.model_a.name}, label)
                    self.assertLess(ms, 100.0, label)

                # 3. Start a concurrent /v1/audio/transcriptions request while load is still in progress!
                sig = _make_test_signal(48000, duration_s=0.5, channels=2)
                wav_bytes = _make_wav_bytes(sig, 48000, fmt_tag=3, bits_per_sample=32)
                boundary = "----VoiceImeBoundary"
                mp_body = (
                    f"--{boundary}\r\n"
                    f'Content-Disposition: form-data; name="file"; filename="clip.wav"\r\n'
                    f"Content-Type: audio/wav\r\n\r\n"
                ).encode("utf-8") + wav_bytes + (
                    f"\r\n--{boundary}\r\n"
                    f'Content-Disposition: form-data; name="model"\r\n\r\n'
                    f"cohere-transcribe-2.0\r\n"
                    f"--{boundary}--\r\n"
                ).encode("utf-8")

                tr_box: dict[str, object] = {}

                def _call_transcribe() -> None:
                    tr_box["resp"] = self._http_request(
                        port,
                        "POST",
                        "/v1/audio/transcriptions",
                        body=mp_body,
                        headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                    )

                tr_thread = threading.Thread(target=_call_transcribe)
                tr_thread.start()
                time.sleep(0.1)  # Ensure transcribe request entered server and is waiting on lock

                # 4. GET /health MUST respond immediately (<100ms) even with warmup loading + transcribe waiting!
                h_code, h_data, h_ms = self._http_request(port, "GET", "/health")
                self.assertEqual(h_code, 200)
                self.assertLess(h_ms, 100.0, f"/health blocked for {h_ms:.1f}ms")
                self.assertTrue(h_data["loading"])
                self.assertEqual(h_data["loading_model"], self.model_a.name)
                self.assertIsNone(h_data["loaded_model"])

                # 5. Release load gate -> transcribe finishes and reuses single loaded model
                release_load.set()
                tr_thread.join(timeout=5.0)
                self.assertFalse(tr_thread.is_alive())
                t_code, t_data, _ = tr_box["resp"]  # type: ignore[misc]
                self.assertEqual(t_code, 200)
                self.assertEqual(t_data, {"text": "测试成功"})
                self.assertEqual(load_count, 1)

                # 6. Warmup now returns ready
                r_code, r_data, _ = self._http_request(port, "POST", "/v1/warmup")
                self.assertEqual(r_code, 200)
                self.assertEqual(
                    r_data,
                    {"status": "ready", "model": self.model_a.name, "device": "FakeCUDA"},
                )

                # 7. Unload works cleanly
                u_code, u_data, _ = self._http_request(port, "POST", "/v1/unload")
                self.assertEqual(u_code, 200)
                self.assertEqual(u_data, {"unloaded": True})
            finally:
                uvi.should_exit = True
                srv_thread.join(timeout=5.0)

    def test_multi_model_aliases_switching_capabilities_and_silence_gate(self) -> None:
        qwen_q8 = self.model_dir / "Qwen3-ASR-1.7B-Q8_0.gguf"
        qwen_q4 = self.model_dir / "Qwen3-ASR-1.7B-Q4_K_M.gguf"
        qwen_q8.write_bytes(b"fake-qwen-q8")
        qwen_q4.write_bytes(b"fake-qwen-q4")

        events: list[tuple[str, str]] = []
        created_models: dict[str, FakeModel] = {}

        def fake_model_ctor(path: str, backend: str = "auto") -> FakeModel:
            del backend
            name = Path(path).name
            events.append(("load", name))
            if "qwen3" in name.lower():
                m = FakeModel(
                    path,
                    transcript="qwen-ok",
                    arch="qwen3_asr",
                    features={"context_prompt", "vocabulary"},
                    languages=("zh", "en", "yue", "ja"),
                )
            else:
                m = FakeModel(
                    path,
                    transcript="cohere-ok",
                    arch="cohere_v2",
                    features={"transcript_style", "long_form"},
                    languages=("zh", "en", "ja"),
                )
            orig_close = m.close

            def _tracked_close() -> None:
                events.append(("close", name))
                orig_close()

            m.close = _tracked_close  # type: ignore[method-assign]
            created_models[name] = m
            return m

        test_mgr = server.ModelManager(idle_unload_seconds=300)
        port = self._free_port()
        config = uvicorn.Config(server.app, host="127.0.0.1", port=port, log_level="warning")
        uvi = uvicorn.Server(config)
        uvi.install_signal_handlers = lambda: None  # type: ignore[method-assign]

        self.assertEqual(server.DEFAULT_MODEL, "Qwen3-ASR-1.7B-Q8_0.gguf")
        self.assertEqual(server.IDLE_UNLOAD_SECONDS, 3600)
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server, "DEFAULT_MODEL", self.model_a.name),
            mock.patch.object(server, "PRELOAD_ON_STARTUP", False),
            mock.patch.object(server, "manager", test_mgr),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=fake_model_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            # Alias resolution prefers Q8_0 over Q4_K_M and handles HF-style repo prefix.
            self.assertEqual(server.resolve_model_path("qwen3-asr-1.7b").name, qwen_q8.name)
            self.assertEqual(server.resolve_model_path("Qwen/Qwen3-ASR-1.7B").name, qwen_q8.name)
            self.assertEqual(server.resolve_model_path("Qwen3-ASR-1.7B-Q4_K_M").name, qwen_q4.name)
            self.assertEqual(server.resolve_model_path("cohere-transcribe-2.0").name, self.model_a.name)

            srv_thread = threading.Thread(target=uvi.run, daemon=True)
            srv_thread.start()
            try:
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    try:
                        code, _, _ = self._http_request(port, "GET", "/health")
                        if code == 200:
                            break
                    except OSError:
                        time.sleep(0.02)

                # 1. GET /v1/models lists both aliases and stems cleanly
                code, models_data, _ = self._http_request(port, "GET", "/v1/models")
                self.assertEqual(code, 200)
                ids = [item["id"] for item in models_data["data"]]  # type: ignore[index]
                self.assertIn("cohere-transcribe-2.0", ids)
                self.assertIn("qwen3-asr-1.7b", ids)
                self.assertIn("Qwen3-ASR-1.7B-Q8_0", ids)
                self.assertIn("cohere-transcribe-2.0-Q8_0", ids)
                self.assertEqual(len(ids), len(set(ids)))

                # 2. Load Cohere, then switch to Qwen3 via warmup -> Cohere closes BEFORE Qwen3 loads
                self._http_request(port, "POST", "/v1/warmup?model=cohere-transcribe-2.0")
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    _, h, _ = self._http_request(port, "GET", "/health")
                    if h["loaded_model"] == self.model_a.name and not h["loading"]:
                        break
                    time.sleep(0.02)
                self.assertEqual(h["loaded_arch"], "cohere_v2")

                self._http_request(
                    port,
                    "POST",
                    "/v1/warmup",
                    body=json.dumps({"model": "qwen3-asr-1.7b"}).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                )
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    _, h, _ = self._http_request(port, "GET", "/health")
                    if h["loaded_model"] == qwen_q8.name and not h["loading"]:
                        break
                    time.sleep(0.02)
                self.assertEqual(h["loaded_model"], qwen_q8.name)
                self.assertEqual(h["loaded_arch"], "qwen3_asr")
                self.assertIn("context_prompt", h["loaded_features"])  # type: ignore[operator]
                self.assertIn("vocabulary", h["loaded_features"])  # type: ignore[operator]
                # Verify unload happened strictly before Qwen3 load (no VRAM stacking)
                self.assertEqual(
                    events[:3],
                    [("load", self.model_a.name), ("close", self.model_a.name), ("load", qwen_q8.name)],
                )

                # 3. Transcribe with Qwen3: supports yue, prompt, and vocabulary; ignores unsupported lang
                sig = _make_test_signal(16000, duration_s=0.5, channels=1)
                wav_bytes = _make_wav_bytes(sig, 16000, fmt_tag=3, bits_per_sample=32)
                boundary = "----QwenTestBoundary"

                def _mp(fields: dict[str, str], audio: bytes) -> bytes:
                    chunks = [
                        (
                            f"--{boundary}\r\n"
                            f'Content-Disposition: form-data; name="file"; filename="clip.wav"\r\n'
                            f"Content-Type: audio/wav\r\n\r\n"
                        ).encode("utf-8")
                        + audio
                    ]
                    for k, v in fields.items():
                        chunks.append(
                            f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}'.encode("utf-8")
                        )
                    chunks.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
                    return b"".join(chunks)

                c, d, _ = self._http_request(
                    port,
                    "POST",
                    "/v1/audio/transcriptions",
                    body=_mp(
                        {
                            "model": "qwen3-asr-1.7b",
                            "language": "yue",
                            "prompt": "Agent, LLM",
                            "vocabulary": '["MCP", "热词库"]',
                        },
                        wav_bytes,
                    ),
                    headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                )
                self.assertEqual(c, 200)
                self.assertEqual(d, {"text": "qwen-ok"})
                qwen_call = created_models[qwen_q8.name].run_calls[-1]
                self.assertEqual(qwen_call["language"], "yue")
                self.assertEqual(qwen_call["prompt"], "Agent, LLM")
                self.assertEqual(qwen_call["vocabulary"], ["MCP", "热词库"])

                # Unsupported language falls back cleanly to auto (language omitted)
                c, d, _ = self._http_request(
                    port,
                    "POST",
                    "/v1/audio/transcriptions",
                    body=_mp({"model": "qwen3-asr-1.7b", "language": "xx-unknown"}, wav_bytes),
                    headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                )
                self.assertEqual(c, 200)
                self.assertNotIn("language", created_models[qwen_q8.name].run_calls[-1])

                # 4. 1.5s room-noise clip (p95 ~ 0.001, peak ~ 0.004) skips inference cleanly -> ""
                prev_calls = len(created_models[qwen_q8.name].run_calls)
                rng = np.random.default_rng(42)
                room_noise = rng.normal(0.0, 0.0008, size=24000).clip(-0.004, 0.004).astype(np.float32)
                room_wav = _make_wav_bytes(room_noise, 16000, fmt_tag=3, bits_per_sample=32)
                c, d, _ = self._http_request(
                    port,
                    "POST",
                    "/v1/audio/transcriptions",
                    body=_mp({"model": "qwen3-asr-1.7b"}, room_wav),
                    headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                )
                self.assertEqual(c, 200)
                self.assertEqual(d, {"text": ""})
                self.assertEqual(len(created_models[qwen_q8.name].run_calls), prev_calls)
            finally:
                uvi.should_exit = True
                srv_thread.join(timeout=5.0)

    def test_startup_preload_nonblocking_dummy_inference_alias_alignment_and_1h_keepalive(self) -> None:
        qwen_q8 = self.model_dir / "Qwen3-ASR-1.7B-Q8_0.gguf"
        qwen_q8.write_bytes(b"fake-qwen-q8")

        load_started = threading.Event()
        release_load = threading.Event()
        created: list[FakeModel] = []

        def slow_ctor(path: str, backend: str = "auto") -> FakeModel:
            del backend
            load_started.set()
            self.assertTrue(release_load.wait(timeout=5.0), "preload release gate timed out")
            m = FakeModel(path, transcript="", arch="qwen3_asr", languages=("zh", "en"))
            created.append(m)
            return m

        # Verify default 3600s keepalive when idle_unload_seconds is not overridden
        test_mgr = server.ModelManager()
        port = self._free_port()
        config = uvicorn.Config(server.app, host="127.0.0.1", port=port, log_level="warning")
        uvi = uvicorn.Server(config)
        uvi.install_signal_handlers = lambda: None  # type: ignore[method-assign]

        # Pass an ALIAS ("qwen3-asr-1.7b", not filename) as DEFAULT_MODEL while cohere-transcribe-2.0
        # sorts alphabetically earlier -> must still resolve and preload Qwen3-ASR!
        with (
            mock.patch.object(server, "MODEL_DIR", self.model_dir),
            mock.patch.object(server, "DEFAULT_MODEL", "qwen3-asr-1.7b"),
            mock.patch.object(server, "PRELOAD_ON_STARTUP", True),
            mock.patch.object(server, "manager", test_mgr),
            mock.patch.object(server.transcribe_cpp, "Model", side_effect=slow_ctor),
            mock.patch.object(server.transcribe_cpp, "backends", return_value=["FakeCUDA"]),
        ):
            self.assertEqual(server.resolve_model_path(None).name, qwen_q8.name)
            srv_thread = threading.Thread(target=uvi.run, daemon=True)
            srv_thread.start()
            try:
                # Server lifespan MUST yield immediately and answer /health in O(1) while model loads!
                deadline = time.monotonic() + 5.0
                health: dict[str, object] = {}
                health_ms = 9999.0
                while time.monotonic() < deadline:
                    try:
                        code, health, health_ms = self._http_request(port, "GET", "/health")
                        if code == 200:
                            break
                    except OSError:
                        time.sleep(0.02)

                self.assertTrue(load_started.wait(timeout=2.0), "startup preload never started")
                code, health, health_ms = self._http_request(port, "GET", "/health")
                self.assertEqual(code, 200)
                self.assertLess(health_ms, 100.0, f"/health blocked during startup preload ({health_ms:.1f}ms)")
                self.assertTrue(health["loading"])
                self.assertEqual(health["loading_model"], qwen_q8.name)
                self.assertIsNone(health["loaded_model"])
                self.assertEqual(health["idle_unload_seconds"], 3600)

                release_load.set()
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    _, health, _ = self._http_request(port, "GET", "/health")
                    if health["loaded_model"] == qwen_q8.name and not health["loading"]:
                        break
                    time.sleep(0.02)

                self.assertEqual(health["loaded_model"], qwen_q8.name)
                self.assertFalse(health["loading"])
                self.assertEqual(len(created), 1)
                # Verify dummy warmup inference executed once to warm CUDA kernels
                self.assertEqual(len(created[0].run_calls), 1)
                self.assertEqual(created[0].run_calls[0].get("language"), "zh")

                # Manual /v1/unload still frees VRAM immediately despite 3600s keepalive
                u_code, u_data, _ = self._http_request(port, "POST", "/v1/unload")
                self.assertEqual(u_code, 200)
                self.assertEqual(u_data, {"unloaded": True})
                self.assertTrue(created[0].closed)
                _, health_after, _ = self._http_request(port, "GET", "/health")
                self.assertIsNone(health_after["loaded_model"])
            finally:
                uvi.should_exit = True
                srv_thread.join(timeout=5.0)


class TinyAsrIntegrationTests(unittest.TestCase):
    def test_discover_and_resolve_tinyasr_models_when_available(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            model_dir = Path(td)
            gguf = model_dir / "Qwen3-ASR-1.7B-Q8_0.gguf"
            tzf_gz = model_dir / "tinyasr-zh.tzf.gz"
            tzf_en = model_dir / "tinyasr-en-ru-uk.tzf.gz"
            gguf.write_bytes(b"gguf")
            tzf_gz.write_bytes(b"tzf-zh")
            tzf_en.write_bytes(b"tzf-en")

            fake_backend = mock.MagicMock()
            fake_backend.is_available.return_value = True

            with (
                mock.patch.object(server, "MODEL_DIR", model_dir),
                mock.patch.object(server, "tinyasr_backend", fake_backend),
            ):
                files = server._discover_model_files(model_dir)
                names = [server._model_display_name(p) for p in files]
                self.assertEqual(names, ["Qwen3-ASR-1.7B-Q8_0.gguf", "tinyasr-en-ru-uk", "tinyasr-zh"])
                self.assertEqual(server.resolve_model_path("tinyasr-zh"), tzf_gz)
                self.assertEqual(server.resolve_model_path("tinyasr-zh.tzf.gz"), tzf_gz)
                self.assertEqual(server.resolve_model_path("tinyasr-en-ru-uk"), tzf_en)

            # When tinyasr.dll is unavailable, .tzf/.tzf.gz models are hidden cleanly.
            fake_backend.is_available.return_value = False
            with (
                mock.patch.object(server, "MODEL_DIR", model_dir),
                mock.patch.object(server, "tinyasr_backend", fake_backend),
            ):
                files = server._discover_model_files(model_dir)
                self.assertEqual([p.name for p in files], ["Qwen3-ASR-1.7B-Q8_0.gguf"])
                self.assertEqual(server.resolve_model_path("tinyasr-zh"), gguf)

    def test_model_manager_switches_between_gguf_and_tinyasr(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            model_dir = Path(td)
            gguf = model_dir / "Qwen3-ASR-1.7B-Q8_0.gguf"
            tzf = model_dir / "tinyasr-zh.tzf.gz"
            gguf.write_bytes(b"gguf")
            tzf.write_bytes(b"tzf")

            gguf_instances: list[mock.MagicMock] = []
            tiny_instances: list[mock.MagicMock] = []

            def make_fake_model(bucket: list[mock.MagicMock], arch: str, device: str):
                from types import SimpleNamespace

                def _ctor(*_args, **_kwargs):
                    m = mock.MagicMock()
                    m.arch = arch
                    m.device = device
                    m.supports.side_effect = lambda feat: feat in {"vocabulary", "context_prompt"}
                    m.capabilities = SimpleNamespace(languages=["zh", "en"])
                    sess = mock.MagicMock()
                    sess.__enter__.return_value = sess
                    sess.__exit__.return_value = None
                    sess.run.return_value = SimpleNamespace(text=f"from-{arch}")
                    m.session.return_value = sess
                    bucket.append(m)
                    return m
                return _ctor

            fake_backend = mock.MagicMock()
            fake_backend.is_available.return_value = True
            fake_backend.TinyAsrModel.side_effect = make_fake_model(
                tiny_instances, "tinyasr_zipformer", "CPU (TinyASR INT4, 4T)"
            )

            mgr = server.ModelManager(idle_unload_seconds=0)
            pcm = np.full(16000, 0.1, dtype=np.float32)
            with (
                mock.patch.object(server, "MODEL_DIR", model_dir),
                mock.patch.object(server, "tinyasr_backend", fake_backend),
                mock.patch.object(
                    server.transcribe_cpp,
                    "Model",
                    side_effect=make_fake_model(gguf_instances, "qwen3_asr", "CUDA0"),
                ),
            ):
                try:
                    t1, _, _, _ = mgr.transcribe(tzf, pcm, "zh", "", ["TinyASR"])
                    self.assertEqual(t1, "from-tinyasr_zipformer")
                    self.assertEqual(mgr.status()["loaded_model"], "tinyasr-zh")
                    self.assertEqual(len(tiny_instances), 1)
                    self.assertEqual(len(gguf_instances), 0)

                    t2, _, _, _ = mgr.transcribe(gguf, pcm, "zh", "", [])
                    self.assertEqual(t2, "from-qwen3_asr")
                    self.assertEqual(mgr.status()["loaded_model"], "Qwen3-ASR-1.7B-Q8_0.gguf")
                    tiny_instances[0].close.assert_called_once()
                    self.assertEqual(len(gguf_instances), 1)
                finally:
                    mgr.stop()


from test_live_asr import (  # noqa: E402, F401
    JoinPiecesTests,
    LiveServerIntegrationTests,
    LiveSessionTests,
    PauseDetectorTests,
)


if __name__ == "__main__":
    unittest.main(verbosity=2)
