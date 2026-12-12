"""
WASAPI System Audio Loopback Track for TouchDesk Host v1.2.3.
Captures live Windows playback audio via PyAudioWPatch (WASAPI Loopback),
resamples to 48 kHz stereo s16 20ms (960-sample) WebRTC Opus frames via PyAV,
consumes 0% audio capture CPU while disabled, and auto-recovers on HDMI/device wake.
"""

from __future__ import annotations

import asyncio
from fractions import Fraction
import threading
import time
from typing import Optional

import av
import numpy as np
from aiortc import MediaStreamTrack

try:
    import pyaudiowpatch as pyaudio
except Exception:
    pyaudio = None


TARGET_SAMPLE_RATE = 48000
SAMPLES_PER_FRAME = 960  # 20ms @ 48 kHz
TARGET_CHANNELS = 2
BYTES_PER_FRAME = SAMPLES_PER_FRAME * TARGET_CHANNELS * 2  # s16 interleaved = 3840 bytes
MAX_BUFFER_BYTES = BYTES_PER_FRAME * 5  # Cap audio buffer at 100ms to keep latency ultra-low

_CHANNEL_LAYOUTS = {
    1: "mono",
    2: "stereo",
    4: "quad",
    6: "5.1",
    8: "7.1",
}


def _probe_wasapi_loopback_available() -> bool:
    """Return True if a default Windows WASAPI loopback playback device is available."""
    if pyaudio is None:
        return False
    pa = None
    try:
        pa = pyaudio.PyAudio()
        dev = pa.get_default_wasapi_loopback()
        return bool(dev and int(dev.get("maxInputChannels", 0)) > 0)
    except Exception:
        return False
    finally:
        if pa is not None:
            try:
                pa.terminate()
            except Exception:
                pass


