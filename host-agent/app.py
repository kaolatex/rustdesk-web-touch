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
from concurrent.futures import ThreadPoolExecutor
import ctypes
from ctypes import wintypes
import fractions
import json
import os
import random
import re
import secrets
import socket
import string
import sys
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Dict, Optional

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

from audio_loopback import WasapiLoopbackAudioTrack
from clipboard_win32 import (
    get_clipboard_image_png_b64,
    get_clipboard_text,
    set_clipboard_image_png_b64,
    set_clipboard_text,
    set_prevent_sleep,
)
from file_transfer import FileTransferSession
from messages import APP_VERSION, MESSAGES
from privacy_curtain import (
    PrivacyCurtainManager,
    execute_remote_action,
    release_all_locks,
    set_host_input_lock,
)
from security_manager import (
    SecurityManager,
    discover_local_macs,
    get_or_create_otp,
    parse_whitelist_ids,
    read_pending_approval,
    request_interactive_approval,
    rotate_otp,
    send_wol_magic_packets,
    write_approval_decision,
)
from updater import check_for_update, download_and_apply_update
from win_service import (
    INSTALLED_EXE,
    PROGRAM_DATA_DIR,
    WORKER_STOP_EVENT_NAME,
    harden_program_data_acl,
    install_boot_task,
    install_service,
    is_boot_task_installed,
    is_service_running,
    run_as_windows_service,
    run_boot_bootstrap,
    switch_to_input_desktop,
)

DEFAULT_SIGNAL_URL = "wss://rustdesk-touch-signal.kaov8v5.workers.dev"

# Resolution & bitrate presets
RES_PRESETS = {
    "1080p": (1920, 5_000_000),
    "720p": (1280, 3_200_000),
    "540p": (960, 1_800_000),
}

