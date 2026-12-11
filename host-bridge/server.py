"""
RustDesk Touch — Live Windows WebSocket Host Bridge
Streams the real Windows desktop (JPEG frames via mss + Pillow) and injects
real mouse, scroll, Unicode (Thai/English), and Windows shortcut events via
Win32 SendInput over WebSocket port 21118.
"""

import argparse
import asyncio
import ctypes
from ctypes import wintypes
import io
import json
import os
import random
import re
import socket
import sys
import time
from pathlib import Path

import mss
from PIL import Image
import websockets

# ==================== Win32 SendInput Definitions ====================
user32 = ctypes.WinDLL("user32", use_last_error=True)

# Make process DPI-aware so screen capture & coordinates match 1:1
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
MOUSEEVENTF_ABSOLUTE = 0x8000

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
    _fields_ = [
        ("mi", MOUSEINPUT),
        ("ki", KEYBDINPUT),
        ("hi", HARDWAREINPUT),
    ]


class INPUT(ctypes.Structure):
    _fields_ = [
        ("type", wintypes.DWORD),
        ("union", _INPUT_UNION),
    ]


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
    "Meta": 0x5B,  # Left Windows key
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

EXTENDED_KEYS = {"LeftArrow", "UpArrow", "RightArrow", "DownArrow", "Delete", "Home", "End", "PageUp", "PageDown", "Meta"}


def send_inputs(inputs):
    arr = (INPUT * len(inputs))(*inputs)
    user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))


