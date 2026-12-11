"""
RustDesk Touch — Lightweight WebRTC P2P Windows Host Agent
- Connects outbound to Cloudflare Workers Signaling Relay (zero Tunnel required!)
- Streams 60 FPS desktop video over WebRTC P2P UDP (STUN NAT traversal)
- Receives Mouse, Scroll, Unicode Thai/EN Keyboard & Shortcuts over WebRTC DataChannel (~1-15ms)
- Persists 9-digit Device ID & Permanent Password in host-bridge/config.json
"""

import argparse
import asyncio
import ctypes
from ctypes import wintypes
import fractions
import json
import random
import sys
import time
from pathlib import Path
from typing import Dict

import av
import mss
import numpy as np
from PIL import Image
import websockets
from aiortc import (
    RTCConfiguration,
    RTCIceCandidate,
    RTCIceServer,
    RTCPeerConnection,
    RTCSessionDescription,
    VideoStreamTrack,
)
from aiortc.sdp import candidate_from_sdp

CONFIG_PATH = Path(__file__).parent / "config.json"
DEFAULT_SIGNAL_URL = "wss://rustdesk-touch-signal.kaov8v5.workers.dev"

# ==================== Win32 SendInput (Zero-Latency Native Input) ====================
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
    arr = (INPUT * len(inputs))(*inputs)
    user32.SendInput(len(inputs), arr, ctypes.sizeof(INPUT))


def mouse_move(x: int, y: int, coord_w: int, coord_h: int):
    nx = int(max(0, min(coord_w - 1, x)) * 65535 / max(1, coord_w - 1))
    ny = int(max(0, min(coord_h - 1, y)) * 65535 / max(1, coord_h - 1))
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


def handle_input_payload(data: dict, coord_w: int, coord_h: int):
    mtype = data.get("type")
    if mtype == "mouse_event":
        mask = int(data.get("mask", 0))
        m_code = mask & 0b111
        btn_bits = mask >> 3
        x = int(data.get("x", 0))
        y = int(data.get("y", 0))
        btn = "right" if btn_bits == 2 else "middle" if btn_bits == 4 else "left"
        if m_code == 0:
            mouse_move(x, y, coord_w, coord_h)
        elif m_code == 1:
            mouse_move(x, y, coord_w, coord_h)
            mouse_button(btn, True)
        elif m_code == 2:
            mouse_move(x, y, coord_w, coord_h)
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