# Dynamic quality profiles: (target_width, target_fps, target_bitrate_bps)
QUALITY_PROFILES = {
    "high": (1920, 60, 6_000_000),
    "balanced": (1280, 35, 3_200_000),
    "low": (960, 30, 1_400_000),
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
                dirty = False
                if not str(data.get("host_token") or "").strip():
                    data["host_token"] = secrets.token_hex(32)
                    dirty = True
                data.setdefault("signal_url", DEFAULT_SIGNAL_URL)
                data.setdefault("fps", 30)
                data.setdefault("max_width", 1920)
                data.setdefault("res_mode", "auto")
                data.setdefault("whitelist_enabled", False)
                data.setdefault("whitelist_ids", [])
                data.setdefault("allow_click_approve", True)
                data.setdefault("turn_url", "")
                data.setdefault("turn_username", "")
                data.setdefault("turn_credential", "")
                if dirty:
                    save_config(data)
                return data
        except Exception:
            pass

    cfg = {
        "device_id": generate_device_id(),
        "password": generate_password(8),
        "host_token": secrets.token_hex(32),
        "signal_url": DEFAULT_SIGNAL_URL,
        "fps": 30,
        "max_width": 1920,
        "res_mode": "auto",
        "whitelist_enabled": False,
        "whitelist_ids": [],
        "allow_click_approve": True,
        "turn_url": "",
        "turn_username": "",
        "turn_credential": "",
    }
    save_config(cfg)
    return cfg


def save_config(cfg: dict) -> None:
    cfg_path = get_config_path()
    tmp = cfg_path.with_suffix(cfg_path.suffix + f".{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(cfg_path))
    except Exception:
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


MODIFIER_VK_MAP = {
    "control": (0x11, False),
    "ctrl": (0x11, False),
    "shift": (0x10, False),
    "alt": (0x12, False),
    "meta": (0x5B, True),
    "win": (0x5B, True),
    "command": (0x5B, True),
}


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
        raw_mods = data.get("modifiers")
        mod_vks: list[tuple[int, bool]] = []
        if down and isinstance(raw_mods, list):
            seen_mod_vks: set[int] = set()
            for mod_name in raw_mods:
                pair = MODIFIER_VK_MAP.get(str(mod_name or "").strip().lower())
                if pair and pair[0] != vk and pair[0] not in seen_mod_vks:
                    seen_mod_vks.add(pair[0])
                    mod_vks.append(pair)
        if vk is not None:
            for mvk, mext in mod_vks:
                key_vk(mvk, True, mext)
            key_vk(vk, down, ext)
            for mvk, mext in reversed(mod_vks):
                key_vk(mvk, False, mext)
        elif len(key_name) == 1 and down:
            for mvk, mext in mod_vks:
                key_vk(mvk, True, mext)
            send_unicode_text(key_name)
            for mvk, mext in reversed(mod_vks):
                key_vk(mvk, False, mext)
    elif mtype == "key_combo":
        keys = [str(k.get("key", "")) for k in data.get("keys", []) if isinstance(k, dict)]
        vks = [resolve_vk(k) for k in keys]
        vks = [(vk, ext) for vk, ext in vks if vk is not None]
        for vk, ext in vks:
            key_vk(vk, True, ext)
        for vk, ext in reversed(vks):
            key_vk(vk, False, ext)


def _co_init_capture_thread() -> None:
    """Initialize COM (COINIT_MULTITHREADED = 0) on the dedicated single capture thread."""
    try:
        ole32 = ctypes.WinDLL("ole32", use_last_error=True)
        ole32.CoInitializeEx.argtypes = [ctypes.c_void_p, wintypes.DWORD]
        ole32.CoInitializeEx.restype = ctypes.c_long
        ole32.CoInitializeEx(None, 0)
    except Exception:
        pass


# ==================== Ultra-Fast DXGI + Live-Resolution Desktop Video Track ====================
class DesktopVideoTrack(VideoStreamTrack):
    kind = "video"

    def __init__(self, fps: int = 30, res_mode: str = "auto", initial_max_width: int = 1280):
        super().__init__()
        self.active_fps = max(15, min(60, fps))
        self.idle_fps = 2.0
        self.res_mode = res_mode
        self.quality_preset = "balanced"
        self.target_bitrate = QUALITY_PROFILES["balanced"][2]
        self.sct = None
        self.dx_cam = None
        self.display_count = 1
        self.display_index = 1
        self.mon = {"left": 0, "top": 0, "width": 1280, "height": 720}
        self.src_w = 1280
        self.src_h = 720

        self._lock = threading.Lock()
        self.max_width = initial_max_width
        self.out_w = 1280
        self.out_h = 720

        self._start = time.perf_counter()
        self._last_activity = self._start
        self._prev_sample: Optional[bytes] = None
        self._last_frame: Optional[av.VideoFrame] = None
        self._last_desktop_name = "Default"
        self._slow_streak = 0
        self._fast_streak = 0
        self._headless_bgra: Optional[np.ndarray] = None
        self._dx_none_streak = 0
        self._dx_recreate_after = 0.0
        self._stopped = False

        # Dedicated single capture thread owns COM + dxcam + mss exclusively (zero handle leaks)
        self._cap_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="td_capture")
        try:
            self._cap_executor.submit(self._init_capture_on_thread).result(timeout=4.0)
        except Exception:
            pass
        self._apply_dimensions(initial_max_width)

    def _init_capture_on_thread(self) -> None:
        _co_init_capture_thread()
        switch_to_input_desktop()
        try:
            self.sct = mss.MSS()
            self.display_count = max(1, len(self.sct.monitors) - 1)
            self.display_index = 1
            self.mon = self.sct.monitors[self.display_index] if len(self.sct.monitors) > 1 else self.sct.monitors[0]
        except Exception:
            self.sct = None
            self.display_count = 1
            self.display_index = 1
            self.mon = {"left": 0, "top": 0, "width": 1280, "height": 720}
        self.src_w = max(2, int(self.mon.get("width", 1280)))
        self.src_h = max(2, int(self.mon.get("height", 720)))

        # Try ultra-fast DXGI Desktop Duplication (~3-5ms) on the capture thread
        if _dxcam is not None:
            try:
                self.dx_cam = _dxcam.create(output_idx=self.display_index - 1, output_color="BGRA")
            except Exception:
                self.dx_cam = None
                self._dx_recreate_after = time.monotonic() + 2.0

    def _release_dx_cam_on_thread(self) -> None:
        if self.dx_cam is not None:
            try:
                self.dx_cam.release()
            except Exception:
                pass
            self.dx_cam = None

    def _release_capture_on_thread(self) -> None:
        self._release_dx_cam_on_thread()
        if self.sct is not None:
            try:
                self.sct.close()
            except Exception:
                pass
            self.sct = None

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
                target_w, target_br = RES_PRESETS[mode]
                self.target_bitrate = target_br
            else:
                target_w = 1280  # Auto starts fast at 720p and scales up to 1080p if CPU is fast
            self._apply_dimensions(target_w)
            self._prev_sample = None
            self._last_frame = None
            self._slow_streak = 0
            self._fast_streak = 0
            self._last_activity = time.perf_counter()
            return self.out_w, self.out_h

    def set_quality(self, preset: str) -> tuple[str, int, int, int, int]:
        """Apply dynamic quality preset ('auto' | 'high' | 'balanced' | 'low') live during active session."""
        key = str(preset or "balanced").strip().lower()
        if key == "auto":
            target_w, target_fps, target_br = (1280, 35, 3_200_000)
        elif key in QUALITY_PROFILES:
            target_w, target_fps, target_br = QUALITY_PROFILES[key]
        else:
            key = "balanced"
            target_w, target_fps, target_br = QUALITY_PROFILES["balanced"]
        with self._lock:
            self.quality_preset = key
            self.res_mode = "auto" if key == "auto" else "1080p" if key == "high" else "720p" if key == "balanced" else "540p"
            self.active_fps = max(15, min(60, int(target_fps)))
            self.target_bitrate = int(target_br)
            self._apply_dimensions(target_w)
            self._prev_sample = None
            self._last_frame = None
            self._slow_streak = 0
            self._fast_streak = 0
            self._last_activity = time.perf_counter()
            return key, self.out_w, self.out_h, self.active_fps, self.target_bitrate

    def _make_headless_bgra(self) -> np.ndarray:
        """Synthesize a clean dark 1280x720 BGRA status frame when no physical display is attached."""
        if self._headless_bgra is not None:
            return self._headless_bgra
        img = Image.new("RGBA", (1280, 720), (20, 20, 19, 255))
        draw = ImageDraw.Draw(img)
        draw.rounded_rectangle([390, 280, 890, 440], radius=12, fill=(32, 32, 30, 255), outline=(72, 72, 68, 255), width=2)
        draw.text((480, 325), "TouchDesk Host — Headless Display", fill=(235, 235, 232, 255))
        draw.text((465, 365), "Waiting for active Windows display output...", fill=(150, 150, 145, 255))
        rgba = np.asarray(img, dtype=np.uint8)
        bgra = rgba[:, :, [2, 1, 0, 3]].copy()
        self._headless_bgra = bgra
        return bgra

    def set_display(self, index: int) -> tuple[int, int, int, int]:
        """Switch active capture monitor live on the capture thread without renegotiating WebRTC."""
        if self._stopped:
            return self.display_index, self.display_count, self.out_w, self.out_h
        try:
            return self._cap_executor.submit(self._set_display_on_thread, index).result(timeout=3.0)
        except Exception:
            return self.display_index, self.display_count, self.out_w, self.out_h

    def _set_display_on_thread(self, index: int) -> tuple[int, int, int, int]:
        with self._lock:
            if self.sct is None:
                try:
                    self.sct = mss.MSS()
                except Exception:
                    self.sct = None
            if self.sct is not None and self.sct.monitors:
                self.display_count = max(1, len(self.sct.monitors) - 1)
            else:
                self.display_count = 1
            if index <= 0:
                target_idx = (self.display_index % self.display_count) + 1
            else:
                target_idx = max(1, min(self.display_count, index))

            self.display_index = target_idx
            if self.sct is not None and self.sct.monitors:
                self.mon = (
                    self.sct.monitors[self.display_index]
                    if len(self.sct.monitors) > self.display_index
                    else self.sct.monitors[0]
                )
            else:
                self.mon = {"left": 0, "top": 0, "width": 1280, "height": 720}
            self.src_w = max(2, int(self.mon.get("width", 1280)))
            self.src_h = max(2, int(self.mon.get("height", 720)))

            self._release_dx_cam_on_thread()
            self._dx_none_streak = 0

            if _dxcam is not None:
                try:
                    self.dx_cam = _dxcam.create(output_idx=self.display_index - 1, output_color="BGRA")
                    self._dx_recreate_after = 0.0
                except Exception:
                    self.dx_cam = None
                    self._dx_recreate_after = time.monotonic() + 2.0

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
        if self.sct is None or not self.sct.monitors:
            self.display_count = 1
            self.display_index = 1
            self.mon = {"left": 0, "top": 0, "width": 1280, "height": 720}
        else:
            self.display_count = max(1, len(self.sct.monitors) - 1)
            self.display_index = max(1, min(self.display_count, self.display_index))
            self.mon = (
                self.sct.monitors[self.display_index]
                if len(self.sct.monitors) > self.display_index
                else self.sct.monitors[0]
            )
        self.src_w = max(2, int(self.mon.get("width", 1280)))
        self.src_h = max(2, int(self.mon.get("height", 720)))
        self._apply_dimensions(self.max_width)

    def _grab_and_convert(self, skip_unchanged: bool = False) -> tuple[Optional[av.VideoFrame], float]:
        t0 = time.perf_counter()
        with self._lock:
            out_w, out_h = self.out_w, self.out_h
            src_w, src_h = self.src_w, self.src_h
            mon = self.mon

        arr = None
        desk_ok, desk_name = switch_to_input_desktop()
        effective_desk = desk_name if desk_ok else "__unavailable__"
        if effective_desk != self._last_desktop_name:
            self._last_desktop_name = effective_desk
            self._prev_sample = None
            self._last_frame = None
            self._dx_none_streak = 0
            try:
                if self.sct is not None:
                    self.sct.close()
            except Exception:
                pass
            try:
                self.sct = mss.MSS()
            except Exception:
                self.sct = None
            with self._lock:
                self._refresh_monitors_locked()
                out_w, out_h = self.out_w, self.out_h
                src_w, src_h = self.src_w, self.src_h
                mon = self.mon

        # 1) Ultra-fast DXGI Desktop Duplication ONLY when confirmed on Default desktop (~3-4ms)
        # On Winlogon / UAC Secure Desktop (or when switch_to_input_desktop fails), fall through to GDI mss.
        if desk_ok and desk_name == "Default":
            now_mono = time.monotonic()
            if self.dx_cam is None and _dxcam is not None and now_mono >= self._dx_recreate_after:
                try:
                    self.dx_cam = _dxcam.create(output_idx=self.display_index - 1, output_color="BGRA")
                    self._dx_none_streak = 0
                except Exception:
                    self.dx_cam = None
                    self._dx_recreate_after = now_mono + 2.0

            if self.dx_cam is not None:
                try:
                    dx_arr = self.dx_cam.grab()
                    if dx_arr is None:
                        self._dx_none_streak += 1
                        if self._dx_none_streak >= 15:
                            # Likely DXGI_ERROR_ACCESS_LOST / display sleep -> recreate after cooldown
                            self._release_dx_cam_on_thread()
                            self._dx_recreate_after = time.monotonic() + 2.0
                            self._dx_none_streak = 0
                        elif self._last_frame is not None and self._last_frame.width == out_w:
                            if skip_unchanged:
                                return None, (time.perf_counter() - t0) * 1000.0
                            return self._last_frame, (time.perf_counter() - t0) * 1000.0
                    else:
                        self._dx_none_streak = 0
                        arr = dx_arr
                        cap_h, cap_w = int(arr.shape[0]), int(arr.shape[1])
                        if cap_w != src_w or cap_h != src_h:
                            with self._lock:
                                self.src_w = max(2, cap_w)
                                self.src_h = max(2, cap_h)
                                self._apply_dimensions(self.max_width)
                                out_w, out_h = self.out_w, self.out_h
                                src_w, src_h = self.src_w, self.src_h
                except Exception:
                    self._release_dx_cam_on_thread()
                    self._dx_recreate_after = time.monotonic() + 2.0
                    self._dx_none_streak = 0
                    arr = None

        # 2) GDI mss fallback (auto-switches thread into Winlogon / UAC Secure Desktop when locked)
        if arr is None:
            raw = None
            try:
                if self.sct is None:
                    self.sct = mss.MSS()
                    with self._lock:
                        self._refresh_monitors_locked()
                        out_w, out_h = self.out_w, self.out_h
                        src_w, src_h = self.src_w, self.src_h
                        mon = self.mon
                raw = self.sct.grab(mon)
            except Exception:
                switch_to_input_desktop()
                try:
                    if self.sct is not None:
                        self.sct.close()
                except Exception:
                    pass
                try:
                    self.sct = mss.MSS()
                    with self._lock:
                        self._refresh_monitors_locked()
                        out_w, out_h = self.out_w, self.out_h
                        src_w, src_h = self.src_w, self.src_h
                        mon = self.mon
                    raw = self.sct.grab(mon)
                except Exception:
                    self.sct = None
                    raw = None

            if raw is None:
                # Headless / no monitor plugged in: synthesize a clean 1280x720 BGRA frame
                arr = self._make_headless_bgra()
                src_h, src_w = int(arr.shape[0]), int(arr.shape[1])
            else:
                bgra = raw.bgra
                raw_h, raw_w = int(raw.height), int(raw.width)
                if raw_w != src_w or raw_h != src_h:
                    with self._lock:
                        self.src_w = max(2, raw_w)
                        self.src_h = max(2, raw_h)
                        self._apply_dimensions(self.max_width)
                        out_w, out_h = self.out_w, self.out_h
                        src_w, src_h = self.src_w, self.src_h
                sample = bgra[::4096]
                if (
                    self._prev_sample is not None
                    and sample == self._prev_sample
                    and self._last_frame is not None
                    and self._last_frame.width == out_w
                    and self._last_frame.height == out_h
                ):
                    if skip_unchanged:
                        return None, (time.perf_counter() - t0) * 1000.0
                    return self._last_frame, (time.perf_counter() - t0) * 1000.0
                self._prev_sample = sample
                try:
                    arr = np.frombuffer(bgra, dtype=np.uint8).reshape((raw_h, raw_w, 4))
                    src_h, src_w = raw_h, raw_w
                except ValueError:
                    arr = self._make_headless_bgra()
                    src_h, src_w = int(arr.shape[0]), int(arr.shape[1])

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

        loop = asyncio.get_running_loop()
        frame, _ = await loop.run_in_executor(self._cap_executor, self._grab_and_convert)

        # Always yield cleanly to asyncio event loop so fast-channel mouse/ping stay ~0-3ms
        elapsed = time.perf_counter() - t0
        sleep_time = max(0.006, (1.0 / target_fps) - elapsed)
        await asyncio.sleep(sleep_time)

        pts_90k = int((time.perf_counter() - self._start) * 90000)
        frame.pts = pts_90k
        frame.time_base = fractions.Fraction(1, 90000)
        return frame

    def stop(self):
        self._stopped = True
        super().stop()
        try:
            self._cap_executor.submit(self._release_capture_on_thread).result(timeout=1.5)
        except Exception:
            pass
        try:
            self._cap_executor.shutdown(wait=False, cancel_futures=True)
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
        self._target_bitrate: int = int(getattr(track, "target_bitrate", 3_200_000))
        self._congestion_scale: float = 1.0

    def start(self):
        self._task = asyncio.create_task(self._run())

    def request_keyframe(self):
        self._force_key = True

    def reconfigure_bitrate(self, bitrate: int):
        self._target_bitrate = max(800_000, min(8_000_000, int(bitrate)))
        self._force_key = True

    def _close_codec(self):
        ctx = self._codec
        self._codec = None
        if ctx is not None:
            try:
                ctx.close()
            except Exception:
                pass

    def stop(self):
        self._closed = True
        if self._task:
            self._task.cancel()
        self._close_codec()

    def _capture_and_encode_annexb(self, force_key: bool) -> Optional[bytes]:
        frame, _ = self.track._grab_and_convert(skip_unchanged=not force_key)
        if frame is None:
            return None

        w, h = frame.width, frame.height
        base_br = int(getattr(self.track, "target_bitrate", self._target_bitrate))
        effective_br = max(800_000, int(base_br * self._congestion_scale))
        if self._codec is not None and (
            self._codec.width != w
            or self._codec.height != h
            or abs(effective_br - self._codec.bit_rate) / max(1, self._codec.bit_rate) > 0.2
        ):
            self._close_codec()
            force_key = True

        if self._codec is None:
            fps_val = max(15, min(60, int(self.track.active_fps)))
            ctx = av.CodecContext.create("libx264", "w")
            ctx.width = w
            ctx.height = h
            ctx.bit_rate = effective_br
            ctx.pix_fmt = "yuv420p"
            ctx.framerate = fractions.Fraction(fps_val, 1)
            ctx.time_base = fractions.Fraction(1, fps_val)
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
        max_chunk = 48000  # Keep every SCTP message <= 48 KB (well below 64 KB WebRTC limit)
        congested_ticks = 0
        stalled_since: Optional[float] = None
        loop = asyncio.get_running_loop()
        try:
            while not self._closed and self.channel.readyState == "open":
                buffered = getattr(self.channel, "bufferedAmount", 0)
                if buffered > 131072:
                    now_m = time.monotonic()
                    if stalled_since is None:
                        stalled_since = now_m
                    elif (now_m - stalled_since) > 10.0:
                        # Stalled SCTP buffer for >10s continuously -> exit cleanly
                        break
                    congested_ticks += 1
                    if congested_ticks >= 4:
                        self._congestion_scale = max(0.55, self._congestion_scale * 0.85)
                        congested_ticks = 0
                    await asyncio.sleep(0.012)
                    continue
                else:
                    stalled_since = None
                    if self._congestion_scale < 1.0 and buffered < 32768:
                        self._congestion_scale = min(1.0, self._congestion_scale + 0.02)

                interval = 1.0 / max(15, min(60, self.track.active_fps))
                t0 = time.perf_counter()
                need_key = self._force_key
                if need_key:
                    self._force_key = False

                res = await loop.run_in_executor(self.track._cap_executor, self._capture_and_encode_annexb, need_key)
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
                pace = interval * (1.25 if self._congestion_scale < 0.8 else 1.0)
                wait = 0.075 if (res is None and is_idle) else max(0.004, pace - elapsed)
                await asyncio.sleep(wait)
        finally:
            self._close_codec()


# ==================== WebRTC Helper Utilities ====================
def _extract_dtls_fingerprint(sdp: str) -> str:
    """Extract the SHA-256 DTLS certificate fingerprint from local WebRTC SDP."""
    m = re.search(r"a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)", str(sdp or ""), flags=re.IGNORECASE)
    return m.group(1).upper() if m else ""


def _turn_url_priority(url: str, force_relay: bool) -> int:
    low = str(url or "").strip().lower()
    if low.startswith("turns:"):
        return 0 if force_relay else 2
    if low.startswith("turn:") and "transport=tcp" in low:
        return 1 if force_relay else 3
    if low.startswith("turn:"):
        return 2 if force_relay else 1
    return 4  # stun: / stuns:


def _convert_ice_servers(raw_servers: Any, cfg: dict, force_relay: bool = False) -> list[RTCIceServer]:
    """
    Convert JS RTCIceServer dicts + optional custom TURN config into aiortc RTCIceServer objects.
    - User-configured `cfg["turn_url"]` is ALWAYS placed first so it is never shadowed.
    - When `force_relay=True`, TCP/TLS TURN URLs (`turns:` and `turn:...?transport=tcp`) are
      reordered ahead of UDP `turn:` so aiortc's single-TURN selector picks TCP/TLS relay.
    """
    ordered_entries: list[tuple[int, int, RTCIceServer]] = []
    seq = 0

    # 1) User-configured custom TURN goes FIRST
    turn_url = str(cfg.get("turn_url") or "").strip()
    if turn_url:
        custom_urls = [u.strip() for u in turn_url.split(",") if u.strip()]
        if force_relay:
            custom_urls.sort(key=lambda u: _turn_url_priority(u, True))
        if custom_urls:
            t_kwargs: dict[str, Any] = {"urls": custom_urls}
            t_user = str(cfg.get("turn_username") or "").strip()
            t_cred = str(cfg.get("turn_credential") or "").strip()
            if t_user:
                t_kwargs["username"] = t_user
            if t_cred:
                t_kwargs["credential"] = t_cred
            try:
                ordered_entries.append((-1, seq, RTCIceServer(**t_kwargs)))
                seq += 1
            except Exception:
                pass

    # 2) Worker-provided / dynamic STUN + TURN servers
    if isinstance(raw_servers, list):
        for item in raw_servers:
            if not isinstance(item, dict):
                continue
            urls = item.get("urls")
            if isinstance(urls, str) and urls.strip():
                url_list = [urls.strip()]
            elif isinstance(urls, list):
                url_list = [str(u).strip() for u in urls if isinstance(u, str) and u.strip()]
            else:
                continue
            if not url_list:
                continue

            if force_relay:
                url_list = sorted(url_list, key=lambda u: _turn_url_priority(u, True))

            username = item.get("username")
            credential = item.get("credential")
            kwargs: dict[str, Any] = {"urls": url_list}
            if isinstance(username, str) and username:
                kwargs["username"] = username
            if isinstance(credential, str) and credential:
                kwargs["credential"] = credential
            try:
                best_prio = min(_turn_url_priority(u, force_relay) for u in url_list)
                ordered_entries.append((best_prio if force_relay else 10, seq, RTCIceServer(**kwargs)))
                seq += 1
            except Exception:
                continue

    if force_relay:
        ordered_entries.sort(key=lambda pair: (pair[0], pair[1]))

    servers = [srv for _prio, _idx, srv in ordered_entries]

    if not servers:
        servers = [
            RTCIceServer(urls=["stun:stun.l.google.com:19302"]),
            RTCIceServer(urls=["stun:stun.cloudflare.com:3478"]),
        ]
    return servers


GLOBAL_ENGINE_MUTEX_NAME = "Global\\TouchDeskHostEngine_v1"
LOCAL_ENGINE_MUTEX_NAME = "Local\\TouchDeskHostEngine_v1"
CLIPBOARD_IMG_CHUNK_CHARS = 24576
CLIPBOARD_IMG_MAX_B64_CHARS = 4_500_000


def acquire_global_engine_mutex():
    """
    Acquire system-wide Global\\TouchDeskHostEngine_v1 mutex so SYSTEM --worker and
    User GUI (or --boot) NEVER connect simultaneously and fight over the same Room ID.
    Returns HANDLE if acquired, or None if another engine instance already owns it.
    """
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPWSTR]
    k32.CreateMutexW.restype = wintypes.HANDLE
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL

    handle = k32.CreateMutexW(None, False, GLOBAL_ENGINE_MUTEX_NAME)
    err = ctypes.get_last_error()
    if handle:
        if err == 183:  # ERROR_ALREADY_EXISTS
            k32.CloseHandle(handle)
            return None
        return handle

    # Non-admin session cannot create Global\ mutex (ERROR_ACCESS_DENIED = 5);
    # first check if Global\ already exists via OpenMutexW, else fall back to Local\.
    if err == 5:
        k32.OpenMutexW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPWSTR]
        k32.OpenMutexW.restype = wintypes.HANDLE
        SYNCHRONIZE = 0x00100000
        existing = k32.OpenMutexW(SYNCHRONIZE, False, GLOBAL_ENGINE_MUTEX_NAME)
        if existing:
            k32.CloseHandle(existing)
            return None
        local_h = k32.CreateMutexW(None, False, LOCAL_ENGINE_MUTEX_NAME)
        local_err = ctypes.get_last_error()
        if local_h:
            if local_err == 183:
                k32.CloseHandle(local_h)
                return None
            return local_h
    return None


