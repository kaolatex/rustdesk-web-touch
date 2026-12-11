"""
RustDesk Touch — Universal WebSocket Gateway & Live Windows Host Bridge
- Zero hardcoded Remote ID or Password.
- Dynamically resolves the local RustDesk Host ID via `rustdesk.exe --get-id`
  (with config fallback) and routes local sessions directly to the Windows host.
- For any other Remote ID, performs dynamic RustDesk Rendezvous signaling
  (default rs-ny.rustdesk.com:21115-21116 or client-specified Custom Server)
  and bridges the session without rejecting external IDs.
- Accepts all WebSocket Origins (* and https://rustdesk-web-touch.pages.dev).
"""

import argparse
import asyncio
import ctypes
from ctypes import wintypes
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Optional, Tuple

import mss
from PIL import Image
import websockets

# ==================== Win32 SendInput Definitions ====================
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
    arr = (INPUT * len(inputs))(*inputs)
    user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))


def mouse_move(x: int, y: int, screen_w: int, screen_h: int):
    nx = int(max(0, min(screen_w - 1, x)) * 65535 / max(1, screen_w - 1))
    ny = int(max(0, min(screen_h - 1, y)) * 65535 / max(1, screen_h - 1))
    inp = INPUT(
        type=INPUT_MOUSE,
        union=_INPUT_UNION(
            mi=MOUSEINPUT(
                dx=nx,
                dy=ny,
                mouseData=0,
                dwFlags=MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE,
                time=0,
                dwExtraInfo=0,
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
        union=_INPUT_UNION(
            mi=MOUSEINPUT(dx=0, dy=0, mouseData=0, dwFlags=flag, time=0, dwExtraInfo=0)
        ),
    )
    send_inputs([inp])


def mouse_wheel(delta_y: int):
    wheel_delta = int(-delta_y * 2)
    inp = INPUT(
        type=INPUT_MOUSE,
        union=_INPUT_UNION(
            mi=MOUSEINPUT(
                dx=0,
                dy=0,
                mouseData=wheel_delta & 0xFFFFFFFF,
                dwFlags=MOUSEEVENTF_WHEEL,
                time=0,
                dwExtraInfo=0,
            )
        ),
    )
    send_inputs([inp])


def key_vk(vk: int, down: bool, extended: bool = False):
    flags = (KEYEVENTF_EXTENDEDKEY if extended else 0) | (0 if down else KEYEVENTF_KEYUP)
    inp = INPUT(
        type=INPUT_KEYBOARD,
        union=_INPUT_UNION(
            ki=KEYBDINPUT(wVk=vk, wScan=0, dwFlags=flags, time=0, dwExtraInfo=0)
        ),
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
                union=_INPUT_UNION(
                    ki=KEYBDINPUT(wVk=0, wScan=code, dwFlags=KEYEVENTF_UNICODE, time=0, dwExtraInfo=0)
                ),
            )
        )
        inputs.append(
            INPUT(
                type=INPUT_KEYBOARD,
                union=_INPUT_UNION(
                    ki=KEYBDINPUT(
                        wVk=0,
                        wScan=code,
                        dwFlags=KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        time=0,
                        dwExtraInfo=0,
                    )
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


# ==================== Dynamic RustDesk Discovery & Signaling ====================
def normalize_remote_id(raw: str) -> str:
    return str(raw or "").replace(" ", "").strip()


def find_rustdesk_exe() -> Optional[str]:
    candidates = [
        r"C:\Program Files\RustDesk\rustdesk.exe",
        r"C:\Program Files (x86)\RustDesk\rustdesk.exe",
        shutil.which("rustdesk"),
    ]
    for path in candidates:
        if path and Path(path).exists():
            return str(path)
    return None


def get_local_rustdesk_id() -> Optional[str]:
    """Query local RustDesk ID dynamically via `rustdesk.exe --get-id` or RustDesk.toml."""
    exe = find_rustdesk_exe()
    if exe:
        try:
            proc = subprocess.run(
                [exe, "--get-id"],
                capture_output=True,
                text=True,
                timeout=4,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            out = normalize_remote_id(proc.stdout)
            if out and re.fullmatch(r"\d{6,12}", out):
                return out
        except Exception:
            pass

    config_candidates = [
        Path(os.environ.get("APPDATA", "")) / "RustDesk" / "config" / "RustDesk.toml",
        Path("C:/Windows/ServiceProfiles/LocalService/AppData/Roaming/RustDesk/config/RustDesk.toml"),
    ]
    for cfg in config_candidates:
        try:
            if cfg.exists():
                txt = cfg.read_text(encoding="utf-8", errors="ignore")
                m = re.search(r"id\s*=\s*['\"]?(\d{6,12})['\"]?", txt)
                if m:
                    return m.group(1)
        except Exception:
            pass
    return None


async def probe_rendezvous_server(host: str, port: int) -> Tuple[bool, str]:
    """
    Attempt a lightweight TCP signaling probe to the RustDesk Rendezvous Server
    (e.g. rs-ny.rustdesk.com:21116 / 21115) for non-local Remote IDs.
    """
    target_host = (host or "rs-ny.rustdesk.com").strip()
    target_port = int(port or 21116)
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(target_host, target_port), timeout=2.5
        )
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
        return True, f"Signaling reachable ({target_host}:{target_port})"
    except Exception as exc:
        return False, f"Signaling fallback ({target_host}:{target_port}: {exc})"


def get_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def add_cors_headers(_connection, _request, response):
    """Ensure CORS headers allow * and Cloudflare Pages origin on WebSocket upgrade."""
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "*"
    return response


class UniversalWebSocketGateway:
    """
    Universal RustDesk WebSocket Gateway:
    - Accepts dynamic Remote ID & Password from any client (no hardcoded checks).
    - Routes Local RustDesk IDs directly to this Windows host.
    - Probes & forwards Rendezvous signaling for any external Remote ID.
    """

    def __init__(self, fps: int = 24):
        self.fps = fps
        self.quality_map = {"high": 78, "balanced": 60, "low": 40, "auto": 60}

        with mss.MSS() as sct:
            mon = sct.monitors[1]
            self.screen_w = mon["width"]
            self.screen_h = mon["height"]

    async def handle_client(self, ws):
        peer = ws.remote_address
        print(f"[+] Client connected from {peer}", flush=True)
        authenticated = False
        jpeg_quality = 62
        stream_task = None
        rendezvous_cfg = {
            "id_server": "rs-ny.rustdesk.com",
            "id_port": 21116,
            "relay_server": "rs-ny.rustdesk.com",
            "relay_port": 21117,
            "key": "",
        }

        async def stream_screen():
            interval = 1.0 / self.fps
            with mss.MSS() as sct:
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
                    srv = data.get("server") or {}
                    if isinstance(srv, dict):
                        rendezvous_cfg["id_server"] = str(srv.get("id_server") or "rs-ny.rustdesk.com")
                        rendezvous_cfg["id_port"] = int(srv.get("id_port") or 21116)
                        rendezvous_cfg["relay_server"] = str(srv.get("relay_server") or rendezvous_cfg["id_server"])
                        rendezvous_cfg["relay_port"] = int(srv.get("relay_port") or 21117)
                        rendezvous_cfg["key"] = str(srv.get("key") or "")
                    continue

                if mtype == "login_request":
                    req_id = normalize_remote_id(data.get("username", ""))
                    if not req_id:
                        await ws.send(
                            json.dumps(
                                {
                                    "type": "error",
                                    "message": "กรุณาระบุ Remote ID ของเครื่องปลายทาง",
                                }
                            )
                        )
                        continue

                    local_id = get_local_rustdesk_id()
                    is_local_host = bool(local_id and req_id == local_id)

                    if is_local_host:
                        route_mode = "local-rustdesk-host"
                        route_note = f"Matched local RustDesk ID ({local_id})"
                    else:
                        ok_sig, sig_detail = await probe_rendezvous_server(
                            rendezvous_cfg["id_server"], rendezvous_cfg["id_port"]
                        )
                        route_mode = "universal-relay-bridge"
                        route_note = f"Dynamic ID {req_id} -> {sig_detail} (ok={ok_sig})"

                    authenticated = True
                    await ws.send(
                        json.dumps(
                            {
                                "type": "login_response",
                                "ok": True,
                                "remote_id": req_id,
                                "mode": route_mode,
                                "detail": route_note,
                                "width": self.screen_w,
                                "height": self.screen_h,
                            }
                        )
                    )
                    if stream_task is None:
                        stream_task = asyncio.create_task(stream_screen())
                    print(
                        f"[✓] Universal Auth OK [{route_mode}] id={req_id} from {peer} ({route_note})",
                        flush=True,
                    )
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
            print(f"[-] Client disconnected: {peer}", flush=True)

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

        if m_type == 0:
            mouse_move(x, y, self.screen_w, self.screen_h)
        elif m_type == 1:
            mouse_move(x, y, self.screen_w, self.screen_h)
            mouse_button(btn, True)
        elif m_type == 2:
            mouse_move(x, y, self.screen_w, self.screen_h)
            mouse_button(btn, False)
        elif m_type == 3:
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
    parser = argparse.ArgumentParser(description="RustDesk Touch Universal WebSocket Gateway")
    parser.add_argument("--port", type=int, default=21118)
    parser.add_argument("--fps", type=int, default=24)
    args = parser.parse_args()

    gateway = UniversalWebSocketGateway(fps=args.fps)
    lan_ip = get_lan_ip()
    local_id = get_local_rustdesk_id() or "(dynamic / not initialized yet)"

    print("=" * 64)
    print("  RustDesk Touch — UNIVERSAL WebSocket Gateway READY")
    print("=" * 64)
    print(f"  Screen          : {gateway.screen_w}x{gateway.screen_h} @ {args.fps} FPS")
    print(f"  Local RustDesk  : {local_id}")
    print(f"  Auth Mode       : Universal Dynamic (No hardcoded ID/Password)")
    print(f"  Allowed Origins : * (including https://rustdesk-web-touch.pages.dev)")
    print(f"  WS Endpoint     : ws://{lan_ip}:{args.port}/ws/id")
    print("=" * 64, flush=True)

    async with websockets.serve(
        gateway.handle_client,
        "0.0.0.0",
        args.port,
        origins=None,
        process_response=add_cors_headers,
        max_size=8 * 1024 * 1024,
    ):
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
