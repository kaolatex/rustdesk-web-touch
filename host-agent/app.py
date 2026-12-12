"""
TouchDesk Host — Ultra-Low-Latency Standalone Windows WebRTC P2P Host Agent
- DXGI Desktop Duplication (dxcam, ~3-5ms capture) with automatic GDI (mss) fallback
- FFmpeg SIMD libswscale single-pass resize + YUV420p conversion
- True zero-latency H.264 (NVENC/QSV/AMF auto-probe -> libx264 ultrafast sliced-threads ~2ms)
- Dual WebRTC DataChannel support: 'fast' (unordered, 0-retransmit) for mouse/ping + 'input' (reliable)
- Live Resolution Switching during active session (Auto / 1080p / 720p / 540p) without reconnecting
- Auto-Adaptive Latency Governor keeps ping & input near 0ms on any CPU spec
- Single-Instance Mutex + Minimalist Monochrome GUI + System Tray
"""

import asyncio
import ctypes
from ctypes import wintypes
import fractions
import json
import os
import random
import secrets
import string
import sys
import threading
import time
from pathlib import Path
from typing import Callable, Dict, Optional

import av
import mss
import numpy as np
from PIL import Image, ImageDraw
import pystray
import tkinter as tk
from tkinter import messagebox, simpledialog
import websockets
from aiortc import (
    RTCConfiguration,
    RTCIceServer,
    RTCPeerConnection,
    RTCSessionDescription,
    VideoStreamTrack,
)
import aiortc.codecs.h264 as _h264_codec
import aiortc.codecs.vpx as _vpx_codec
from aiortc.rtcrtpsender import RTCRtpSender
from aiortc.sdp import candidate_from_sdp

try:
    import dxcam as _dxcam
except Exception:
    _dxcam = None

from clipboard_win32 import get_clipboard_text, set_clipboard_text, set_prevent_sleep
from messages import APP_VERSION, MESSAGES
from updater import check_for_update, download_and_apply_update
from win_service import (
    INSTALLED_EXE,
    PROGRAM_DATA_DIR,
    install_service,
    is_service_running,
    run_as_windows_service,
    switch_to_input_desktop,
)

DEFAULT_SIGNAL_URL = "wss://rustdesk-touch-signal.kaov8v5.workers.dev"

# Resolution & bitrate presets
RES_PRESETS = {
    "1080p": (1920, 5_000_000),
    "720p": (1280, 3_200_000),
    "540p": (960, 1_800_000),
}

# Boost WebRTC encoder bitrate ceilings for sharp desktop text
_h264_codec.DEFAULT_BITRATE = 4_500_000
_h264_codec.MIN_BITRATE = 1_200_000
_h264_codec.MAX_BITRATE = 8_000_000
_vpx_codec.DEFAULT_BITRATE = 4_500_000
_vpx_codec.MIN_BITRATE = 1_200_000
_vpx_codec.MAX_BITRATE = 8_000_000


def _install_fast_h264_encoder():
    """
    Patch aiortc's H264Encoder:
    1) Auto-probe GPU Hardware H.264 (NVENC -> QSV -> AMF with nv12)
    2) Fallback to libx264 ultrafast + zerolatency + sliced-threads (~2-3ms encode)
    3) Supports instant live resolution changes when frame.width/height changes
    """
    hw_candidates = [
        ("h264_nvenc", "nv12", {"preset": "p1", "tune": "ull", "zerolatency": "1"}),
        ("h264_qsv", "nv12", {"preset": "veryfast", "look_ahead": "0"}),
        ("h264_amf", "nv12", {"usage": "ultralowlatency", "quality": "speed"}),
    ]

    def _fast_encode_frame(self, frame: av.VideoFrame, force_keyframe: bool):
        if self.codec and (
            frame.width != self.codec.width
            or frame.height != self.codec.height
            or abs(self.target_bitrate - self.codec.bit_rate) / max(1, self.codec.bit_rate) > 0.2
        ):
            self.reset()
            force_keyframe = True

        if force_keyframe:
            frame.pict_type = av.video.frame.PictureType.I
        else:
            frame.pict_type = av.video.frame.PictureType.NONE

        if self.codec is None:
            codec = None
            for hw_name, pix_fmt, opts in hw_candidates:
                try:
                    hw = av.CodecContext.create(hw_name, "w")
                    hw.width = frame.width
                    hw.height = frame.height
                    hw.bit_rate = self.target_bitrate
                    hw.pix_fmt = pix_fmt
                    hw.framerate = fractions.Fraction(_h264_codec.MAX_FRAME_RATE, 1)
                    hw.time_base = fractions.Fraction(1, _h264_codec.MAX_FRAME_RATE)
                    hw.options = opts
                    hw.open()
                    codec = hw
                    break
                except Exception:
                    codec = None

            if codec is None:
                codec = av.CodecContext.create("libx264", "w")
                codec.width = frame.width
                codec.height = frame.height
                codec.bit_rate = self.target_bitrate
                codec.pix_fmt = "yuv420p"
                codec.framerate = fractions.Fraction(_h264_codec.MAX_FRAME_RATE, 1)
                codec.time_base = fractions.Fraction(1, _h264_codec.MAX_FRAME_RATE)
                codec.options = {
                    "preset": "ultrafast",
                    "tune": "zerolatency",
                    "level": "41",
                    "sliced-threads": "1",
                    "rc-lookahead": "0",
                    "sync-lookahead": "0",
                    "bframes": "0",
                }
                codec.profile = "Baseline"

            self.codec = codec

        enc_frame = frame
        if self.codec.pix_fmt != frame.format.name:
            enc_frame = frame.reformat(format=self.codec.pix_fmt)
            enc_frame.pts = frame.pts
            enc_frame.time_base = frame.time_base
            enc_frame.pict_type = frame.pict_type

        data_to_send = b""
        for package in self.codec.encode(enc_frame):
            data_to_send += bytes(package)

        if data_to_send:
            yield from self._split_bitstream(data_to_send)

    _h264_codec.H264Encoder._encode_frame = _fast_encode_frame


_install_fast_h264_encoder()


# ==================== Shared Config Storage (C:\ProgramData\RustDeskWebTouch\config.json) ====================
def get_config_path() -> Path:
    """Use ProgramData so both SYSTEM Service and User GUI share the exact same ID & Password."""
    PROGRAM_DATA_DIR.mkdir(parents=True, exist_ok=True)
    shared_cfg = PROGRAM_DATA_DIR / "config.json"

    # Migrate legacy %APPDATA%\RustDeskWebTouch\config.json once if present
    if not shared_cfg.exists():
        appdata = os.environ.get("APPDATA")
        if appdata:
            legacy = Path(appdata) / "RustDeskWebTouch" / "config.json"
            if legacy.exists():
                try:
                    shared_cfg.write_text(legacy.read_text(encoding="utf-8-sig"), encoding="utf-8")
                except Exception:
                    pass
    return shared_cfg


def generate_device_id() -> str:
    return "".join(str(random.randint(1 if i == 0 else 0, 9)) for i in range(9))


def generate_password(length: int = 8) -> str:
    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(length))