def mouse_move(x: int, y: int, screen_w: int, screen_h: int):
    nx = int(max(0, min(screen_w - 1, x)) * 65535 / max(1, screen_w - 1))
    ny = int(max(0, min(screen_h - 1, y)) * 65535 / max(1, screen_h - 1))
    inp = INPUT(
        type=INPUT_MOUSE,
        union=_INPUT_UNION(
            mi=MOUSEINPUT(dx=nx, dy=ny, mouseData=0, dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, time=0, dwExtraInfo=0)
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
    # Positive deltaY in browser = scroll down -> negative wheel delta in Win32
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


def detect_rustdesk_id() -> str:
    candidates = [
        Path(os.environ.get("APPDATA", "")) / "RustDesk" / "config" / "RustDesk.toml",
        Path("C:/Windows/ServiceProfiles/LocalService/AppData/Roaming/RustDesk/config/RustDesk.toml"),
    ]
    for p in candidates:
        try:
            if p.exists():
                txt = p.read_text(encoding="utf-8", errors="ignore")
                m = re.search(r"id\s*=\s*['\"]?(\d{6,12})['\"]?", txt)
                if m:
                    return m.group(1)
        except Exception:
            pass
    return "".join(str(random.randint(0, 9)) for _ in range(9))


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


class LiveHostBridge:
    def __init__(self, host_id: str, password: str, fps: int = 24):
        self.host_id = host_id
        self.password = password
        self.fps = fps
        self.quality_map = {"high": 78, "balanced": 60, "low": 40, "auto": 60}

        with mss.mss() as sct:
            mon = sct.monitors[1]
            self.screen_w = mon["width"]
            self.screen_h = mon["height"]

    async def handle_client(self, ws):
        peer = ws.remote_address
        print(f"[+] Client connected from {peer}")
        authenticated = False
        jpeg_quality = 62
        stream_task = None

        async def stream_screen():
            interval = 1.0 / self.fps
            with mss.mss() as sct:
                mon = sct.monitors[1]
                while True:
                    t0 = time.perf_counter()
                    raw = sct.grab(mon)
                    img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
                    buf = io.BytesIO()
                    img.save(buf, format="JPEG", quality=jpeg_quality, optimize=False)
                    await ws.send(buf.getvalue())
                    elapsed = time.perf_counter() - t0
                    await asyncio.sleep(max(0.005, interval - elapsed))

        try:
            async for message in ws:
                if not isinstance(message, str):
                    continue
                try:
                    data = json.loads(message)
                except Exception:
                    continue

                mtype = data.get("type")

                if mtype == "ping":
                    await ws.send(json.dumps({"type": "pong", "ts": data.get("ts")}))
                    continue

                if mtype == "rendezvous_connect":
                    continue

                if mtype == "login_request":
                    req_id = re.sub(r"\s+", "", str(data.get("username", "")))
                    req_pw = str(data.get("password", ""))
                    if req_id != self.host_id or (self.password and req_pw != self.password):
                        await ws.send(
                            json.dumps(
                                {
                                    "type": "error",
                                    "message": "Remote ID หรือ Password ไม่ถูกต้อง (ตรวจสอบ ID/Password จากหน้าต่าง Host Bridge)",
                                }
                            )
                        )
                        continue

                    authenticated = True
                    await ws.send(
                        json.dumps(
                            {
                                "type": "login_response",
                                "ok": True,
                                "width": self.screen_w,
                                "height": self.screen_h,
                            }
                        )
                    )
                    if stream_task is None:
                        stream_task = asyncio.create_task(stream_screen())
                    print(f"[✓] Authenticated {peer} -> streaming {self.screen_w}x{self.screen_h} @ {self.fps}fps")
                    continue

                if not authenticated:
                    continue

                if mtype == "set_quality":
                    jpeg_quality = self.quality_map.get(str(data.get("quality", "balanced")), 60)
                elif mtype == "mouse_event":
                    self.handle_mouse(data)
                elif mtype == "key_event":
                    self.handle_key(data)
                elif mtype == "key_combo":
                    self.handle_combo(data)
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            if stream_task:
                stream_task.cancel()
            print(f"[-] Client disconnected: {peer}")

    def handle_mouse(self, data: dict):
        mask = int(data.get("mask", 0))
        m_type = mask & 0b111
        btn_bits = mask >> 3
        x = int(data.get("x", 0))
        y = int(data.get("y", 0))

        btn = "left"
        if btn_bits == 2:
            btn = "right"
        elif btn_bits == 4:
            btn = "middle"

        if m_type == 0:  # move
            mouse_move(x, y, self.screen_w, self.screen_h)
        elif m_type == 1:  # down
            mouse_move(x, y, self.screen_w, self.screen_h)
            mouse_button(btn, True)
        elif m_type == 2:  # up
            mouse_move(x, y, self.screen_w, self.screen_h)
            mouse_button(btn, False)
        elif m_type == 3:  # wheel
            mouse_wheel(int(data.get("delta_y", 0)))

    def handle_key(self, data: dict):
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

    def handle_combo(self, data: dict):
        keys = [str(k.get("key", "")) for k in data.get("keys", []) if isinstance(k, dict)]
        vks = []
        for k in keys:
            vk, ext = resolve_vk(k)
            if vk is not None:
                vks.append((vk, ext))
        for vk, ext in vks:
            key_vk(vk, True, ext)
        for vk, ext in reversed(vks):
            key_vk(vk, False, ext)


async def main():
    parser = argparse.ArgumentParser(description="RustDesk Touch Live Windows Host Bridge")
    parser.add_argument("--port", type=int, default=21118)
    parser.add_argument("--id", dest="host_id", default=detect_rustdesk_id())
    parser.add_argument("--password", default="884210")
    parser.add_argument("--fps", type=int, default=24)
    args = parser.parse_args()

    bridge = LiveHostBridge(args.host_id, args.password, fps=args.fps)
    lan_ip = get_lan_ip()

    print("=" * 60)
    print("  RustDesk Touch — LIVE Windows Host Bridge READY")
    print("=" * 60)
    print(f"  Screen     : {bridge.screen_w}x{bridge.screen_h} @ {args.fps} FPS")
    print(f"  Remote ID  : {args.host_id}")
    print(f"  Password   : {args.password}")
    print(f"  WS Gateway : ws://{lan_ip}:{args.port}/ws/id")
    print("=" * 60, flush=True)

    async with websockets.serve(bridge.handle_client, "0.0.0.0", args.port, max_size=8 * 1024 * 1024):
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
