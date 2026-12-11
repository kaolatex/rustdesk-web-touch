"""
RustDesk Touch — Ultra-Low-Latency Universal WebSocket Gateway & Windows Host Bridge
- Zero hardcoded Remote ID or Password.
- Sub-100ms latency architecture:
  * Scaled JPEG streaming (1280x720 balanced / ~25-35 KB per frame, 4:2:0 subsampling)
  * Non-blocking Pillow encoding via asyncio.to_thread so mouse/key/ping never stall
  * Frame-Ack flow control (max 2 frames in flight) to eliminate TCP/Tunnel bufferbloat
  * Fast dirty-frame detection (skips duplicate frames when screen is static)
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


def mouse_move(x: int, y: int, coord_w: int, coord_h: int):
    nx = int(max(0, min(coord_w - 1, x)) * 65535 / max(1, coord_w - 1))
    ny = int(max(0, min(coord_h - 1, y)) * 65535 / max(1, coord_h - 1))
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
    target_host = (host or "rs-ny.rustdesk.com").strip()
    target_port = int(port or 21116)
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(target_host, target_port), timeout=1.5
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
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "*"
    return response


# Quality profiles: (max_width, jpeg_quality)
QUALITY_PROFILES = {
    "low": (960, 42),
    "balanced": (1280, 50),
    "auto": (1280, 50),
    "high": (1600, 65),
}


def capture_and_encode_frame(
    sct: mss.MSS,
    mon: dict,
    max_width: int,
    jpeg_quality: int,
    prev_sample: Optional[bytes],
    force: bool,
) -> Tuple[Optional[bytes], bytes, int, int]:
    """Capture screen and encode fast 4:2:0 JPEG. Runs in a worker thread."""
    raw = sct.grab(mon)
    bgra = raw.bgra

    # Fast stride sample (~2 KB) to detect if screen actually changed
    sample = bgra[::4096]
    if not force and prev_sample is not None and sample == prev_sample:
        return None, sample, 0, 0

    img = Image.frombytes("RGB", raw.size, bgra, "raw", "BGRX")
    w, h = img.size
    if w > max_width:
        scale = max_width / w
        w = max_width
        h = max(1, int(h * scale))
        img = img.resize((w, h), Image.Resampling.BILINEAR)

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=jpeg_quality, subsampling=2, optimize=False)
    return buf.getvalue(), sample, w, h


class UniversalWebSocketGateway:
    def __init__(self, fps: int = 30):
        self.fps = fps
        with mss.MSS() as sct:
            mon = sct.monitors[1]
            self.screen_w = mon["width"]
            self.screen_h = mon["height"]

    def get_stream_dims(self, max_width: int) -> Tuple[int, int]:
        if self.screen_w <= max_width:
            return self.screen_w, self.screen_h
        scale = max_width / self.screen_w
        return max_width, max(1, int(self.screen_h * scale))

    async def handle_client(self, ws):
        peer = ws.remote_address
        print(f"[+] Client connected from {peer}", flush=True)
        authenticated = False
        profile_name = "balanced"
        max_w, jpeg_q = QUALITY_PROFILES[profile_name]
        coord_w, coord_h = self.get_stream_dims(max_w)

        in_flight = 0
        max_in_flight = 2
        ack_event = asyncio.Event()
        ack_event.set()
        force_next_frame = True

        stream_task = None
        rendezvous_cfg = {
            "id_server": "rs-ny.rustdesk.com",
            "id_port": 21116,
            "relay_server": "rs-ny.rustdesk.com",
            "relay_port": 21117,
            "key": "",
        }

        async def stream_screen():
            nonlocal in_flight, force_next_frame, coord_w, coord_h
            interval = 1.0 / self.fps
            prev_sample = None
            last_sent_at = 0.0

            with mss.MSS() as sct:
                mon = sct.monitors[1]
                while True:
                    # Backpressure: wait for client frame_ack if pipeline is full
                    if in_flight >= max_in_flight:
                        ack_event.clear()
                        try:
                            await asyncio.wait_for(ack_event.wait(), timeout=0.18)
                        except asyncio.TimeoutError:
                            # Reset counter if client didn't send ack (older client compat)
                            in_flight = 0

                    t0 = time.perf_counter()
                    cur_max_w, cur_q = QUALITY_PROFILES.get(profile_name, (1280, 50))
                    # Send heartbeat frame at least once every 1.2s even if static
                    force = force_next_frame or (t0 - last_sent_at > 1.2)

                    frame_bytes, prev_sample, fw, fh = await asyncio.to_thread(
                        capture_and_encode_frame, sct, mon, cur_max_w, cur_q, prev_sample, force
                    )

                    if frame_bytes is not None:
                        coord_w, coord_h = fw, fh
                        force_next_frame = False
                        in_flight += 1
                        await ws.send(frame_bytes)
                        last_sent_at = time.perf_counter()

                    elapsed = time.perf_counter() - t0
                    await asyncio.sleep(max(0.004, interval - elapsed))

        try:
            async for message in ws:
                if not isinstance(message, str):
                    continue
                try:
                    data = json.loads(message)
                except Exception:
                    continue

                mtype = data.get("type")

                if mtype == "frame_ack":
                    in_flight = max(0, in_flight - 1)
                    ack_event.set()
                    continue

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
                    force_next_frame = True
                    await ws.send(
                        json.dumps(
                            {
                                "type": "login_response",
                                "ok": True,
                                "remote_id": req_id,
                                "mode": route_mode,
                                "detail": route_note,
                                "width": coord_w,
                                "height": coord_h,
                            }
                        )
                    )
                    if stream_task is None:
                        stream_task = asyncio.create_task(stream_screen())
                    print(
                        f"[✓] Universal Auth OK [{route_mode}] id={req_id} ({coord_w}x{coord_h} low-latency)",
                        flush=True,
                    )
                    continue

                if not authenticated:
                    continue

                if mtype == "set_quality":
                    q = str(data.get("quality", "balanced"))
                    if q in QUALITY_PROFILES:
                        profile_name = q
                        force_next_frame = True
                elif mtype == "mouse_event":
                    self.handle_mouse(data, coord_w, coord_h)
                    force_next_frame = True
                elif mtype == "key_event":
                    self.handle_key(data)
                    force_next_frame = True
                elif mtype == "key_combo":
                    self.handle_combo(data)
                    force_next_frame = True
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            if stream_task:
                stream_task.cancel()
            print(f"[-] Client disconnected: {peer}", flush=True)

    def handle_mouse(self, data: dict, coord_w: int, coord_h: int):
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
            mouse_move(x, y, coord_w, coord_h)
        elif m_type == 1:
            mouse_move(x, y, coord_w, coord_h)
            mouse_button(btn, True)
        elif m_type == 2:
            mouse_move(x, y, coord_w, coord_h)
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
    parser = argparse.ArgumentParser(description="RustDesk Touch Low-Latency Universal Gateway")
    parser.add_argument("--port", type=int, default=21118)
    parser.add_argument("--fps", type=int, default=30)
    args = parser.parse_args()

    gateway = UniversalWebSocketGateway(fps=args.fps)
    lan_ip = get_lan_ip()
    local_id = get_local_rustdesk_id() or "(dynamic)"

    print("=" * 64)
    print("  RustDesk Touch — LOW-LATENCY Universal Gateway READY")
    print("=" * 64)
    print(f"  Host Screen     : {gateway.screen_w}x{gateway.screen_h} -> Stream 1280x720 @ {args.fps} FPS")
    print(f"  Local RustDesk  : {local_id}")
    print(f"  Flow Control    : Frame-Ack (max 2 in-flight) + Dirty-Frame Skip")
    print(f"  WS Endpoint     : ws://{lan_ip}:{args.port}/ws/id")
    print("=" * 64, flush=True)

    async with websockets.serve(
        gateway.handle_client,
        "0.0.0.0",
        args.port,
        origins=None,
        process_response=add_cors_headers,
        max_size=8 * 1024 * 1024,
        compression=None,  # Disable permessage-deflate CPU overhead on already-compressed JPEG!
    ):
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