def format_device_id(raw: str) -> str:
    clean = str(raw).replace(" ", "").strip()
    if len(clean) == 9 and clean.isdigit():
        return f"{clean[:3]} {clean[3:6]} {clean[6:]}"
    return clean


def load_or_create_config() -> dict:
    cfg_path = get_config_path()
    if cfg_path.exists():
        try:
            data = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
            if data.get("device_id") and data.get("password"):
                data.setdefault("signal_url", DEFAULT_SIGNAL_URL)
                data.setdefault("fps", 30)
                data.setdefault("max_width", 1920)
                data.setdefault("res_mode", "auto")
                return data
        except Exception:
            pass

    cfg = {
        "device_id": generate_device_id(),
        "password": generate_password(8),
        "signal_url": DEFAULT_SIGNAL_URL,
        "fps": 30,
        "max_width": 1920,
        "res_mode": "auto",
    }
    save_config(cfg)
    return cfg


def save_config(cfg: dict) -> None:
    cfg_path = get_config_path()
    cfg_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")


# ==================== Win32 SendInput (Native Zero-Latency Input) ====================
user32 = ctypes.WinDLL("user32", use_last_error=True)

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_MIDDLEDOWN = 0x0020
MOUSEEVENTF_MIDDLEUP = 0x0040
MOUSEEVENTF_WHEEL = 0x0800
MOUSEEVENTF_VIRTUALDESK = 0x4000
MOUSEEVENTF_ABSOLUTE = 0x8000

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79

KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_UNICODE = 0x0004

ULONG_PTR = ctypes.c_ulonglong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_ulong


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ULONG_PTR),
    ]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [
        ("uMsg", wintypes.DWORD),
        ("wParamL", wintypes.WORD),
        ("wParamH", wintypes.WORD),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("union", _INPUT_UNION)]


VK_MAP = {
    "Backspace": 0x08,
    "Tab": 0x09,
    "Return": 0x0D,
    "Enter": 0x0D,
    "Shift": 0x10,
    "Control": 0x11,
    "Alt": 0x12,
    "CapsLock": 0x14,
    "Escape": 0x1B,
    "Space": 0x20,
    "PageUp": 0x21,
    "PageDown": 0x22,
    "End": 0x23,
    "Home": 0x24,
    "LeftArrow": 0x25,
    "UpArrow": 0x26,
    "RightArrow": 0x27,
    "DownArrow": 0x28,
    "Delete": 0x2E,
    "Meta": 0x5B,
    "F1": 0x70,
    "F2": 0x71,
    "F3": 0x72,
    "F4": 0x73,
    "F5": 0x74,
    "F6": 0x75,
    "F7": 0x76,
    "F8": 0x77,
    "F9": 0x78,
    "F10": 0x79,
    "F11": 0x7A,
    "F12": 0x7B,
}

EXTENDED_KEYS = {
    "LeftArrow",
    "UpArrow",
    "RightArrow",
    "DownArrow",
    "Delete",
    "Home",
    "End",
    "PageUp",
    "PageDown",
    "Meta",
}


def send_inputs(inputs):
    switch_to_input_desktop()
    arr = (INPUT * len(inputs))(*inputs)
    user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))


def mouse_move(x: int, y: int, coord_w: int, coord_h: int, mon: Optional[dict] = None):
    clamped_x = max(0, min(coord_w - 1, x))
    clamped_y = max(0, min(coord_h - 1, y))
    flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE

    if mon is not None:
        vx = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
        vy = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
        vw = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
        vh = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
        if vw > 1 and vh > 1:
            mon_left = int(mon.get("left", 0))
            mon_top = int(mon.get("top", 0))
            mon_w = max(1, int(mon.get("width", coord_w)))
            mon_h = max(1, int(mon.get("height", coord_h)))
            px = mon_left + (clamped_x * max(1, mon_w - 1)) / max(1, coord_w - 1)
            py = mon_top + (clamped_y * max(1, mon_h - 1)) / max(1, coord_h - 1)
            nx = int(max(0, min(65535, ((px - vx) * 65535) / max(1, vw - 1))))
            ny = int(max(0, min(65535, ((py - vy) * 65535) / max(1, vh - 1))))
            flags |= MOUSEEVENTF_VIRTUALDESK
        else:
            nx = int(clamped_x * 65535 / max(1, coord_w - 1))
            ny = int(clamped_y * 65535 / max(1, coord_h - 1))
    else:
        nx = int(clamped_x * 65535 / max(1, coord_w - 1))
        ny = int(clamped_y * 65535 / max(1, coord_h - 1))

    inp = INPUT(
        type=INPUT_MOUSE,
        union=_INPUT_UNION(
            mi=MOUSEINPUT(
                dx=nx, dy=ny, mouseData=0, dwFlags=flags, time=0, dwExtraInfo=0
            )
        ),
    )
    send_inputs([inp])


def mouse_button(button: str, down: bool):
    flag_map = {
        ("left", True): MOUSEEVENTF_LEFTDOWN,
        ("left", False): MOUSEEVENTF_LEFTUP,
        ("right", True): MOUSEEVENTF_RIGHTDOWN,
        ("right", False): MOUSEEVENTF_RIGHTUP,
        ("middle", True): MOUSEEVENTF_MIDDLEDOWN,
        ("middle", False): MOUSEEVENTF_MIDDLEUP,
    }
    flag = flag_map.get((button, down))
    if not flag:
        return
    inp = INPUT(
        type=INPUT_MOUSE,
        union=_INPUT_UNION(mi=MOUSEINPUT(dx=0, dy=0, mouseData=0, dwFlags=flag, time=0, dwExtraInfo=0)),
    )
    send_inputs([inp])


def mouse_wheel(delta_y: int):
    wheel_delta = int(-delta_y * 2)
    inp = INPUT(
        type=INPUT_MOUSE,
        union=_INPUT_UNION(
            mi=MOUSEINPUT(dx=0, dy=0, mouseData=wheel_delta & 0xFFFFFFFF, dwFlags=MOUSEEVENTF_WHEEL, time=0, dwExtraInfo=0)
        ),
    )
    send_inputs([inp])


def key_vk(vk: int, down: bool, extended: bool = False):
    flags = (KEYEVENTF_EXTENDEDKEY if extended else 0) | (0 if down else KEYEVENTF_KEYUP)
    inp = INPUT(
        type=INPUT_KEYBOARD,
        union=_INPUT_UNION(ki=KEYBDINPUT(wVk=vk, wScan=0, dwFlags=flags, time=0, dwExtraInfo=0)),
    )
    send_inputs([inp])


def send_unicode_text(text: str):
    inputs = []
    for ch in text:
        code = ord(ch)
        if code > 0xFFFF:
            continue
        inputs.append(
            INPUT(
                type=INPUT_KEYBOARD,
                union=_INPUT_UNION(ki=KEYBDINPUT(wVk=0, wScan=code, dwFlags=KEYEVENTF_UNICODE, time=0, dwExtraInfo=0)),
            )
        )
        inputs.append(
            INPUT(
                type=INPUT_KEYBOARD,
                union=_INPUT_UNION(
                    ki=KEYBDINPUT(wVk=0, wScan=code, dwFlags=KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time=0, dwExtraInfo=0)
                ),
            )
        )
    if inputs:
        send_inputs(inputs)