def release_mutex_handle(handle) -> None:
    if not handle:
        return
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.ReleaseMutex.argtypes = [wintypes.HANDLE]
        k32.ReleaseMutex.restype = wintypes.BOOL
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        k32.ReleaseMutex(handle)
        k32.CloseHandle(handle)
    except Exception:
        pass


# ==================== Background WebRTC Engine ====================
class HostEngine:
    def __init__(
        self,
        cfg: dict,
        on_status: Callable[[str, str], None],
        on_approval_request: Optional[Callable[[str, str, str, int, Callable[[str], None]], None]] = None,
        on_otp_rotated: Optional[Callable[[str], None]] = None,
        watch_stop_event: bool = False,
    ):
        self.cfg = cfg
        self.on_status = on_status
        self.on_approval_request = on_approval_request
        self.on_otp_rotated = on_otp_rotated
        self._watch_stop_event = bool(watch_stop_event)
        self.peers: Dict[str, RTCPeerConnection] = {}
        self.tracks: Dict[str, DesktopVideoTrack] = {}
        self.audio_tracks: Dict[str, WasapiLoopbackAudioTrack] = {}
        self.streamers: Dict[str, DirectAnnexBStreamer] = {}
        self.file_sessions: Dict[str, FileTransferSession] = {}
        self.session_auth_modes: Dict[str, str] = {}
        self._pending_ice: Dict[str, list[dict[str, Any]]] = {}
        self._clip_img_buffers: Dict[str, dict[str, Any]] = {}
        self._auth_tasks: Dict[str, asyncio.Task] = {}
        self.security = SecurityManager()
        self.privacy_curtain = PrivacyCurtainManager()
        self._dynamic_ice_raw: list[dict[str, Any]] = []
        self._dynamic_ice_fetched_at: float = 0.0
        self._room_auth_nonce: str = ""
        self._local_macs: list[str] = []
        self._broadcast_ip: str = "255.255.255.255"
        self._stop_flag = False
        self._active_ws = None
        self._engine_mutex = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._thread: Optional[threading.Thread] = None

    def start(self) -> bool:
        if self._engine_mutex is None:
            self._engine_mutex = acquire_global_engine_mutex()
            if self._engine_mutex is None:
                return False
        self._stop_flag = False
        self._thread = threading.Thread(target=self._run_thread, daemon=True)
        self._thread.start()
        return True

    def stop(self):
        self._stop_flag = True
        release_all_locks(self.privacy_curtain)
        if self._loop and self._loop.is_running():
            fut = asyncio.run_coroutine_threadsafe(self._shutdown(), self._loop)
            try:
                fut.result(timeout=2.0)
            except Exception:
                pass
        else:
            release_mutex_handle(self._engine_mutex)
            self._engine_mutex = None

    def apply_resolution_all(self, mode: str):
        for track in list(self.tracks.values()):
            track.set_resolution(mode)
        for st in list(self.streamers.values()):
            st.request_keyframe()

    async def _shutdown(self):
        self._stop_flag = True
        for t in list(self._auth_tasks.values()):
            t.cancel()
        self._auth_tasks.clear()
        self._pending_ice.clear()
        self._clip_img_buffers.clear()
        ws = self._active_ws
        self._active_ws = None
        if ws is not None:
            try:
                await ws.close()
            except Exception:
                pass
        for cid in list(self.peers.keys()):
            await self._close_peer(cid)
        release_all_locks(self.privacy_curtain)
        # Restore Windows power management on the same engine thread that enabled it
        set_prevent_sleep(False)
        release_mutex_handle(self._engine_mutex)
        self._engine_mutex = None

    async def _close_peer(self, client_id: str):
        self._pending_ice.pop(client_id, None)
        fs = self.file_sessions.pop(client_id, None)
        if fs:
            try:
                fs.close()
            except Exception:
                pass
        st = self.streamers.pop(client_id, None)
        if st:
            st.stop()
        at = self.audio_tracks.pop(client_id, None)
        if at:
            try:
                at.stop()
            except Exception:
                pass
        track = self.tracks.pop(client_id, None)
        if track:
            track.stop()
        pc = self.peers.pop(client_id, None)
        if pc:
            try:
                await pc.close()
            except Exception:
                pass

        # Always release privacy curtain and host input lock on peer disconnect
        self.privacy_curtain.force_disable()
        release_all_locks(self.privacy_curtain)

        auth_mode = self.session_auth_modes.pop(client_id, "")
        if auth_mode == "otp":
            new_otp = rotate_otp()
            if self.on_otp_rotated:
                try:
                    self.on_otp_rotated(new_otp)
                except Exception:
                    pass

        if not self.peers and not self._stop_flag:
            # Stay awake in system-standby mode (monitor may sleep, CPU/network stay online)
            set_prevent_sleep(True, display_required=False)

    def _run_thread(self):
        self._loop = asyncio.new_event_loop()
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self._loop_forever())
        finally:
            try:
                self._loop.run_until_complete(self._shutdown())
            except Exception:
                pass
            try:
                self._loop.close()
            except Exception:
                pass

    async def _worker_stop_event_watcher(self):
        """Poll Global\\TouchDeskWorkerStop_v1 so TouchDeskService stops --worker gracefully."""
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.OpenEventW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPWSTR]
        k32.OpenEventW.restype = wintypes.HANDLE
        k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        k32.WaitForSingleObject.restype = wintypes.DWORD
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        SYNCHRONIZE = 0x00100000
        WAIT_OBJECT_0 = 0x00000000

        h_evt = None
        try:
            while not self._stop_flag:
                if not h_evt:
                    h_evt = k32.OpenEventW(SYNCHRONIZE, False, WORKER_STOP_EVENT_NAME)
                if h_evt and k32.WaitForSingleObject(h_evt, 0) == WAIT_OBJECT_0:
                    self._stop_flag = True
                    ws = self._active_ws
                    if ws is not None:
                        try:
                            await ws.close()
                        except Exception:
                            pass
                    break
                await asyncio.sleep(0.25)
        except asyncio.CancelledError:
            return
        finally:
            if h_evt:
                try:
                    k32.CloseHandle(h_evt)
                except Exception:
                    pass

    async def _heartbeat_loop(self, ws):
        try:
            while not self._stop_flag:
                await asyncio.sleep(15.0)
                if self._stop_flag:
                    break
                await ws.send(json.dumps({"type": "ping", "ts": int(time.time() * 1000)}))
        except asyncio.CancelledError:
            return
        except Exception:
            return

    def _fetch_ice_servers_http(self) -> list[dict[str, Any]]:
        """Authenticated HTTP fetch of /api/ice so TURN credentials never expire on long-running hosts."""
        import urllib.request

        device_id = str(self.cfg.get("device_id") or "").replace(" ", "").strip()
        host_token = str(self.cfg.get("host_token") or "").strip()
        signal_url = str(self.cfg.get("signal_url") or DEFAULT_SIGNAL_URL).rstrip("/")
        http_base = re.sub(r"^wss://", "https://", re.sub(r"^ws://", "http://", signal_url, flags=re.I), flags=re.I)
        headers = {"User-Agent": f"TouchDesk-Host/{APP_VERSION}"}
        if host_token:
            headers["Authorization"] = f"Bearer {host_token}"
        query = f"?roomId={urllib.parse.quote(device_id, safe='')}" if device_id else ""
        req = urllib.request.Request(f"{http_base}/api/ice{query}", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
                if isinstance(data.get("iceServers"), list):
                    return data["iceServers"]
        except Exception:
            pass
        return []

    async def _loop_forever(self):
        device_id = str(self.cfg["device_id"]).replace(" ", "").strip()
        host_token = str(self.cfg.get("host_token") or "").strip()
        signal_url = str(self.cfg.get("signal_url") or DEFAULT_SIGNAL_URL).rstrip("/")
        token_qs = f"&hostToken={urllib.parse.quote(host_token, safe='')}" if host_token else ""
        ws_url = f"{signal_url}/ws/room/{device_id}?role=host{token_qs}"

        # Keep unattended Windows host awake (system required; display allowed to turn off when idle)
        set_prevent_sleep(True, display_required=False)

        # Ensure shared OTP is initialized at engine startup
        get_or_create_otp()
        backoff = 1.0

        stop_watcher_task: Optional[asyncio.Task] = None
        if self._watch_stop_event:
            stop_watcher_task = asyncio.create_task(self._worker_stop_event_watcher())

        try:
            while not self._stop_flag:
                self.on_status("connecting", MESSAGES["status"]["connecting"])
                hb_task: Optional[asyncio.Task] = None
                try:
                    async with websockets.connect(ws_url, ping_interval=15, ping_timeout=10) as ws:
                        self._active_ws = ws
                        backoff = 1.0
                        self.on_status("ready", MESSAGES["status"]["ready"])

                        try:
                            macs, bcast = await asyncio.to_thread(discover_local_macs)
                            self._local_macs = macs
                            self._broadcast_ip = bcast
                        except Exception:
                            self._local_macs = []
                            self._broadcast_ip = "255.255.255.255"

                        await ws.send(
                            json.dumps(
                                {
                                    "type": "host_hello",
                                    "macAddresses": self._local_macs,
                                    "broadcastIp": self._broadcast_ip,
                                    "hostname": socket.gethostname(),
                                    "version": APP_VERSION,
                                }
                            )
                        )

                        hb_task = asyncio.create_task(self._heartbeat_loop(ws))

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
                        jitter = random.uniform(0.0, 0.4)
                        await asyncio.sleep(min(6.0, backoff) + jitter)
                        backoff = min(6.0, backoff * 1.8)
                finally:
                    self._active_ws = None
                    if hb_task is not None:
                        hb_task.cancel()
        finally:
            if stop_watcher_task is not None:
                stop_watcher_task.cancel()

    async def _add_ice_candidate_safe(self, pc: RTCPeerConnection, cand_dict: dict) -> None:
        if not isinstance(cand_dict, dict) or not cand_dict.get("candidate"):
            return
        try:
            c = candidate_from_sdp(cand_dict["candidate"].split(":", 1)[-1])
            c.sdpMid = cand_dict.get("sdpMid")
            c.sdpMLineIndex = cand_dict.get("sdpMLineIndex")
            await pc.addIceCandidate(c)
        except Exception:
            pass

    async def _handle_signal(self, ws, msg: dict):
        mtype = msg.get("type")
        client_id = str(msg.get("fromClientId") or msg.get("clientId") or "default")

        if mtype == "pong":
            return

        if mtype in ("client_joined", "request_challenge"):
            nonce = self.security.issue_nonce(client_id)
            try:
                await ws.send(
                    json.dumps(
                        {
                            "type": "auth_challenge",
                            "targetClientId": client_id,
                            "authNonce": nonce,
                        }
                    )
                )
            except Exception:
                pass
            return

        if mtype == "client_left":
            self._pending_ice.pop(client_id, None)
            old_auth = self._auth_tasks.pop(client_id, None)
            if old_auth and not old_auth.done():
                old_auth.cancel()
            pc = self.peers.get(client_id)
            if pc is not None and pc.connectionState != "connected":
                await self._close_peer(client_id)
                if not self.peers:
                    self.on_status("ready", MESSAGES["status"]["ready"])
            return

        if mtype == "host_registered":
            if isinstance(msg.get("iceServers"), list):
                self._dynamic_ice_raw = msg["iceServers"]
                self._dynamic_ice_fetched_at = time.time()
            if msg.get("authNonce"):
                self._room_auth_nonce = str(msg["authNonce"])
            return

        if mtype == "send_wol":
            mac_list = msg.get("macAddresses") or []
            bcast = str(msg.get("broadcastIp") or self._broadcast_ip or "255.255.255.255")
            sent = await asyncio.to_thread(send_wol_magic_packets, mac_list, bcast)
            if msg.get("fromClientId"):
                try:
                    await ws.send(
                        json.dumps(
                            {
                                "type": "wol_ack",
                                "targetClientId": client_id,
                                "ok": sent > 0,
                                "sent": sent,
                            }
                        )
                    )
                except Exception:
                    pass
            return

        if mtype == "auth_offer":
            prev_task = self._auth_tasks.pop(client_id, None)
            if prev_task and not prev_task.done():
                prev_task.cancel()
            task = asyncio.create_task(self._handle_auth_offer(ws, msg, client_id))
            self._auth_tasks[client_id] = task
            task.add_done_callback(lambda _t, cid=client_id: self._auth_tasks.pop(cid, None))
            return

        if mtype == "ice":
            cand_dict = msg.get("candidate")
            if not isinstance(cand_dict, dict) or not cand_dict.get("candidate"):
                return
            pc = self.peers.get(client_id)
            if pc is not None and pc.remoteDescription is not None:
                await self._add_ice_candidate_safe(pc, cand_dict)
            else:
                q = self._pending_ice.setdefault(client_id, [])
                if len(q) < 32:
                    q.append(cand_dict)

    async def _handle_auth_offer(self, ws, msg: dict, client_id: str):
        try:
            latest_cfg = load_or_create_config()
            self.cfg.update(latest_cfg)
            device_id = str(self.cfg["device_id"]).replace(" ", "").strip()
            current_otp = get_or_create_otp()

            auth_nonce = str(msg.get("authNonce") or "")
            password_hash = str(msg.get("passwordHash") or "")
            password_upper_hash = str(msg.get("passwordUpperHash") or "")
            legacy_password = str(msg.get("password") or "")
            client_device_id = str(msg.get("clientDeviceId") or "")
            client_name = str(msg.get("clientName") or "Web Client")
            # Rate-limit on Worker-injected clientIpHash (NEVER client-supplied clientDeviceId)
            client_ip_hash = str(msg.get("clientIpHash") or client_id)

            decision, mode_or_reason, err_msg = self.security.verify_auth(
                cfg=latest_cfg,
                device_id=device_id,
                otp=current_otp,
                auth_nonce=auth_nonce,
                password_hash=password_hash,
                legacy_password=legacy_password,
                client_device_id=client_device_id,
                client_key=client_ip_hash,
                nonce_client_id=client_id,
                password_upper_hash=password_upper_hash,
            )

            try:
                audit_path = PROGRAM_DATA_DIR / "auth_audit.log"
                if audit_path.exists() and audit_path.stat().st_size > 65536:
                    tail = audit_path.read_bytes()[-32768:]
                    audit_path.write_bytes(tail)
                ts_str = time.strftime("%Y-%m-%d %H:%M:%S")
                with audit_path.open("a", encoding="utf-8") as fh:
                    fh.write(f"{ts_str} | client={client_id} | decision={decision} | reason={mode_or_reason}\n")
            except Exception:
                pass

            if decision == "denied":
                await ws.send(
                    json.dumps(
                        {
                            "type": "error",
                            "code": mode_or_reason,
                            "targetClientId": client_id,
                            "message": err_msg,
                        }
                    )
                )
                return

            if decision == "need_approval":
                await ws.send(
                    json.dumps(
                        {
                            "type": "waiting_approval",
                            "targetClientId": client_id,
                            "timeoutSec": 30,
                        }
                    )
                )
                approval = await request_interactive_approval(
                    client_id=client_device_id or client_id,
                    client_name=client_name,
                    timeout_sec=30,
                    in_process_callback=self.on_approval_request,
                )
                if approval != "approved":
                    err_code = "approval_timeout" if approval == "timeout" else "approval_rejected"
                    await ws.send(
                        json.dumps(
                            {
                                "type": "error",
                                "code": err_code,
                                "targetClientId": client_id,
                                "message": MESSAGES["errors"][err_code],
                            }
                        )
                    )
                    return
                mode_or_reason = "interactive"

            # Close ALL previous peers/tracks (a browser refresh generates a new clientId,
            # so closing only `client_id` would leave zombie video encoders burning CPU!)
            for old_cid in list(self.peers.keys()):
                await self._close_peer(old_cid)

            if isinstance(msg.get("iceServers"), list) and len(msg["iceServers"]) > 0:
                ice_source = msg["iceServers"]
                self._dynamic_ice_raw = ice_source
                self._dynamic_ice_fetched_at = time.time()
            else:
                if (not self._dynamic_ice_raw) or ((time.time() - self._dynamic_ice_fetched_at) > 43200):
                    fresh_ice = await asyncio.to_thread(self._fetch_ice_servers_http)
                    if fresh_ice:
                        self._dynamic_ice_raw = fresh_ice
                        self._dynamic_ice_fetched_at = time.time()
                ice_source = self._dynamic_ice_raw

            force_relay = bool(msg.get("forceRelay", False))
            rtc_config = RTCConfiguration(
                iceServers=_convert_ice_servers(ice_source, latest_cfg, force_relay=force_relay)
            )
            pc = RTCPeerConnection(configuration=rtc_config)
            self.peers[client_id] = pc
            self.session_auth_modes[client_id] = mode_or_reason

            use_webcodecs = bool(msg.get("webcodecs"))
            fps = int(self.cfg.get("fps") or 30)
            res_mode = str(self.cfg.get("res_mode") or "auto")
            init_w = RES_PRESETS[res_mode][0] if res_mode in RES_PRESETS else int(self.cfg.get("max_width") or 1280)
            video_track = DesktopVideoTrack(fps=fps, res_mode=res_mode, initial_max_width=init_w)
            req_quality = str(msg.get("quality") or "").strip().lower()
            if req_quality in QUALITY_PROFILES:
                video_track.set_quality(req_quality)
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

            # Attach WASAPI System Audio Loopback track when requested & available
            audio_track = WasapiLoopbackAudioTrack()
            self.audio_tracks[client_id] = audio_track
            offer_sdp = str(msg.get("sdp") or "")
            if bool(msg.get("audio")) and audio_track.available and ("m=audio" in offer_sdp):
                try:
                    pc.addTrack(audio_track)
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

                if channel.label == "file":
                    self.file_sessions[client_id] = FileTransferSession(channel)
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
                            st.reconfigure_bitrate(video_track.target_bitrate)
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

                    if ptype == "set_quality":
                        preset = str(payload.get("preset") or payload.get("quality") or "balanced")
                        q_key, new_w, new_h, new_fps, new_br = video_track.set_quality(preset)
                        st = self.streamers.get(client_id)
                        if st:
                            st.reconfigure_bitrate(new_br)
                            st.request_keyframe()
                        try:
                            channel.send(
                                json.dumps(
                                    {
                                        "type": "quality_changed",
                                        "preset": q_key,
                                        "quality": q_key,
                                        "width": new_w,
                                        "height": new_h,
                                        "fps": new_fps,
                                        "bitrate": new_br,
                                    }
                                )
                            )
                        except Exception:
                            pass
                        return

                    if ptype == "set_audio":
                        want_audio = bool(payload.get("enabled", False))
                        at = self.audio_tracks.get(client_id)
                        actual = at.set_enabled(want_audio) if at is not None else False
                        try:
                            channel.send(
                                json.dumps(
                                    {
                                        "type": "audio_state",
                                        "enabled": actual,
                                        "available": bool(at and at.available),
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
                        text_val = str(payload.get("text") or "")

                        async def _do_clip_set_text():
                            ok = await asyncio.to_thread(set_clipboard_text, text_val)
                            try:
                                if channel.readyState == "open":
                                    channel.send(json.dumps({"type": "clipboard_ack", "kind": "text", "ok": ok}))
                            except Exception:
                                pass

                        asyncio.create_task(_do_clip_set_text())
                        return

                    if ptype == "clipboard_set_image":
                        img_val = str(payload.get("imageBase64") or "")

                        async def _do_clip_set_img():
                            ok = await asyncio.to_thread(set_clipboard_image_png_b64, img_val)
                            try:
                                if channel.readyState == "open":
                                    channel.send(json.dumps({"type": "clipboard_ack", "kind": "image", "ok": ok}))
                            except Exception:
                                pass

                        asyncio.create_task(_do_clip_set_img())
                        return

                    if ptype == "clipboard_img_start":
                        tid = str(payload.get("transferId") or "").strip()[:32]
                        total_chunks = max(1, min(512, int(payload.get("totalChunks") or 1)))
                        if tid:
                            # Prune stale incomplete clipboard buffers (> 30s) or cap at 4
                            now_m = time.monotonic()
                            for k in list(self._clip_img_buffers.keys()):
                                if (now_m - self._clip_img_buffers[k].get("createdAt", 0.0)) > 30.0:
                                    self._clip_img_buffers.pop(k, None)
                            while len(self._clip_img_buffers) >= 4:
                                self._clip_img_buffers.pop(next(iter(self._clip_img_buffers)), None)
                            self._clip_img_buffers[tid] = {
                                "chunks": {},
                                "totalChunks": total_chunks,
                                "totalLen": 0,
                                "createdAt": now_m,
                            }
                        return

                    if ptype == "clipboard_img_chunk":
                        tid = str(payload.get("transferId") or "").strip()[:32]
                        buf = self._clip_img_buffers.get(tid)
                        if buf is not None:
                            idx = int(payload.get("index") or 0)
                            chunk_str = str(payload.get("data") or "")
                            if 0 <= idx < buf["totalChunks"] and (buf["totalLen"] + len(chunk_str)) <= CLIPBOARD_IMG_MAX_B64_CHARS:
                                if idx not in buf["chunks"]:
                                    buf["totalLen"] += len(chunk_str)
                                buf["chunks"][idx] = chunk_str
                        return

                    if ptype == "clipboard_img_end":
                        tid = str(payload.get("transferId") or "").strip()[:32]
                        buf = self._clip_img_buffers.pop(tid, None)
                        if buf is not None:
                            ordered = [buf["chunks"].get(i, "") for i in range(buf["totalChunks"])]
                            full_b64 = "".join(ordered)

                            async def _do_clip_set_chunked_img(img_data: str = full_b64):
                                ok = await asyncio.to_thread(set_clipboard_image_png_b64, img_data) if img_data else False
                                try:
                                    if channel.readyState == "open":
                                        channel.send(json.dumps({"type": "clipboard_ack", "kind": "image", "ok": ok}))
                                except Exception:
                                    pass

                            asyncio.create_task(_do_clip_set_chunked_img())
                        return

                    if ptype == "clipboard_get":

                        async def _do_clip_get():
                            img_b64 = await asyncio.to_thread(get_clipboard_image_png_b64)
                            if img_b64:
                                try:
                                    if len(img_b64) <= CLIPBOARD_IMG_CHUNK_CHARS:
                                        if channel.readyState == "open":
                                            channel.send(
                                                json.dumps(
                                                    {
                                                        "type": "clipboard_data",
                                                        "kind": "image",
                                                        "imageBase64": img_b64,
                                                        "text": "",
                                                    }
                                                )
                                            )
                                    else:
                                        tid = secrets.token_hex(6)
                                        total_chunks = (len(img_b64) + CLIPBOARD_IMG_CHUNK_CHARS - 1) // CLIPBOARD_IMG_CHUNK_CHARS
                                        if channel.readyState != "open":
                                            return
                                        channel.send(
                                            json.dumps(
                                                {
                                                    "type": "clipboard_img_start",
                                                    "transferId": tid,
                                                    "totalChunks": total_chunks,
                                                    "totalSize": len(img_b64),
                                                }
                                            )
                                        )
                                        for idx in range(total_chunks):
                                            if channel.readyState != "open":
                                                return
                                            while getattr(channel, "bufferedAmount", 0) > 131072 and channel.readyState == "open":
                                                await asyncio.sleep(0.008)
                                            part = img_b64[idx * CLIPBOARD_IMG_CHUNK_CHARS : (idx + 1) * CLIPBOARD_IMG_CHUNK_CHARS]
                                            channel.send(
                                                json.dumps(
                                                    {
                                                        "type": "clipboard_img_chunk",
                                                        "transferId": tid,
                                                        "index": idx,
                                                        "data": part,
                                                    }
                                                )
                                            )
                                            await asyncio.sleep(0)
                                        if channel.readyState == "open":
                                            channel.send(json.dumps({"type": "clipboard_img_end", "transferId": tid}))
                                except Exception:
                                    pass
                                return

                            txt = await asyncio.to_thread(get_clipboard_text)
                            reply = {"type": "clipboard_data", "kind": "text", "text": txt}
                            try:
                                if channel.readyState == "open":
                                    channel.send(json.dumps(reply))
                            except Exception:
                                pass

                        asyncio.create_task(_do_clip_get())
                        return

                    if ptype == "set_privacy_curtain":
                        want_curtain = bool(payload.get("enabled", False))

                        async def _do_privacy_curtain():
                            actual = await asyncio.to_thread(self.privacy_curtain.set_enabled, want_curtain)
                            ok = actual == want_curtain
                            if actual:
                                self.on_status("connected", MESSAGES["status"]["privacy_active"])
                            else:
                                self.on_status("connected", MESSAGES["status"]["connected"])
                            try:
                                if channel.readyState == "open":
                                    channel.send(
                                        json.dumps(
                                            {
                                                "type": "privacy_curtain_state",
                                                "enabled": actual,
                                                "ok": ok,
                                            }
                                        )
                                    )
                            except Exception:
                                pass

                        asyncio.create_task(_do_privacy_curtain())
                        return

                    if ptype == "set_host_input_lock":
                        want_lock = bool(payload.get("locked", payload.get("enabled", False)))

                        async def _do_input_lock():
                            ok = await asyncio.to_thread(set_host_input_lock, want_lock)
                            try:
                                if channel.readyState == "open":
                                    channel.send(
                                        json.dumps(
                                            {
                                                "type": "host_input_lock_state",
                                                "locked": want_lock if ok else False,
                                                "ok": ok,
                                            }
                                        )
                                    )
                            except Exception:
                                pass

                        asyncio.create_task(_do_input_lock())
                        return

                    if ptype == "remote_action":
                        act = str(payload.get("action") or "")

                        async def _do_remote_action():
                            ok = await asyncio.to_thread(execute_remote_action, act)
                            try:
                                if channel.readyState == "open":
                                    channel.send(json.dumps({"type": "remote_action_ack", "action": act, "ok": ok}))
                            except Exception:
                                pass

                        asyncio.create_task(_do_remote_action())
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

            offer = RTCSessionDescription(sdp=offer_sdp, type="offer")
            await pc.setRemoteDescription(offer)

            # Flush any early trickle ICE candidates that arrived before setRemoteDescription
            buffered_ice = self._pending_ice.pop(client_id, [])
            for cand_dict in buffered_ice:
                await self._add_ice_candidate_safe(pc, cand_dict)

            answer = await pc.createAnswer()
            await pc.setLocalDescription(answer)

            e2e_fp = _extract_dtls_fingerprint(pc.localDescription.sdp)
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
                        "e2eFingerprint": e2e_fp,
                        "audioAvailable": bool(audio_track.available),
                        "quality": video_track.quality_preset,
                        "macAddresses": self._local_macs,
                    }
                )
            )
        except asyncio.CancelledError:
            return
        except Exception:
            try:
                await self._close_peer(client_id)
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
        self._pending_update: Optional[dict] = None
        self._active_approval_req_id: Optional[str] = None
        self._current_otp = get_or_create_otp()
        try:
            self._cfg_mtime = get_config_path().stat().st_mtime
        except Exception:
            self._cfg_mtime = 0.0

        self.root = tk.Tk()
        self.root.title(MESSAGES["window"]["title"].format(version=APP_VERSION))
        win_w, win_h = 468, 468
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
            self.engine = HostEngine(
                self.cfg,
                self._on_engine_status,
                on_approval_request=self._on_in_process_approval,
                on_otp_rotated=self._on_otp_rotated,
            )
            if not self.engine.start():
                self.engine = None
                self.service_mode = True
                self._update_status_ui("#16A34A", MESSAGES["status"]["service_active"])

        self._start_tray()
        self._schedule_auto_service_setup()
        self.root.after(400, self._poll_ipc_and_state)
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

        tk.Frame(card, height=1, bg="#ECECE8").pack(fill="x", pady=(0, 12))

        # One-Time Password (OTP) row
        tk.Label(
            card,
            text=MESSAGES["fields"]["one_time_password"],
            bg="#FFFFFF",
            fg="#5C5C58",
            font=("Segoe UI", 9),
        ).pack(anchor="w")
        otp_row = tk.Frame(card, bg="#FFFFFF")
        otp_row.pack(fill="x", pady=(2, 12))

        self.otp_var = tk.StringVar(value=self._current_otp)
        tk.Label(
            otp_row,
            textvariable=self.otp_var,
            bg="#FFFFFF",
            fg="#141413",
            font=("Consolas", 15, "bold"),
        ).pack(side="left")

        otp_btn_group = tk.Frame(otp_row, bg="#FFFFFF")
        otp_btn_group.pack(side="right")

        self.copy_otp_btn = tk.Button(
            otp_btn_group,
            text=MESSAGES["buttons"]["copy"],
            command=self._copy_otp,
            bg="#F0F0ED",
            fg="#141413",
            activebackground="#E7E7E3",
            relief="flat",
            padx=10,
            pady=4,
            font=("Segoe UI", 9),
            cursor="hand2",
        )
        self.copy_otp_btn.pack(side="left", padx=(0, 6))

        tk.Button(
            otp_btn_group,
            text=MESSAGES["buttons"]["rotate_otp"],
            command=self._rotate_otp_manual,
            bg="#F0F0ED",
            fg="#141413",
            activebackground="#E7E7E3",
            relief="flat",
            padx=10,
            pady=4,
            font=("Segoe UI", 9),
            cursor="hand2",
        ).pack(side="left")

        tk.Frame(card, height=1, bg="#ECECE8").pack(fill="x", pady=(0, 12))

        # Permanent Password row
        tk.Label(
            card,
            text=MESSAGES["fields"]["permanent_password"],
            bg="#FFFFFF",
            fg="#5C5C58",
            font=("Segoe UI", 9),
        ).pack(anchor="w")
        pw_row = tk.Frame(card, bg="#FFFFFF")
        pw_row.pack(fill="x", pady=(2, 14))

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

        actions_top = tk.Frame(card, bg="#FFFFFF")
        actions_top.pack(fill="x", pady=(4, 6))

        tk.Button(
            actions_top,
            text=MESSAGES["buttons"]["security_settings"],
            command=self._open_security_settings,
            bg="#F0F0ED",
            fg="#141413",
            activebackground="#E7E7E3",
            relief="flat",
            padx=10,
            pady=7,
            font=("Segoe UI", 9),
            cursor="hand2",
        ).pack(side="left", fill="x", expand=True, padx=(0, 6))

        self.update_btn = tk.Button(
            actions_top,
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
        self.update_btn.pack(side="left", fill="x", expand=True)

        actions = tk.Frame(card, bg="#FFFFFF")
        actions.pack(fill="x", pady=(0, 0))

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
                if not is_boot_task_installed():
                    install_boot_task(INSTALLED_EXE)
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
                self.engine = HostEngine(
                    self.cfg,
                    self._on_engine_status,
                    on_approval_request=self._on_in_process_approval,
                    on_otp_rotated=self._on_otp_rotated,
                )
                self.engine.start()
        except Exception:
            if not self.service_mode and self.engine is None:
                self.engine = HostEngine(
                    self.cfg,
                    self._on_engine_status,
                    on_approval_request=self._on_in_process_approval,
                    on_otp_rotated=self._on_otp_rotated,
                )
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

    def _copy_otp(self):
        otp_val = self.otp_var.get().strip()
        self.root.clipboard_clear()
        self.root.clipboard_append(otp_val)
        self.copy_otp_btn.config(text=MESSAGES["buttons"]["copied"])
        self.root.after(1200, lambda: self.copy_otp_btn.config(text=MESSAGES["buttons"]["copy"]))

    def _rotate_otp_manual(self):
        new_otp = rotate_otp()
        self._current_otp = new_otp
        self.otp_var.set(new_otp)

    def _on_otp_rotated(self, new_otp: str):
        self._current_otp = new_otp
        try:
            self.root.after(0, lambda: self.otp_var.set(new_otp))
        except Exception:
            pass

    def _poll_ipc_and_state(self):
        try:
            try:
                cfg_path = get_config_path()
                if cfg_path.exists():
                    mtime = cfg_path.stat().st_mtime
                    if mtime != self._cfg_mtime:
                        self._cfg_mtime = mtime
                        latest_cfg = load_or_create_config()
                        self.cfg.update(latest_cfg)
                        fmt_id = format_device_id(self.cfg["device_id"])
                        if fmt_id != self.id_var.get():
                            self.id_var.set(fmt_id)
                        if self.cfg["password"] != self.pw_var.get():
                            self.pw_var.set(self.cfg["password"])
            except Exception:
                pass

            shared_otp = get_or_create_otp()
            if shared_otp and shared_otp != self.otp_var.get():
                self._current_otp = shared_otp
                self.otp_var.set(shared_otp)

            pending = read_pending_approval()
            if pending:
                req_id = str(pending.get("request_id") or "")
                if req_id and req_id != self._active_approval_req_id:
                    remaining = max(1, int(round(float(pending.get("expires_at") or time.time()) - time.time())))
                    self._show_approval_modal(
                        req_id=req_id,
                        client_id=str(pending.get("client_id") or "unknown"),
                        client_name=str(pending.get("client_name") or "Web Client"),
                        timeout_sec=remaining,
                        resolve_cb=lambda dec, rid=req_id: write_approval_decision(rid, dec),
                    )
        except Exception:
            pass
        try:
            self.root.after(400, self._poll_ipc_and_state)
        except Exception:
            pass

    def _on_in_process_approval(
        self,
        req_id: str,
        client_id: str,
        client_name: str,
        timeout_sec: int,
        resolve_cb: Callable[[str], None],
    ):
        try:
            self.root.after(
                0,
                lambda: self._show_approval_modal(req_id, client_id, client_name, timeout_sec, resolve_cb),
            )
        except Exception:
            resolve_cb("rejected")

    def _show_approval_modal(
        self,
        req_id: str,
        client_id: str,
        client_name: str,
        timeout_sec: int,
        resolve_cb: Callable[[str], None],
    ):
        self._active_approval_req_id = req_id
        self.show_window()

        dlg = tk.Toplevel(self.root)
        dlg.title(MESSAGES["dialogs"]["approval_title"])
        dlg.configure(bg="#FFFFFF", padx=18, pady=16)
        dlg.resizable(False, False)
        dlg.attributes("-topmost", True)
        dlg.grab_set()

        resolved = [False]
        remaining = [max(1, int(timeout_sec))]

        body_var = tk.StringVar(
            value=MESSAGES["dialogs"]["approval_body"].format(
                client_name=client_name,
                client_id=client_id,
                seconds=remaining[0],
            )
        )

        tk.Label(
            dlg,
            text=MESSAGES["dialogs"]["approval_title"],
            bg="#FFFFFF",
            fg="#141413",
            font=("Segoe UI Semibold", 11),
        ).pack(anchor="w", pady=(0, 8))

        tk.Label(
            dlg,
            textvariable=body_var,
            bg="#FFFFFF",
            fg="#444440",
            justify="left",
            wraplength=360,
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(0, 14))

        def _finish(decision: str):
            if resolved[0]:
                return
            resolved[0] = True
            self._active_approval_req_id = None
            try:
                resolve_cb(decision)
            except Exception:
                pass
            try:
                dlg.destroy()
            except Exception:
                pass

        btn_row = tk.Frame(dlg, bg="#FFFFFF")
        btn_row.pack(fill="x")

        tk.Button(
            btn_row,
            text=MESSAGES["buttons"]["approve_connection"],
            command=lambda: _finish("approved"),
            bg="#141413",
            fg="#FFFFFF",
            activebackground="#2C2C29",
            activeforeground="#FFFFFF",
            relief="flat",
            padx=14,
            pady=7,
            font=("Segoe UI", 9),
            cursor="hand2",
        ).pack(side="left", fill="x", expand=True, padx=(0, 8))

        tk.Button(
            btn_row,
            text=MESSAGES["buttons"]["reject_connection"],
            command=lambda: _finish("rejected"),
            bg="#FFFFFF",
            fg="#DC2626",
            activebackground="#FEF2F2",
            activeforeground="#DC2626",
            highlightbackground="#FECACA",
            highlightthickness=1,
            relief="flat",
            padx=14,
            pady=7,
            font=("Segoe UI", 9),
            cursor="hand2",
        ).pack(side="right")

        dlg.protocol("WM_DELETE_WINDOW", lambda: _finish("rejected"))

        def _tick():
            if resolved[0] or not dlg.winfo_exists():
                return
            remaining[0] -= 1
            if remaining[0] <= 0:
                _finish("timeout")
                return
            body_var.set(
                MESSAGES["dialogs"]["approval_body"].format(
                    client_name=client_name,
                    client_id=client_id,
                    seconds=remaining[0],
                )
            )
            dlg.after(1000, _tick)

        dlg.after(1000, _tick)

    def _open_security_settings(self):
        latest = load_or_create_config()
        self.cfg.update(latest)

        dlg = tk.Toplevel(self.root)
        dlg.title(MESSAGES["dialogs"]["security_title"])
        dlg.configure(bg="#FFFFFF", padx=18, pady=16)
        dlg.resizable(False, False)
        dlg.transient(self.root)
        dlg.grab_set()

        wl_var = tk.BooleanVar(value=bool(self.cfg.get("whitelist_enabled", False)))
        click_var = tk.BooleanVar(value=bool(self.cfg.get("allow_click_approve", True)))

        tk.Checkbutton(
            dlg,
            text=MESSAGES["dialogs"]["whitelist_enable"],
            variable=wl_var,
            bg="#FFFFFF",
            fg="#141413",
            activebackground="#FFFFFF",
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(0, 4))

        tk.Label(
            dlg,
            text=MESSAGES["dialogs"]["whitelist_hint"],
            bg="#FFFFFF",
            fg="#5C5C58",
            font=("Segoe UI", 8),
        ).pack(anchor="w")

        wl_text = tk.Text(
            dlg,
            width=48,
            height=4,
            font=("Consolas", 9),
            bg="#F6F6F4",
            fg="#141413",
            relief="flat",
            highlightbackground="#E4E4E0",
            highlightthickness=1,
        )
        existing_wl = self.cfg.get("whitelist_ids") or []
        if isinstance(existing_wl, list):
            wl_text.insert("1.0", ", ".join(str(x) for x in existing_wl))
        else:
            wl_text.insert("1.0", str(existing_wl))
        wl_text.pack(fill="x", pady=(2, 10))

        tk.Checkbutton(
            dlg,
            text=MESSAGES["dialogs"]["click_approve_enable"],
            variable=click_var,
            bg="#FFFFFF",
            fg="#141413",
            activebackground="#FFFFFF",
            font=("Segoe UI", 9),
        ).pack(anchor="w", pady=(0, 10))

        tk.Label(
            dlg,
            text=MESSAGES["dialogs"]["turn_server_hint"],
            bg="#FFFFFF",
            fg="#5C5C58",
            font=("Segoe UI", 8),
        ).pack(anchor="w")

        turn_url_var = tk.StringVar(value=str(self.cfg.get("turn_url") or ""))
        turn_user_var = tk.StringVar(value=str(self.cfg.get("turn_username") or ""))
        turn_cred_var = tk.StringVar(value=str(self.cfg.get("turn_credential") or ""))

        tk.Entry(
            dlg,
            textvariable=turn_url_var,
            font=("Consolas", 9),
            bg="#F6F6F4",
            fg="#141413",
            relief="flat",
            highlightbackground="#E4E4E0",
            highlightthickness=1,
        ).pack(fill="x", pady=(2, 6))

        cred_row = tk.Frame(dlg, bg="#FFFFFF")
        cred_row.pack(fill="x", pady=(0, 12))

        tk.Entry(
            cred_row,
            textvariable=turn_user_var,
            font=("Consolas", 9),
            bg="#F6F6F4",
            fg="#141413",
            relief="flat",
            highlightbackground="#E4E4E0",
            highlightthickness=1,
        ).pack(side="left", fill="x", expand=True, padx=(0, 6))

        tk.Entry(
            cred_row,
            textvariable=turn_cred_var,
            show="*",
            font=("Consolas", 9),
            bg="#F6F6F4",
            fg="#141413",
            relief="flat",
            highlightbackground="#E4E4E0",
            highlightthickness=1,
        ).pack(side="left", fill="x", expand=True)

        def _save():
            raw_wl = wl_text.get("1.0", "end").strip()
            self.cfg["whitelist_enabled"] = bool(wl_var.get())
            self.cfg["whitelist_ids"] = sorted(parse_whitelist_ids(raw_wl))
            self.cfg["allow_click_approve"] = bool(click_var.get())
            self.cfg["turn_url"] = turn_url_var.get().strip()
            self.cfg["turn_username"] = turn_user_var.get().strip()
            self.cfg["turn_credential"] = turn_cred_var.get().strip()
            save_config(self.cfg)
            dlg.destroy()
            messagebox.showinfo(
                MESSAGES["dialogs"]["security_saved_title"],
                MESSAGES["dialogs"]["security_saved_body"],
                parent=self.root,
            )

        tk.Button(
            dlg,
            text=MESSAGES["buttons"]["save_security"],
            command=_save,
            bg="#141413",
            fg="#FFFFFF",
            activebackground="#2C2C29",
            activeforeground="#FFFFFF",
            relief="flat",
            padx=14,
            pady=7,
            font=("Segoe UI", 9),
            cursor="hand2",
        ).pack(fill="x")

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

        if not res.get("ok"):
            self.update_btn.config(state="normal", text=MESSAGES["buttons"]["check_update"])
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
            asset_name = str(res.get("asset_name") or "")
            sha256_url = str(res.get("sha256_url") or "")
            self._pending_update = res
            badge_text = MESSAGES["buttons"]["update_available_badge"].format(version=latest)
            self.update_btn.config(state="normal", text=badge_text)
            if silent:
                # Non-intrusive badge update only; never pop a blocking modal during silent startup check
                return
            confirmed = messagebox.askyesno(
                MESSAGES["dialogs"]["update_available_title"],
                MESSAGES["dialogs"]["update_available_body"].format(latest=latest, current=APP_VERSION),
                parent=self.root,
            )
            if confirmed and download_url:
                self._apply_update_async(download_url, latest, asset_name, sha256_url)
            return

        self._pending_update = None
        self.update_btn.config(state="normal", text=MESSAGES["buttons"]["check_update"])
        if not silent:
            messagebox.showinfo(
                MESSAGES["dialogs"]["up_to_date_title"],
                MESSAGES["dialogs"]["up_to_date_body"].format(version=APP_VERSION),
                parent=self.root,
            )

    def _apply_update_async(
        self,
        download_url: str,
        target_version: str,
        asset_name: str = "",
        sha256_url: str = "",
    ):
        self._checking_update = True
        self.update_btn.config(state="disabled", text=MESSAGES["buttons"]["updating"])

        def _worker():
            ok, err_msg = download_and_apply_update(
                download_url,
                target_version,
                asset_name=asset_name,
                sha256_url=sha256_url,
            )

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
        # HostEngine.stop() runs _shutdown() -> set_prevent_sleep(False) on the engine thread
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
    """Prevent multiple TouchDesk Host GUI instances from opening simultaneously."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPWSTR]
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    mutex = kernel32.CreateMutexW(None, False, "Local\\TouchDeskHostSingleInstance_v1")
    if ctypes.get_last_error() == 183:
        if mutex:
            kernel32.CloseHandle(mutex)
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
    engine_mutex = acquire_global_engine_mutex()
    if engine_mutex is None:
        return
    switch_to_input_desktop()
    cfg = load_or_create_config()
    engine = HostEngine(cfg, lambda _state, _text: None, watch_stop_event=True)
    engine._engine_mutex = engine_mutex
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
    import audio_loopback
    import clipboard_win32
    import file_transfer
    import messages
    import privacy_curtain
    import security_manager
    import updater
    import win_service
    import aiortc
    import PIL

    assert APP_VERSION == "1.2.3", f"Expected APP_VERSION 1.2.3, got {APP_VERSION!r}"
    assert isinstance(MESSAGES, dict) and "window" in MESSAGES and "errors" in MESSAGES
    assert callable(updater.check_for_update)
    assert callable(updater.build_self_update_ps1)
    assert callable(updater.verify_sha256_manifest)
    assert callable(clipboard_win32.get_clipboard_text)
    assert callable(clipboard_win32.get_clipboard_image_png_b64)
    assert callable(clipboard_win32.set_clipboard_image_png_b64)
    assert callable(win_service.switch_to_input_desktop)
    assert callable(win_service.install_boot_task)
    assert callable(win_service.run_boot_bootstrap)
    assert callable(win_service.harden_program_data_acl)
    assert hasattr(audio_loopback, "WasapiLoopbackAudioTrack")
    assert hasattr(file_transfer, "FileTransferSession")
    assert callable(file_transfer._is_path_allowed)
    assert hasattr(security_manager, "SecurityManager")
    assert hasattr(security_manager.SecurityManager, "issue_nonce")
    assert hasattr(security_manager.SecurityManager, "consume_nonce")
    assert callable(security_manager.send_wol_magic_packets)
    assert hasattr(privacy_curtain, "PrivacyCurtainManager")
    assert callable(privacy_curtain.execute_remote_action)
    assert av is not None and np is not None and aiortc is not None and mss is not None and PIL is not None
    assert messages.APP_VERSION == "1.2.3"
    _emit_smoke_test_line(f"SMOKE_TEST_OK v{APP_VERSION}")
    return 0


if __name__ == "__main__":
    if "--smoke-test" in sys.argv:
        sys.exit(run_smoke_test())

    if "--boot" in sys.argv:
        try:
            # Never spawn a worker in Session 0; only ensure TouchDeskService is running
            run_boot_bootstrap()
        except Exception:
            import traceback
            (PROGRAM_DATA_DIR / "boot_crash.log").write_text(traceback.format_exc(), encoding="utf-8")
        sys.exit(0)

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