class WasapiLoopbackAudioTrack(MediaStreamTrack):
    """
    aiortc MediaStreamTrack streaming live Windows system audio over WebRTC.
    Starts disabled (False) by default to guarantee 0% capture CPU until enabled
    by the remote client.
    """

    kind = "audio"

    def __init__(self) -> None:
        super().__init__()
        self._enabled = False
        self._closed = False
        self._lock = threading.Lock()
        self._pcm_buf = bytearray()

        self._pa = None
        self._stream = None
        self._resampler: Optional[av.AudioResampler] = None
        self._src_rate = TARGET_SAMPLE_RATE
        self._src_channels = TARGET_CHANNELS
        self._src_layout = "stereo"

        self._pts = 0
        self._next_frame_at: Optional[float] = None
        self._available_cached: Optional[bool] = None
        self._last_callback_at: float = 0.0
        self._reopen_attempted: bool = False
        self._reopening: bool = False
        self._silence_arr = np.zeros((1, SAMPLES_PER_FRAME * TARGET_CHANNELS), dtype=np.int16)

    @property
    def available(self) -> bool:
        if not self._available_cached:
            self._available_cached = _probe_wasapi_loopback_available()
        return bool(self._available_cached)

    @property
    def enabled(self) -> bool:
        return self._enabled

    def set_enabled(self, enabled: bool) -> bool:
        """Enable or disable live WASAPI loopback capture on demand."""
        want = bool(enabled)
        with self._lock:
            if self._closed:
                self._enabled = False
                return False
            if want == self._enabled:
                return self._enabled
            if want:
                # Re-probe device availability whenever enabling (do not stick on cached False)
                self._available_cached = None
                self._reopen_attempted = False
                started = self._start_stream_locked()
                self._enabled = started
                self._pcm_buf.clear()
                return self._enabled
            self._enabled = False
            self._stop_stream_locked()
            self._pcm_buf.clear()
            return False

    def _start_stream_locked(self) -> bool:
        if pyaudio is None:
            return False
        self._stop_stream_locked()
        pa = None
        stream = None
        try:
            pa = pyaudio.PyAudio()
            dev = pa.get_default_wasapi_loopback()
            if not dev:
                pa.terminate()
                pa = None
                self._available_cached = False
                return False

            channels = max(1, int(dev.get("maxInputChannels", 2)))
            rate = max(8000, int(round(float(dev.get("defaultSampleRate", TARGET_SAMPLE_RATE)))))
            frames_per_buffer = max(256, int(round(rate * 0.02)))  # ~20ms callback

            self._src_rate = rate
            self._src_channels = channels
            self._src_layout = _CHANNEL_LAYOUTS.get(channels, "stereo")
            self._resampler = av.AudioResampler(
                format="s16",
                layout="stereo",
                rate=TARGET_SAMPLE_RATE,
            )

            stream = pa.open(
                format=pyaudio.paInt16,
                channels=channels,
                rate=rate,
                input=True,
                input_device_index=int(dev["index"]),
                frames_per_buffer=frames_per_buffer,
                stream_callback=self._on_audio_callback,
            )
            stream.start_stream()
            self._pa = pa
            self._stream = stream
            self._available_cached = True
            self._last_callback_at = time.monotonic()
            return True
        except Exception:
            if stream is not None:
                try:
                    if stream.is_active():
                        stream.stop_stream()
                except Exception:
                    pass
                try:
                    stream.close()
                except Exception:
                    pass
            if pa is not None:
                try:
                    pa.terminate()
                except Exception:
                    pass
            self._stop_stream_locked()
            self._available_cached = False
            return False

    def _reopen_stream_safe(self) -> None:
        with self._lock:
            if self._closed or not self._enabled:
                self._reopening = False
                return
            try:
                started = self._start_stream_locked()
                if started:
                    self._pcm_buf.clear()
                    self._last_callback_at = time.monotonic()
            finally:
                self._reopening = False

    def _stop_stream_locked(self) -> None:
        stream = self._stream
        pa = self._pa
        self._stream = None
        self._pa = None
        self._resampler = None
        if stream is not None:
            try:
                if stream.is_active():
                    stream.stop_stream()
            except Exception:
                pass
            try:
                stream.close()
            except Exception:
                pass
        if pa is not None:
            try:
                pa.terminate()
            except Exception:
                pass

    def _on_audio_callback(self, in_data: bytes, frame_count: int, _time_info, _status):
        if self._closed or not self._enabled or not in_data:
            return (None, pyaudio.paContinue if pyaudio else 0)
        self._last_callback_at = time.monotonic()
        self._reopen_attempted = False
        try:
            raw = np.frombuffer(in_data, dtype=np.int16)
            channels = self._src_channels
            if raw.size < channels:
                return (None, pyaudio.paContinue)
            usable = (raw.size // channels) * channels
            raw = raw[:usable]

            if channels in _CHANNEL_LAYOUTS:
                arr = raw.reshape(1, usable)
                layout = self._src_layout
            else:
                # Downmix unusual multi-channel layouts safely to stereo
                multi = raw.reshape(-1, channels)
                stereo = multi[:, :2].astype(np.int16, copy=True)
                arr = stereo.reshape(1, -1)
                layout = "stereo"

            frame = av.AudioFrame.from_ndarray(arr, format="s16", layout=layout)
            frame.sample_rate = self._src_rate

            resampler = self._resampler
            if resampler is None:
                return (None, pyaudio.paContinue)

            out_frames = resampler.resample(frame)
            if not out_frames:
                return (None, pyaudio.paContinue)

            with self._lock:
                if not self._enabled or self._closed:
                    return (None, pyaudio.paContinue)
                for of in out_frames:
                    plane_bytes = bytes(of.planes[0])
                    if plane_bytes:
                        self._pcm_buf.extend(plane_bytes)
                if len(self._pcm_buf) > MAX_BUFFER_BYTES:
                    # Drop oldest samples to keep live playback latency crisp
                    del self._pcm_buf[: len(self._pcm_buf) - MAX_BUFFER_BYTES]
        except Exception:
            pass
        return (None, pyaudio.paContinue)

    def _make_silence_frame(self) -> av.AudioFrame:
        frame = av.AudioFrame.from_ndarray(self._silence_arr, format="s16", layout="stereo")
        frame.sample_rate = TARGET_SAMPLE_RATE
        return frame

    async def recv(self) -> av.AudioFrame:
        if self._closed:
            raise asyncio.CancelledError("Audio track stopped")

        now = time.perf_counter()
        if self._next_frame_at is None:
            self._next_frame_at = now
        self._next_frame_at += 0.020
        delay = self._next_frame_at - now
        if delay > 0.0:
            await asyncio.sleep(delay)
        elif delay < -0.1:
            # Re-anchor clock after any scheduler stall
            self._next_frame_at = time.perf_counter()

        chunk: Optional[bytes] = None
        need_reopen = False
        if self._enabled:
            with self._lock:
                if len(self._pcm_buf) >= BYTES_PER_FRAME:
                    chunk = bytes(self._pcm_buf[:BYTES_PER_FRAME])
                    del self._pcm_buf[:BYTES_PER_FRAME]
                elif (
                    not self._reopen_attempted
                    and not self._reopening
                    and self._last_callback_at > 0.0
                    and (time.monotonic() - self._last_callback_at) > 2.0
                ):
                    self._reopen_attempted = True
                    self._reopening = True
                    need_reopen = True

        if need_reopen:
            asyncio.create_task(asyncio.to_thread(self._reopen_stream_safe))

        if chunk is not None:
            arr = np.frombuffer(chunk, dtype=np.int16).reshape(1, SAMPLES_PER_FRAME * TARGET_CHANNELS)
            frame = av.AudioFrame.from_ndarray(arr, format="s16", layout="stereo")
            frame.sample_rate = TARGET_SAMPLE_RATE
        else:
            frame = self._make_silence_frame()

        frame.pts = self._pts
        frame.time_base = Fraction(1, TARGET_SAMPLE_RATE)
        self._pts += SAMPLES_PER_FRAME
        return frame

    def stop(self) -> None:
        with self._lock:
            self._closed = True
            self._enabled = False
            self._stop_stream_locked()
            self._pcm_buf.clear()
        super().stop()