def resolve_vk(key_name: str):
    if key_name in VK_MAP:
        return VK_MAP[key_name], key_name in EXTENDED_KEYS
    if len(key_name) == 1:
        ch = key_name.upper()
        if "A" <= ch <= "Z" or "0" <= ch <= "9":
            return ord(ch), False
    return None, False


def handle_input_payload(data: dict, coord_w: int, coord_h: int, mon: Optional[dict] = None):
    mtype = data.get("type")
    if mtype == "mouse_event":
        mask = int(data.get("mask", 0))
        m_code = mask & 0b111
        btn_bits = mask >> 3
        x = int(data.get("x", 0))
        y = int(data.get("y", 0))
        btn = "right" if btn_bits == 2 else "middle" if btn_bits == 4 else "left"
        if m_code == 0:
            mouse_move(x, y, coord_w, coord_h, mon)
        elif m_code == 1:
            mouse_move(x, y, coord_w, coord_h, mon)
            mouse_button(btn, True)
        elif m_code == 2:
            mouse_move(x, y, coord_w, coord_h, mon)
            mouse_button(btn, False)
        elif m_code == 3:
            mouse_wheel(int(data.get("delta_y", 0)))
    elif mtype == "key_event":
        if data.get("mode") == "unicode" and data.get("unicode"):
            send_unicode_text(str(data["unicode"]))
            return
        key_name = str(data.get("key", ""))
        down = bool(data.get("down", True))
        vk, ext = resolve_vk(key_name)
        if vk is not None:
            key_vk(vk, down, ext)
        elif len(key_name) == 1 and down:
            send_unicode_text(key_name)
    elif mtype == "key_combo":
        keys = [str(k.get("key", "")) for k in data.get("keys", []) if isinstance(k, dict)]
        vks = [resolve_vk(k) for k in keys]
        vks = [(vk, ext) for vk, ext in vks if vk is not None]
        for vk, ext in vks:
            key_vk(vk, True, ext)
        for vk, ext in reversed(vks):
            key_vk(vk, False, ext)