# ==================== 60 FPS WebRTC Desktop Video Track ====================
class DesktopVideoTrack(VideoStreamTrack):
    kind = "video"

    def __init__(self, fps: int = 60, max_width: int = 1280):
        super().__init__()
        self.fps = max(15, min(60, fps))
        self.max_width = max_width
        self.sct = mss.MSS()
        self.mon = self.sct.monitors[1]
        self.src_w = self.mon["width"]
        self.src_h = self.mon["height"]
        if self.src_w > self.max_width:
            scale = self.max_width / self.src_w
            self.out_w = (self.max_width // 2) * 2
            self.out_h = (max(2, int(self.src_h * scale)) // 2) * 2
        else:
            self.out_w = (self.src_w // 2) * 2
            self.out_h = (self.src_h // 2) * 2

        self._start = time.perf_counter()
        self._frame_idx = 0

    def _grab_frame(self) -> av.VideoFrame:
        raw = self.sct.grab(self.mon)
        if self.out_w != self.src_w or self.out_h != self.src_h:
            img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
            img = img.resize((self.out_w, self.out_h), Image.Resampling.BILINEAR)
            frame = av.VideoFrame.from_image(img)
        else:
            arr = np.frombuffer(raw.bgra, dtype=np.uint8).reshape((self.src_h, self.src_w, 4))
            frame = av.VideoFrame.from_ndarray(arr, format="bgra")
        return frame

    async def recv(self) -> av.VideoFrame:
        target_time = self._start + (self._frame_idx / self.fps)
        wait = target_time - time.perf_counter()
        if wait > 0:
            await asyncio.sleep(wait)

        frame = await asyncio.to_thread(self._grab_frame)
        frame.pts = self._frame_idx
        frame.time_base = fractions.Fraction(1, self.fps)
        self._frame_idx += 1
        return frame

    def stop(self):
        super().stop()
        try:
            self.sct.close()
        except Exception:
            pass


# ==================== Config & Signaling Loop ====================
def load_config() -> dict:
    if CONFIG_PATH.exists():
        try:
            return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    cfg = {
        "device_id": "".join(str(random.randint(0, 9)) for _ in range(9)),
        "password": f"Rust{random.randint(1000,9999)}",
        "signal_url": DEFAULT_SIGNAL_URL,
        "fps": 60,
        "max_width": 1280,
    }
    save_config(cfg)
    return cfg


def save_config(cfg: dict):
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")


class WebRTCHostAgent:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.device_id = str(cfg["device_id"]).replace(" ", "").strip()
        self.password = str(cfg["password"])
        self.signal_url = str(cfg.get("signal_url") or DEFAULT_SIGNAL_URL).rstrip("/")
        self.fps = int(cfg.get("fps") or 60)
        self.max_width = int(cfg.get("max_width") or 1280)
        self.peers: Dict[str, RTCPeerConnection] = {}

    async def close_peer(self, client_id: str):
        pc = self.peers.pop(client_id, None)
        if pc:
            try:
                await pc.close()
            except Exception:
                pass

    async def run_forever(self):
        ws_url = f"{self.signal_url}/ws/room/{self.device_id}?role=host"
        print("=" * 64)
        print("  RustDesk Touch — WebRTC P2P Host Agent READY")
        print("=" * 64)
        print(f"  Device ID   : {self.device_id}")
        print(f"  Password    : {self.password}")
        print(f"  Signaling   : {self.signal_url}")
        print(f"  Video Mode  : WebRTC P2P UDP ({self.max_width}p @ {self.fps} FPS)")
        print("=" * 64, flush=True)

        while True:
            try:
                async with websockets.connect(ws_url, ping_interval=25, ping_timeout=15) as ws:
                    print(f"[✓] Online & waiting for connections on ID {self.device_id}", flush=True)
                    async for raw in ws:
                        if not isinstance(raw, str):
                            continue
                        try:
                            msg = json.loads(raw)
                        except Exception:
                            continue
                        await self.handle_signal(ws, msg)
            except Exception as exc:
                print(f"[!] Signaling disconnected ({exc}), reconnecting in 3s...", flush=True)
                await asyncio.sleep(3)

    async def handle_signal(self, ws, msg: dict):
        mtype = msg.get("type")
        client_id = str(msg.get("fromClientId") or "default")

        if mtype == "client_left":
            # Keep active WebRTC P2P session alive after signaling socket closes;
            # pc.on("connectionstatechange") handles actual P2P disconnects.
            return

        if mtype == "auth_offer":
            req_pw = str(msg.get("password") or "")
            if self.password and req_pw != self.password:
                await ws.send(
                    json.dumps(
                        {
                            "type": "error",
                            "targetClientId": client_id,
                            "message": "รหัสผ่านไม่ถูกต้อง กรุณาตรวจสอบ Password ของเครื่องปลายทาง",
                        }
                    )
                )
                print(f"[x] Rejected wrong password from client {client_id}", flush=True)
                return

            await self.close_peer(client_id)

            rtc_config = RTCConfiguration(
                iceServers=[
                    RTCIceServer(urls=["stun:stun.l.google.com:19302"]),
                    RTCIceServer(urls=["stun:stun.cloudflare.com:3478"]),
                ]
            )
            pc = RTCPeerConnection(configuration=rtc_config)
            self.peers[client_id] = pc

            video_track = DesktopVideoTrack(fps=self.fps, max_width=self.max_width)
            coord_w, coord_h = video_track.out_w, video_track.out_h
            pc.addTrack(video_track)

            @pc.on("datachannel")
            def on_datachannel(channel):
                print(f"[✓] P2P DataChannel '{channel.label}' open for {client_id}", flush=True)

                @channel.on("message")
                def on_dc_message(dc_msg):
                    if not isinstance(dc_msg, str):
                        return
                    try:
                        payload = json.loads(dc_msg)
                    except Exception:
                        return
                    if payload.get("type") == "ping":
                        channel.send(json.dumps({"type": "pong", "ts": payload.get("ts")}))
                        return
                    handle_input_payload(payload, coord_w, coord_h)

            @pc.on("connectionstatechange")
            async def on_state_change():
                print(f"[*] P2P state ({client_id}): {pc.connectionState}", flush=True)
                if pc.connectionState in ("failed", "closed", "disconnected"):
                    video_track.stop()
                    await self.close_peer(client_id)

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
                        "width": coord_w,
                        "height": coord_h,
                    }
                )
            )
            print(f"[✓] Sent WebRTC P2P Answer to {client_id} ({coord_w}x{coord_h} @ {self.fps}fps)", flush=True)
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


def main():
    parser = argparse.ArgumentParser(description="RustDesk Touch WebRTC P2P Host Agent")
    parser.add_argument("--show", action="store_true", help="Show current Device ID and Password")
    parser.add_argument("--set-id", help="Set permanent 9-digit Device ID")
    parser.add_argument("--set-password", help="Set permanent Password")
    parser.add_argument("--signal-url", help="Override Signaling Worker WSS URL")
    parser.add_argument("--fps", type=int, help="Target FPS (default 60)")
    args = parser.parse_args()

    cfg = load_config()
    changed = False
    if args.set_id:
        cfg["device_id"] = args.set_id.replace(" ", "").strip()
        changed = True
    if args.set_password is not None:
        cfg["password"] = args.set_password
        changed = True
    if args.signal_url:
        cfg["signal_url"] = args.signal_url.rstrip("/")
        changed = True
    if args.fps:
        cfg["fps"] = args.fps
        changed = True
    if changed:
        save_config(cfg)

    if args.show:
        print(json.dumps(cfg, indent=2))
        return

    agent = WebRTCHostAgent(cfg)
    try:
        asyncio.run(agent.run_forever())
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