# ==================== Ultra-Fast DXGI + Live-Resolution Desktop Video Track ====================
class DesktopVideoTrack(VideoStreamTrack):
    kind = "video"

    def __init__(self, fps: int = 30, res_mode: str = "auto", initial_max_width: int = 1280):
        super().__init__()
        self.active_fps = max(15, min(60, fps))
        self.idle_fps = 2.0
        self.res_mode = res_mode
        self.sct = mss.MSS()
        self.display_count = max(1, len(self.sct.monitors) - 1)
        self.display_index = 1
        self.mon = self.sct.monitors[self.display_index] if len(self.sct.monitors) > 1 else self.sct.monitors[0]
        self.src_w = self.mon["width"]
        self.src_h = self.mon["height"]

        # Try ultra-fast DXGI Desktop Duplication (~3-5ms) with seamless GDI fallback
        self.dx_cam = None
        if _dxcam is not None:
            try:
                self.dx_cam = _dxcam.create(output_idx=self.display_index - 1, output_color="BGRA")
            except Exception:
                self.dx_cam = None

        self._lock = threading.Lock()
        self.max_width = initial_max_width
        self.out_w = 1280
        self.out_h = 720
        self._apply_dimensions(initial_max_width)

        self._start = time.perf_counter()
        self._last_activity = self._start
        self._prev_sample: Optional[bytes] = None
        self._last_frame: Optional[av.VideoFrame] = None
        self._last_desktop_name = "Default"
        self._slow_streak = 0
        self._fast_streak = 0

    def _apply_dimensions(self, max_width: int):
        self.max_width = max_width
        if self.src_w > max_width:
            scale = max_width / self.src_w
            self.out_w = (max_width // 2) * 2
            self.out_h = (max(2, int(self.src_h * scale)) // 2) * 2
        else:
            self.out_w = (self.src_w // 2) * 2
            self.out_h = (self.src_h // 2) * 2

    def set_resolution(self, mode: str) -> tuple[int, int]:
        """Switch resolution live during an active WebRTC session (zero reconnect)."""
        with self._lock:
            self.res_mode = mode
            if mode in RES_PRESETS:
                target_w, _ = RES_PRESETS[mode]
            else:
                target_w = 1280  # Auto starts fast at 720p and scales up to 1080p if CPU is fast
            self._apply_dimensions(target_w)
            self._prev_sample = None
            self._last_frame = None
            self._slow_streak = 0
            self._fast_streak = 0
            self._last_activity = time.perf_counter()
            return self.out_w, self.out_h

    def set_display(self, index: int) -> tuple[int, int, int, int]:
        """Switch active capture monitor live without renegotiating WebRTC."""
        with self._lock:
            self.display_count = max(1, len(self.sct.monitors) - 1)
            if index <= 0:
                target_idx = (self.display_index % self.display_count) + 1
            else:
                target_idx = max(1, min(self.display_count, index))

            self.display_index = target_idx
            self.mon = (
                self.sct.monitors[self.display_index]
                if len(self.sct.monitors) > self.display_index
                else self.sct.monitors[0]
            )
            self.src_w = self.mon["width"]
            self.src_h = self.mon["height"]

            if self.dx_cam is not None:
                try:
                    self.dx_cam.release()
                except Exception:
                    pass
                self.dx_cam = None

            if _dxcam is not None:
                try:
                    self.dx_cam = _dxcam.create(output_idx=self.display_index - 1, output_color="BGRA")
                except Exception:
                    self.dx_cam = None

            self._apply_dimensions(self.max_width)
            self._prev_sample = None
            self._last_frame = None
            self._slow_streak = 0
            self._fast_streak = 0
            self._last_activity = time.perf_counter()
            return self.display_index, self.display_count, self.out_w, self.out_h

    def mark_active(self):
        self._last_activity = time.perf_counter()

    def _refresh_monitors_locked(self):
        self.display_count = max(1, len(self.sct.monitors) - 1)
        self.display_index = max(1, min(self.display_count, self.display_index))
        self.mon = (
            self.sct.monitors[self.display_index]
            if len(self.sct.monitors) > self.display_index
            else self.sct.monitors[0]
        )
        self.src_w = self.mon["width"]
        self.src_h = self.mon["height"]
        self._apply_dimensions(self.max_width)

    def _grab_and_convert(self, skip_unchanged: bool = False) -> tuple[Optional[av.VideoFrame], float]:
        t0 = time.perf_counter()
        with self._lock:
            out_w, out_h = self.out_w, self.out_h
            src_w, src_h = self.src_w, self.src_h
            mon = self.mon
            dx_cam = self.dx_cam

        arr = None
        _, desk_name = switch_to_input_desktop()
        if desk_name != self._last_desktop_name:
            self._last_desktop_name = desk_name
            self._prev_sample = None
            self._last_frame = None
            try:
                self.sct.close()
            except Exception:
                pass
            self.sct = mss.MSS()
            with self._lock:
                self._refresh_monitors_locked()
                out_w, out_h = self.out_w, self.out_h
                src_w, src_h = self.src_w, self.src_h
                mon = self.mon

        # 1) Ultra-fast DXGI Desktop Duplication on Default desktop (~3-4ms)
        # On Winlogon / UAC Secure Desktop, use GDI mss on the switched input desktop.
        if desk_name == "Default" and dx_cam is not None:
            try:
                dx_arr = dx_cam.grab()
                if dx_arr is None and self._last_frame is not None and self._last_frame.width == out_w:
                    if skip_unchanged:
                        return None, (time.perf_counter() - t0) * 1000.0
                    return self._last_frame, (time.perf_counter() - t0) * 1000.0
                if dx_arr is not None:
                    arr = dx_arr
                    src_h, src_w = arr.shape[0], arr.shape[1]
            except Exception:
                arr = None

        # 2) GDI mss fallback (auto-switches thread into Winlogon / UAC Secure Desktop when locked)
        if arr is None:
            try:
                raw = self.sct.grab(mon)
            except Exception:
                switch_to_input_desktop()
                try:
                    self.sct.close()
                except Exception:
                    pass
                self.sct = mss.MSS()
                with self._lock:
                    self._refresh_monitors_locked()
                    out_w, out_h = self.out_w, self.out_h
                    src_w, src_h = self.src_w, self.src_h
                    mon = self.mon
                raw = self.sct.grab(mon)
            bgra = raw.bgra
            sample = bgra[::4096]
            if (
                self._prev_sample is not None
                and sample == self._prev_sample
                and self._last_frame is not None
                and self._last_frame.width == out_w
            ):
                if skip_unchanged:
                    return None, (time.perf_counter() - t0) * 1000.0
                return self._last_frame, (time.perf_counter() - t0) * 1000.0
            self._prev_sample = sample
            arr = np.frombuffer(bgra, dtype=np.uint8).reshape((src_h, src_w, 4))

        self._last_activity = time.perf_counter()

        # Single-pass FFmpeg SIMD libswscale resize + BGRA -> YUV420p (~8ms)
        vf = av.VideoFrame.from_ndarray(arr, format="bgra")
        if out_w != src_w or out_h != src_h:
            frame = vf.reformat(width=out_w, height=out_h, format="yuv420p", interpolation="FAST_BILINEAR")
        else:
            frame = vf.reformat(format="yuv420p")

        self._last_frame = frame
        cost_ms = (time.perf_counter() - t0) * 1000.0

        # Auto-Adaptive Latency Governor: keep every PC responsive at ~0ms input delay
        if self.res_mode == "auto":
            if cost_ms > 32.0:
                self._slow_streak += 1
                self._fast_streak = 0
                if self._slow_streak >= 8:
                    self._slow_streak = 0
                    with self._lock:
                        if self.max_width > 1280:
                            self._apply_dimensions(1280)
                        elif self.max_width > 960:
                            self._apply_dimensions(960)
            elif cost_ms < 14.0 and self.max_width < 1920:
                self._fast_streak += 1
                self._slow_streak = 0
                if self._fast_streak >= 25:
                    self._fast_streak = 0
                    with self._lock:
                        self._apply_dimensions(1920)

        return frame, cost_ms

    async def recv(self) -> av.VideoFrame:
        t0 = time.perf_counter()
        is_idle = (t0 - self._last_activity) > 0.45
        target_fps = self.idle_fps if is_idle else self.active_fps

        frame, _ = await asyncio.to_thread(self._grab_and_convert)

        # Always yield cleanly to asyncio event loop so fast-channel mouse/ping stay ~0-3ms
        elapsed = time.perf_counter() - t0
        sleep_time = max(0.006, (1.0 / target_fps) - elapsed)
        await asyncio.sleep(sleep_time)

        pts_90k = int((time.perf_counter() - self._start) * 90000)
        frame.pts = pts_90k
        frame.time_base = fractions.Fraction(1, 90000)
        return frame

    def stop(self):
        super().stop()
        if self.dx_cam is not None:
            try:
                self.dx_cam.release()
            except Exception:
                pass
            self.dx_cam = None
        try:
            self.sct.close()
        except Exception:
            pass


class DirectAnnexBStreamer:
    """
    Zero-Jitter-Buffer H.264 Annex-B Streamer over WebRTC DataChannel.
    Matches official RustDesk Web architecture: feeds raw Annex-B NALUs straight
    into browser WebCodecs VideoDecoder({ optimizeForLatency: true }) -> <canvas>,
    eliminating 150-300ms WebRTC <video> playout buffer completely.
    """

    def __init__(self, track: DesktopVideoTrack, channel):
        self.track = track
        self.channel = channel
        self._closed = False
        self._force_key = True
        self._codec = None
        self._task: Optional[asyncio.Task] = None

    def start(self):
        self._task = asyncio.create_task(self._run())

    def request_keyframe(self):
        self._force_key = True

    def stop(self):
        self._closed = True
        if self._task:
            self._task.cancel()
        self._codec = None

    def _capture_and_encode_annexb(self, force_key: bool) -> Optional[bytes]:
        frame, _ = self.track._grab_and_convert(skip_unchanged=not force_key)
        if frame is None:
            return None

        w, h = frame.width, frame.height
        if self._codec is not None and (self._codec.width != w or self._codec.height != h):
            self._codec = None
            force_key = True

        if self._codec is None:
            bitrate = 4_500_000 if w >= 1920 else 3_000_000 if w >= 1280 else 1_800_000
            ctx = av.CodecContext.create("libx264", "w")
            ctx.width = w
            ctx.height = h
            ctx.bit_rate = bitrate
            ctx.pix_fmt = "yuv420p"
            ctx.framerate = fractions.Fraction(30, 1)
            ctx.time_base = fractions.Fraction(1, 30)
            ctx.options = {
                "preset": "ultrafast",
                "tune": "zerolatency",
                "level": "40",
                "sliced-threads": "1",
                "rc-lookahead": "0",
                "sync-lookahead": "0",
                "bframes": "0",
                "repeat-headers": "1",
                "keyint": "90",
            }
            ctx.profile = "Baseline"
            ctx.open()
            self._codec = ctx
            force_key = True

        if force_key:
            frame.pict_type = av.video.frame.PictureType.I
        else:
            frame.pict_type = av.video.frame.PictureType.NONE

        chunks = [bytes(p) for p in self._codec.encode(frame)]
        if not chunks:
            return None
        payload = b"".join(chunks)
        is_key = 1 if (force_key or b"\x00\x00\x00\x01\x67" in payload[:64] or b"\x00\x00\x01\x67" in payload[:64]) else 0
        return (is_key, w, h, payload)

    async def _run(self):
        interval = 1.0 / max(15, min(60, self.track.active_fps))
        max_chunk = 48000  # Keep every SCTP message <= 48 KB (well below 64 KB WebRTC limit)
        while not self._closed and self.channel.readyState == "open":
            if getattr(self.channel, "bufferedAmount", 0) > 131072:
                await asyncio.sleep(0.006)
                continue

            t0 = time.perf_counter()
            need_key = self._force_key
            if need_key:
                self._force_key = False

            res = await asyncio.to_thread(self._capture_and_encode_annexb, need_key)
            if res is not None and not self._closed and self.channel.readyState == "open":
                is_key, w, h, payload = res
                total = len(payload)
                try:
                    for offset in range(0, total, max_chunk):
                        part = payload[offset : offset + max_chunk]
                        flags = (1 if is_key else 0) | (2 if offset == 0 else 0) | (4 if offset + max_chunk >= total else 0)
                        hdr = bytes([flags, (w >> 8) & 0xFF, w & 0xFF, (h >> 8) & 0xFF, h & 0xFF])
                        self.channel.send(hdr + part)
                except Exception:
                    break

            elapsed = time.perf_counter() - t0
            is_idle = (time.perf_counter() - self.track._last_activity) > 0.35
            wait = 0.045 if (res is None and is_idle) else max(0.004, interval - elapsed)
            await asyncio.sleep(wait)


# ==================== Background WebRTC Engine ====================
class HostEngine:
    def __init__(self, cfg: dict, on_status: Callable[[str, str], None]):
        self.cfg = cfg
        self.on_status = on_status
        self.peers: Dict[str, RTCPeerConnection] = {}
        self.tracks: Dict[str, DesktopVideoTrack] = {}
        self.streamers: Dict[str, DirectAnnexBStreamer] = {}
        self._stop_flag = False
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._thread: Optional[threading.Thread] = None

    def start(self):
        self._stop_flag = False
        self._thread = threading.Thread(target=self._run_thread, daemon=True)
        self._thread.start()

    def stop(self):
        self._stop_flag = True
        if self._loop and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(self._shutdown(), self._loop)

    def apply_resolution_all(self, mode: str):
        for track in list(self.tracks.values()):
            track.set_resolution(mode)
        for st in list(self.streamers.values()):
            st.request_keyframe()

    async def _shutdown(self):
        for cid in list(self.peers.keys()):
            await self._close_peer(cid)
        set_prevent_sleep(False)

    async def _close_peer(self, client_id: str):
        st = self.streamers.pop(client_id, None)
        if st:
            st.stop()
        track = self.tracks.pop(client_id, None)
        if track:
            track.stop()
        pc = self.peers.pop(client_id, None)
        if pc:
            try:
                await pc.close()
            except Exception:
                pass
        if not self.peers:
            set_prevent_sleep(False)

    def _run_thread(self):
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        self._loop.run_until_complete(self._loop_forever())

    async def _loop_forever(self):
        device_id = str(self.cfg["device_id"]).replace(" ", "").strip()
        signal_url = str(self.cfg.get("signal_url") or DEFAULT_SIGNAL_URL).rstrip("/")
        ws_url = f"{signal_url}/ws/room/{device_id}?role=host"

        while not self._stop_flag:
            self.on_status("connecting", MESSAGES["status"]["connecting"])
            try:
                async with websockets.connect(ws_url, ping_interval=25, ping_timeout=15) as ws:
                    self.on_status("ready", MESSAGES["status"]["ready"])
                    async for raw in ws:
                        if self._stop_flag:
                            break
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except Exception:
                            continue
                        await self._handle_signal(ws, msg)
            except Exception:
                if not self._stop_flag:
                    self.on_status("connecting", MESSAGES["status"]["reconnecting"])
                    await asyncio.sleep(3)

    async def _handle_signal(self, ws, msg: dict):
        mtype = msg.get("type")
        client_id = str(msg.get("fromClientId") or "default")

        if mtype == "client_left":
            return

        if mtype == "auth_offer":
            req_pw = str(msg.get("password") or "")
            latest_cfg = load_or_create_config()
            self.cfg["password"] = latest_cfg.get("password", self.cfg.get("password", ""))
            current_pw = str(self.cfg.get("password") or "")
            if current_pw and req_pw != current_pw:
                await ws.send(
                    json.dumps(
                        {
                            "type": "error",
                            "targetClientId": client_id,
                            "message": MESSAGES["errors"]["wrong_password"],
                        }
                    )
                )
                return

            # Close ALL previous peers/tracks (a browser refresh generates a new clientId,
            # so closing only `client_id` would leave zombie video encoders burning CPU!)
            for old_cid in list(self.peers.keys()):
                await self._close_peer(old_cid)

            rtc_config = RTCConfiguration(
                iceServers=[
                    RTCIceServer(urls=["stun:stun.l.google.com:19302"]),
                    RTCIceServer(urls=["stun:stun.cloudflare.com:3478"]),
                ]
            )
            pc = RTCPeerConnection(configuration=rtc_config)
            self.peers[client_id] = pc

            use_webcodecs = bool(msg.get("webcodecs"))
            fps = int(self.cfg.get("fps") or 30)
            res_mode = str(self.cfg.get("res_mode") or "auto")
            init_w = RES_PRESETS[res_mode][0] if res_mode in RES_PRESETS else int(self.cfg.get("max_width") or 1280)
            video_track = DesktopVideoTrack(fps=fps, res_mode=res_mode, initial_max_width=init_w)
            self.tracks[client_id] = video_track

            if not use_webcodecs:
                sender = pc.addTrack(video_track)
                try:
                    caps = RTCRtpSender.getCapabilities("video")
                    h264_first = [c for c in caps.codecs if c.mimeType.lower() == "video/h264"] + [
                        c for c in caps.codecs if c.mimeType.lower() != "video/h264"
                    ]
                    for t in pc.getTransceivers():
                        if t.sender == sender:
                            t.setCodecPreferences(h264_first)
                            break
                except Exception:
                    pass

            @pc.on("datachannel")
            def on_datachannel(channel):
                if channel.label == "video" and use_webcodecs:
                    streamer = DirectAnnexBStreamer(video_track, channel)
                    self.streamers[client_id] = streamer
                    if channel.readyState == "open":
                        streamer.start()
                    else:
                        @channel.on("open")
                        def _on_vid_open():
                            streamer.start()
                    return

                @channel.on("message")
                def on_dc_message(dc_msg):
                    if not isinstance(dc_msg, str):
                        return
                    try:
                        payload = json.loads(dc_msg)
                    except Exception:
                        return

                    ptype = payload.get("type")
                    if ptype == "ping":
                        try:
                            channel.send(json.dumps({"type": "pong", "ts": payload.get("ts")}))
                        except Exception:
                            pass
                        return

                    if ptype == "request_keyframe":
                        st = self.streamers.get(client_id)
                        if st:
                            st.request_keyframe()
                        return

                    if ptype == "set_resolution":
                        mode = str(payload.get("mode") or "auto")
                        new_w, new_h = video_track.set_resolution(mode)
                        st = self.streamers.get(client_id)
                        if st:
                            st.request_keyframe()
                        try:
                            channel.send(
                                json.dumps(
                                    {
                                        "type": "resolution_changed",
                                        "mode": mode,
                                        "width": new_w,
                                        "height": new_h,
                                    }
                                )
                            )
                        except Exception:
                            pass
                        return

                    if ptype == "switch_display":
                        raw_idx = payload.get("index")
                        if raw_idx is None:
                            idx, cnt, nw, nh = video_track.set_display(0)
                        else:
                            # Protocol uses 0-based displayIndex; convert to 1-based mss monitor index
                            idx, cnt, nw, nh = video_track.set_display(int(raw_idx) + 1)
                        zero_idx = max(0, idx - 1)
                        st = self.streamers.get(client_id)
                        if st:
                            st.request_keyframe()
                        try:
                            channel.send(
                                json.dumps(
                                    {
                                        "type": "display_changed",
                                        "displayIndex": zero_idx,
                                        "index": zero_idx,
                                        "displayCount": cnt,
                                        "width": nw,
                                        "height": nh,
                                    }
                                )
                            )
                        except Exception:
                            pass
                        return

                    if ptype == "clipboard_set":
                        ok = set_clipboard_text(str(payload.get("text") or ""))
                        try:
                            channel.send(json.dumps({"type": "clipboard_ack", "ok": ok}))
                        except Exception:
                            pass
                        return

                    if ptype == "clipboard_get":
                        text = get_clipboard_text()
                        try:
                            channel.send(json.dumps({"type": "clipboard_data", "text": text}))
                        except Exception:
                            pass
                        return

                    video_track.mark_active()
                    handle_input_payload(payload, video_track.out_w, video_track.out_h, video_track.mon)

            @pc.on("connectionstatechange")
            async def on_state_change():
                if pc.connectionState == "connected":
                    set_prevent_sleep(True)
                    self.on_status("connected", MESSAGES["status"]["connected"])
                elif pc.connectionState in ("failed", "closed", "disconnected"):
                    await self._close_peer(client_id)
                    if not self.peers:
                        self.on_status("ready", MESSAGES["status"]["ready"])

            offer = RTCSessionDescription(sdp=msg["sdp"], type="offer")
            await pc.setRemoteDescription(offer)
            answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)

            await ws.send(
                json.dumps(
                    {
                        "type": "auth_answer",
                        "targetClientId": client_id,
                        "sdp": pc.localDescription.sdp,
                        "width": video_track.out_w,
                        "height": video_track.out_h,
                        "webcodecs": use_webcodecs,
                        "displayCount": video_track.display_count,
                        "displayIndex": max(0, video_track.display_index - 1),
                        "hostVersion": APP_VERSION,
                    }
                )
            )
            return

        if mtype == "ice" and client_id in self.peers:
            cand_dict = msg.get("candidate")
            if isinstance(cand_dict, dict) and cand_dict.get("candidate"):
                try:
                    c = candidate_from_sdp(cand_dict["candidate"].split(":", 1)[-1])
                    c.sdpMid = cand_dict.get("sdpMid")
                    c.sdpMLineIndex = cand_dict.get("sdpMLineIndex")
                    await self.peers[client_id].addIceCandidate(c)
                except Exception:
                    pass


# ==================== Minimalist Monochrome Tkinter GUI + System Tray ====================
def build_tray_icon_image() -> Image.Image:
    img = Image.new("RGBA", (64, 64), (20, 20, 19, 255))
    draw = ImageDraw.Draw(img)
    draw.rounded_rectangle([12, 16, 52, 42], radius=5, outline=(255, 255, 255, 255), width=3)
    draw.line([(24, 48), (40, 48)], fill=(255, 255, 255, 255), width=3)
    draw.ellipse([28, 25, 36, 33], fill=(22, 163, 74, 255))
    return img


class TouchDeskHostApp:
    def __init__(self):
        self.cfg = load_or_create_config()
        if not self.cfg.get("res_mode"):
            self.cfg["res_mode"] = "auto"
            save_config(self.cfg)
        self.tray_icon: Optional[pystray.Icon] = None
        self._checking_update = False

        self.root = tk.Tk()
        self.root.title(MESSAGES["window"]["title"].format(version=APP_VERSION))
        win_w, win_h = 440, 360
        self.root.geometry(f"{win_w}x{win_h}")
        self.root.resizable(False, False)
        self.root.configure(bg="#F6F6F4")

        self.root.update_idletasks()
        sx = (self.root.winfo_screenwidth() - win_w) // 2
        sy = (self.root.winfo_screenheight() - win_h) // 2
        self.root.geometry(f"{win_w}x{win_h}+{sx}+{sy}")

        self.service_mode = is_service_running()
        self._build_ui()
        self.root.protocol("WM_DELETE_WINDOW", self.hide_to_tray)

        self.engine: Optional[HostEngine] = None
        if self.service_mode:
            self._update_status_ui("#16A34A", MESSAGES["status"]["service_active"])
        else:
            self.engine = HostEngine(self.cfg, self._on_engine_status)
            self.engine.start()

        self._start_tray()
        self._schedule_auto_service_setup()
        self.root.after(2000, lambda: self._run_update_check(silent=True))

    def _build_ui(self):
        outer = tk.Frame(self.root, bg="#F6F6F4", padx=20, pady=18)
        outer.pack(fill="both", expand=True)

        header = tk.Frame(outer, bg="#F6F6F4")
        header.pack(fill="x", pady=(0, 14))

        title_group = tk.Frame(header, bg="#F6F6F4")
        title_group.pack(side="left")

        tk.Label(
            title_group,
            text=MESSAGES["window"]["header_title"],
            bg="#F6F6F4",
            fg="#141413",
            font=("Segoe UI Semibold", 13),
        ).pack(side="left")

        tk.Label(
            title_group,
            text=MESSAGES["window"]["version_badge"].format(version=APP_VERSION),
            bg="#ECECE8",
            fg="#5C5C58",
            font=("Segoe UI", 8, "bold"),
            padx=6,
            pady=1,
        ).pack(side="left", padx=(8, 0))

        pill = tk.Frame(header, bg="#FFFFFF", highlightbackground="#E4E4E0", highlightthickness=1, padx=10, pady=3)
        pill.pack(side="right")

        self.status_dot = tk.Canvas(pill, width=8, height=8, bg="#FFFFFF", highlightthickness=0)
        self.status_dot.pack(side="left", padx=(0, 6))
        self.dot_id = self.status_dot.create_oval(1, 1, 7, 7, fill="#D97706", outline="")

        self.status_label = tk.Label(
            pill,
            text=MESSAGES["status"]["connecting"],
            bg="#FFFFFF",
            fg="#5C5C58",
            font=("Segoe UI", 8),
        )
        self.status_label.pack(side="left")

        card = tk.Frame(outer, bg="#FFFFFF", highlightbackground="#E4E4E0", highlightthickness=1, padx=18, pady=18)
        card.pack(fill="both", expand=True)

        tk.Label(
            card,
            text=MESSAGES["fields"]["device_id"],
            bg="#FFFFFF",
            fg="#5C5C58",
            font=("Segoe UI", 9),
        ).pack(anchor="w")
        id_row = tk.Frame(card, bg="#FFFFFF")
        id_row.pack(fill="x", pady=(2, 14))

        self.id_var = tk.StringVar(value=format_device_id(self.cfg["device_id"]))
        tk.Label(
            id_row,
            textvariable=self.id_var,
            bg="#FFFFFF",
            fg="#141413",
            font=("Consolas", 20, "bold"),
        ).pack(side="left")

        self.copy_id_btn = tk.Button(
            id_row,
            text=MESSAGES["buttons"]["copy"],
            command=self._copy_id,
            bg="#F0F0ED",
            fg="#141413",
            activebackground="#E7E7E3",
            relief="flat",
            padx=12,
            pady=4,
            font=("Segoe UI", 9),
            cursor="hand2",
        )
        self.copy_id_btn.pack(side="right")

        tk.Frame(card, height=1, bg="#ECECE8").pack(fill="x", pady=(0, 14))

        tk.Label(
            card,
            text=MESSAGES["fields"]["password"],
            bg="#FFFFFF",
            fg="#5C5C58",
            font=("Segoe UI", 9),
        ).pack(anchor="w")
        pw_row = tk.Frame(card, bg="#FFFFFF")
        pw_row.pack(fill="x", pady=(2, 18))

        self.pw_var = tk.StringVar(value=self.cfg["password"])
        tk.Label(
            pw_row,
            textvariable=self.pw_var,
            bg="#FFFFFF",
            fg="#141413",
            font=("Consolas", 14, "bold"),
        ).pack(side="left")

        btn_group = tk.Frame(pw_row, bg="#FFFFFF")
        btn_group.pack(side="right")

        self.copy_pw_btn = tk.Button(
            btn_group,
            text=MESSAGES["buttons"]["copy"],
            command=self._copy_pw,
            bg="#F0F0ED",
            fg="#141413",
            activebackground="#E7E7E3",
            relief="flat",
            padx=10,
            pady=4,
            font=("Segoe UI", 9),
            cursor="hand2",
        )
        self.copy_pw_btn.pack(side="left", padx=(0, 6))

        tk.Button(
            btn_group,
            text=MESSAGES["buttons"]["change_password"],
            command=self._change_password,
            bg="#141413",
            fg="#FFFFFF",
            activebackground="#2C2C29",
            activeforeground="#FFFFFF",
            relief="flat",
            padx=10,
            pady=4,
            font=("Segoe UI", 9),
            cursor="hand2",
        ).pack(side="left")

        actions = tk.Frame(card, bg="#FFFFFF")
        actions.pack(fill="x", pady=(6, 0))

        self.update_btn = tk.Button(
            actions,
            text=MESSAGES["buttons"]["check_update"],
            command=self._check_update_manual,
            bg="#F0F0ED",
            fg="#141413",
            activebackground="#E7E7E3",
            relief="flat",
            padx=10,
            pady=7,
            font=("Segoe UI", 9),
            cursor="hand2",
        )
        self.update_btn.pack(side="left", fill="x", expand=True, padx=(0, 6))

        tk.Button(
            actions,
            text=MESSAGES["buttons"]["minimize_tray"],
            command=self.hide_to_tray,
            bg="#F0F0ED",
            fg="#141413",
            activebackground="#E7E7E3",
            relief="flat",
            padx=10,
            pady=7,
            font=("Segoe UI", 9),
            cursor="hand2",
        ).pack(side="left", fill="x", expand=True, padx=(0, 6))

        tk.Button(
            actions,
            text=MESSAGES["buttons"]["quit"],
            command=self.quit_app,
            bg="#FFFFFF",
            fg="#DC2626",
            activebackground="#FEF2F2",
            activeforeground="#DC2626",
            highlightbackground="#FECACA",
            highlightthickness=1,
            relief="flat",
            padx=12,
            pady=7,
            font=("Segoe UI", 9),
            cursor="hand2",
        ).pack(side="right")

        tk.Label(
            outer,
            text=MESSAGES["window"]["footer_url"],
            bg="#F6F6F4",
            fg="#8A8A85",
            font=("Segoe UI", 8),
        ).pack(pady=(12, 0))

    def _schedule_auto_service_setup(self):
        if not getattr(sys, "frozen", False):
            return
        try:
            is_admin = bool(ctypes.windll.shell32.IsUserAnAdmin())
        except Exception:
            is_admin = False
        if not is_admin:
            return
        threading.Thread(target=self._auto_setup_service_bg, daemon=True).start()

    def _auto_setup_service_bg(self):
        try:
            cur_exe = Path(sys.executable).resolve()
            need_install = not is_service_running()
            if not need_install:
                try:
                    need_install = (not INSTALLED_EXE.exists()) or (
                        INSTALLED_EXE.stat().st_size != cur_exe.stat().st_size
                    )
                except Exception:
                    need_install = True
            if not need_install:
                return

            if self.engine is not None:
                self.engine.stop()
                self.engine = None
            save_config(self.cfg)
            ok, _ = install_service()
            if ok:
                self.service_mode = True
                self._on_engine_status("ready", MESSAGES["status"]["service_active"])
            elif not self.service_mode and self.engine is None:
                self.engine = HostEngine(self.cfg, self._on_engine_status)
                self.engine.start()
        except Exception:
            if not self.service_mode and self.engine is None:
                self.engine = HostEngine(self.cfg, self._on_engine_status)
                self.engine.start()

    def _on_engine_status(self, state: str, text: str):
        color = "#16A34A" if state in ("ready", "connected") else "#D97706"
        try:
            self.root.after(0, lambda: self._update_status_ui(color, text))
        except Exception:
            pass

    def _update_status_ui(self, color: str, text: str):
        self.status_dot.itemconfig(self.dot_id, fill=color)
        self.status_label.config(text=text)

    def _copy_id(self):
        self.root.clipboard_clear()
        self.root.clipboard_append(self.cfg["device_id"])
        self.copy_id_btn.config(text=MESSAGES["buttons"]["copied"])
        self.root.after(1200, lambda: self.copy_id_btn.config(text=MESSAGES["buttons"]["copy"]))

    def _copy_pw(self):
        self.root.clipboard_clear()
        self.root.clipboard_append(self.cfg["password"])
        self.copy_pw_btn.config(text=MESSAGES["buttons"]["copied"])
        self.root.after(1200, lambda: self.copy_pw_btn.config(text=MESSAGES["buttons"]["copy"]))

    def _change_password(self):
        new_pw = simpledialog.askstring(
            MESSAGES["dialogs"]["password_change_title"],
            MESSAGES["dialogs"]["password_change_prompt"],
            initialvalue=self.cfg["password"],
            parent=self.root,
        )
        if new_pw is not None:
            new_pw = new_pw.strip()
            if len(new_pw) < 4:
                messagebox.showwarning(
                    MESSAGES["dialogs"]["password_warning_title"],
                    MESSAGES["errors"]["password_too_short"],
                    parent=self.root,
                )
                return
            self.cfg["password"] = new_pw
            save_config(self.cfg)
            self.pw_var.set(new_pw)

    def _check_update_manual(self):
        self._run_update_check(silent=False)

    def _run_update_check(self, silent: bool = False):
        if self._checking_update:
            return
        self._checking_update = True
        if not silent:
            self.update_btn.config(state="disabled", text=MESSAGES["buttons"]["checking_update"])

        def _worker():
            res = check_for_update(APP_VERSION)
            try:
                self.root.after(0, lambda: self._handle_update_result(res, silent))
            except Exception:
                self._checking_update = False

        threading.Thread(target=_worker, daemon=True).start()

    def _handle_update_result(self, res: dict, silent: bool):
        self._checking_update = False
        self.update_btn.config(state="normal", text=MESSAGES["buttons"]["check_update"])

        if not res.get("ok"):
            if not silent:
                messagebox.showerror(
                    MESSAGES["dialogs"]["update_error_title"],
                    str(res.get("error") or MESSAGES["errors"]["update_check_failed"]),
                    parent=self.root,
                )
            return

        if res.get("has_update"):
            latest = str(res.get("latest_version") or "")
            download_url = str(res.get("download_url") or "")
            confirmed = messagebox.askyesno(
                MESSAGES["dialogs"]["update_available_title"],
                MESSAGES["dialogs"]["update_available_body"].format(latest=latest, current=APP_VERSION),
                parent=self.root,
            )
            if confirmed and download_url:
                self._apply_update_async(download_url, latest)
            return

        if not silent:
            messagebox.showinfo(
                MESSAGES["dialogs"]["up_to_date_title"],
                MESSAGES["dialogs"]["up_to_date_body"].format(version=APP_VERSION),
                parent=self.root,
            )

    def _apply_update_async(self, download_url: str, target_version: str):
        self._checking_update = True
        self.update_btn.config(state="disabled", text=MESSAGES["buttons"]["updating"])

        def _worker():
            ok, err_msg = download_and_apply_update(download_url, target_version)

            def _finish():
                self._checking_update = False
                if ok:
                    self.quit_app()
                else:
                    self.update_btn.config(state="normal", text=MESSAGES["buttons"]["check_update"])
                    messagebox.showerror(
                        MESSAGES["dialogs"]["update_error_title"],
                        err_msg or MESSAGES["errors"]["update_download_failed"],
                        parent=self.root,
                    )

            try:
                self.root.after(0, _finish)
            except Exception:
                self._checking_update = False

        threading.Thread(target=_worker, daemon=True).start()

    def _start_tray(self):
        menu = pystray.Menu(
            pystray.MenuItem(MESSAGES["tray"]["open"], lambda: self.root.after(0, self.show_window), default=True),
            pystray.MenuItem(MESSAGES["tray"]["copy_id"], lambda: self.root.after(0, self._copy_id)),
            pystray.MenuItem(MESSAGES["tray"]["check_update"], lambda: self.root.after(0, self._check_update_manual)),
            pystray.MenuItem(MESSAGES["tray"]["quit"], lambda: self.root.after(0, self.quit_app)),
        )
        tooltip = MESSAGES["tray"]["tooltip"].format(version=APP_VERSION)
        self.tray_icon = pystray.Icon("TouchDeskHost", build_tray_icon_image(), tooltip, menu)
        threading.Thread(target=self.tray_icon.run, daemon=True).start()

    def hide_to_tray(self):
        self.root.withdraw()

    def show_window(self):
        self.root.deiconify()
        self.root.lift()
        self.root.focus_force()

    def quit_app(self):
        set_prevent_sleep(False)
        if self.engine:
            self.engine.stop()
        if self.tray_icon:
            try:
                self.tray_icon.stop()
            except Exception:
                pass
        self.root.destroy()
        sys.exit(0)

    def run(self):
        self.root.mainloop()


def acquire_single_instance_mutex():
    """Prevent multiple TouchDesk Host instances from fighting over the same Device ID."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    mutex = kernel32.CreateMutexW(None, False, "Local\\TouchDeskHostSingleInstance_v1")
    if ctypes.get_last_error() == 183:
        user32.MessageBoxW(
            0,
            MESSAGES["dialogs"]["already_running_body"],
            MESSAGES["dialogs"]["already_running_title"],
            0x40,
        )
        return None
    return mutex


def run_headless_system_worker():
    """Headless SYSTEM worker launched in active Console Session by TouchDeskService."""
    switch_to_input_desktop()
    cfg = load_or_create_config()
    engine = HostEngine(cfg, lambda _state, _text: None)
    engine._run_thread()


def _emit_smoke_test_line(text: str) -> None:
    """Emit stdout cleanly even inside a PyInstaller --noconsole Windows binary."""
    line = text + "\n"
    if sys.stdout is not None and type(sys.stdout).__name__ != "NullWriter":
        try:
            sys.stdout.write(line)
            sys.stdout.flush()
            return
        except Exception:
            pass
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.GetStdHandle.argtypes = [wintypes.DWORD]
        k32.GetStdHandle.restype = wintypes.HANDLE
        k32.AttachConsole.argtypes = [wintypes.DWORD]
        k32.AttachConsole.restype = wintypes.BOOL
        k32.WriteFile.argtypes = [
            wintypes.HANDLE,
            ctypes.c_void_p,
            wintypes.DWORD,
            ctypes.POINTER(wintypes.DWORD),
            ctypes.c_void_p,
        ]
        k32.WriteFile.restype = wintypes.BOOL
        std_out = wintypes.DWORD(0xFFFFFFF5)  # STD_OUTPUT_HANDLE (-11)
        invalid_handle = ctypes.c_void_p(-1).value
        h_out = k32.GetStdHandle(std_out)
        if not h_out or h_out == invalid_handle:
            k32.AttachConsole(wintypes.DWORD(0xFFFFFFFF))  # ATTACH_PARENT_PROCESS
            h_out = k32.GetStdHandle(std_out)
        if h_out and h_out != invalid_handle:
            data = line.encode("utf-8")
            written = wintypes.DWORD(0)
            k32.WriteFile(h_out, data, len(data), ctypes.byref(written), None)
    except Exception:
        pass


def run_smoke_test() -> int:
    """Verify bundled modules & runtime dependencies without opening GUI or mutex."""
    assert isinstance(APP_VERSION, str) and len(APP_VERSION) > 0
    assert isinstance(MESSAGES, dict) and "window" in MESSAGES and "errors" in MESSAGES
    assert callable(check_for_update)
    assert callable(get_clipboard_text)
    assert av is not None and np is not None and RTCPeerConnection is not None and mss is not None
    _emit_smoke_test_line(f"SMOKE_TEST_OK v{APP_VERSION}")
    return 0


if __name__ == "__main__":
    if "--smoke-test" in sys.argv:
        sys.exit(run_smoke_test())

    if "--service" in sys.argv:
        try:
            run_as_windows_service()
        except Exception:
            import traceback
            (PROGRAM_DATA_DIR / "service_crash.log").write_text(traceback.format_exc(), encoding="utf-8")
        sys.exit(0)

    if "--worker" in sys.argv:
        try:
            run_headless_system_worker()
        except Exception:
            import traceback
            (PROGRAM_DATA_DIR / "worker_crash.log").write_text(traceback.format_exc(), encoding="utf-8")
        sys.exit(0)

    _instance_mutex = acquire_single_instance_mutex()
    if _instance_mutex is None:
        sys.exit(0)
    try:
        TouchDeskHostApp().run()
    except Exception:
        import traceback
        log_path = get_config_path().parent / "crash.log"
        log_path.write_text(traceback.format_exc(), encoding="utf-8")
        raise
