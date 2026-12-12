"""
Security, Authentication, Interactive Approval IPC, and Wake-on-LAN Engine
for TouchDesk Host v1.2.1.

Provides:
- Shared One-Time Password (OTP) state synchronized between SYSTEM --worker and Tray GUI
- SHA-256 challenge-response verification (permanent password + OTP) with constant-time compare
- Brute-force rate limiter (5 failures in 60s -> 30s lockout)
- Device ID Whitelist enforcement
- Interactive Click-to-Approve IPC bridge (in-process GUI callback + ProgramData file IPC)
- Local MAC address discovery & IEEE 802.3 UDP Wake-on-LAN Magic Packet sender
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import time
from typing import Any, Callable, Dict, Iterable, Optional
import uuid

from messages import MESSAGES
from win_service import PROGRAM_DATA_DIR

OTP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # Excludes 0/O/1/I for visual clarity
RUNTIME_STATE_PATH = PROGRAM_DATA_DIR / "runtime_state.json"
APPROVAL_IPC_PATH = PROGRAM_DATA_DIR / "ipc_approval.json"

RATE_LIMIT_MAX_FAILURES = 5
RATE_LIMIT_WINDOW_SEC = 60.0
RATE_LIMIT_LOCKOUT_SEC = 30.0

_MAC_RE = re.compile(r"\b([0-9A-Fa-f]{2}(?:[-:][0-9A-Fa-f]{2}){5})\b")
_IPV4_RE = re.compile(r"\b(\d{1,3}(?:\.\d{1,3}){3})\b")


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(path))
    except Exception:
        try:
            path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        except Exception:
            pass


def _read_json_safe(path: Path) -> dict[str, Any]:
    try:
        if path.exists():
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


# ==================== One-Time Password (OTP) & Runtime State ====================
def generate_otp(length: int = 6) -> str:
    """Generate an easy-to-read uppercase+digit OTP excluding ambiguous 0/O/1/I."""
    return "".join(secrets.choice(OTP_ALPHABET) for _ in range(max(4, int(length))))


def load_runtime_state() -> dict[str, Any]:
    return _read_json_safe(RUNTIME_STATE_PATH)


def save_runtime_state(state: dict[str, Any]) -> None:
    _atomic_write_json(RUNTIME_STATE_PATH, state)


def get_or_create_otp() -> str:
    state = load_runtime_state()
    otp = str(state.get("otp") or "").strip().upper()
    if len(otp) >= 4:
        return otp
    return rotate_otp()


def rotate_otp() -> str:
    state = load_runtime_state()
    new_otp = generate_otp(6)
    state["otp"] = new_otp
    state["otp_updated_at"] = time.time()
    save_runtime_state(state)
    return new_otp


# ==================== SHA-256 Auth Challenge, Whitelist & Rate Limiter ====================
def compute_auth_hash(device_id: str, nonce: str, secret: str) -> str:
    """Compute SHA-256 hex digest of '{device_id}:{nonce}:{secret}'."""
    clean_id = str(device_id or "").replace(" ", "").strip()
    raw = f"{clean_id}:{nonce}:{secret}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def parse_whitelist_ids(raw_val: Any) -> set[str]:
    if isinstance(raw_val, (list, tuple, set)):
        items = [str(x) for x in raw_val]
    else:
        items = re.split(r"[\s,;]+", str(raw_val or ""))
    out: set[str] = set()
    for item in items:
        clean = item.replace(" ", "").strip()
        if clean:
            out.add(clean.lower())
    return out


class SecurityManager:
    """Stateful authentication verifier with brute-force rate limiting and OTP tracking."""

    def __init__(self) -> None:
        self._failures: Dict[str, list[float]] = {}
        self._lockouts: Dict[str, float] = {}

    def _is_locked_out(self, client_key: str, now: float) -> bool:
        until = self._lockouts.get(client_key, 0.0)
        if until > now:
            return True
        if until > 0.0:
            self._lockouts.pop(client_key, None)
        return False

    def _record_failure(self, client_key: str, now: float) -> bool:
        recent = [ts for ts in self._failures.get(client_key, []) if (now - ts) <= RATE_LIMIT_WINDOW_SEC]
        recent.append(now)
        self._failures[client_key] = recent
        if len(recent) >= RATE_LIMIT_MAX_FAILURES:
            self._lockouts[client_key] = now + RATE_LIMIT_LOCKOUT_SEC
            self._failures[client_key] = []
            return True
        return False

    def _clear_failures(self, client_key: str) -> None:
        self._failures.pop(client_key, None)
        self._lockouts.pop(client_key, None)

    def verify_auth(
        self,
        cfg: dict[str, Any],
        device_id: str,
        otp: str,
        auth_nonce: str,
        password_hash: str,
        legacy_password: str,
        client_device_id: str,
        client_key: str,
    ) -> tuple[str, str, str]:
        """
        Verify incoming client authentication request.
        Returns (decision, mode_or_reason, error_message):
        - ("accepted", "permanent" | "otp", "")
        - ("need_approval", "interactive", "")
        - ("denied", "rate_limited" | "whitelist_blocked" | "wrong_password", iso_error_msg)
        """
        now = time.monotonic()
        key = str(client_key or client_device_id or "anonymous").strip() or "anonymous"
        clean_dev_id = str(device_id or "").replace(" ", "").strip()
        nonce = str(auth_nonce or "").strip()
        pw_hash = str(password_hash or "").strip().lower()
        legacy_pw = str(legacy_password or "")
        client_dev = str(client_device_id or "").replace(" ", "").strip()

        # 1) Brute-force rate limiter
        if self._is_locked_out(key, now):
            return ("denied", "rate_limited", MESSAGES["errors"]["rate_limited"])

        # 2) Device ID Whitelist
        if bool(cfg.get("whitelist_enabled", False)):
            allowed = parse_whitelist_ids(cfg.get("whitelist_ids", []))
            if not client_dev or client_dev.lower() not in allowed:
                return ("denied", "whitelist_blocked", MESSAGES["errors"]["whitelist_blocked"])

        # 3) Match Permanent Password
        perm_pw = str(cfg.get("password") or "")
        if perm_pw:
            if pw_hash and nonce:
                expected_perm = compute_auth_hash(clean_dev_id, nonce, perm_pw)
                if hmac.compare_digest(pw_hash, expected_perm):
                    self._clear_failures(key)
                    return ("accepted", "permanent", "")
            if legacy_pw and hmac.compare_digest(legacy_pw, perm_pw):
                self._clear_failures(key)
                return ("accepted", "permanent", "")

        # 4) Match One-Time Password (OTP)
        cur_otp = str(otp or "").strip()
        if cur_otp:
            if pw_hash and nonce:
                expected_otp = compute_auth_hash(clean_dev_id, nonce, cur_otp)
                if hmac.compare_digest(pw_hash, expected_otp):
                    self._clear_failures(key)
                    return ("accepted", "otp", "")
            if legacy_pw and hmac.compare_digest(legacy_pw.strip().upper(), cur_otp.upper()):
                self._clear_failures(key)
                return ("accepted", "otp", "")

        # 5) Interactive Click-to-Approve when no password was supplied
        if pw_hash == "" and legacy_pw == "" and bool(cfg.get("allow_click_approve", True)):
            return ("need_approval", "interactive", "")

        # 6) Wrong password -> record failure & possibly engage lockout
        just_locked = self._record_failure(key, now)
        if just_locked:
            return ("denied", "rate_limited", MESSAGES["errors"]["rate_limited"])
        return ("denied", "wrong_password", MESSAGES["errors"]["wrong_password"])


_DEFAULT_SECURITY_MANAGER = SecurityManager()


def verify_auth(
    cfg: dict[str, Any],
    device_id: str,
    otp: str,
    auth_nonce: str,
    password_hash: str,
    legacy_password: str,
    client_device_id: str,
    client_key: str,
) -> tuple[str, str, str]:
    """Module-level convenience wrapper delegating to the default SecurityManager."""
    return _DEFAULT_SECURITY_MANAGER.verify_auth(
        cfg=cfg,
        device_id=device_id,
        otp=otp,
        auth_nonce=auth_nonce,
        password_hash=password_hash,
        legacy_password=legacy_password,
        client_device_id=client_device_id,
        client_key=client_key,
    )


# ==================== Interactive Approval IPC Bridge ====================
def read_pending_approval() -> Optional[dict[str, Any]]:
    """Read pending interactive approval request from shared ProgramData IPC file."""
    data = _read_json_safe(APPROVAL_IPC_PATH)
    if not data or data.get("status") != "pending":
        return None
    expires_at = float(data.get("expires_at") or 0.0)
    if expires_at > 0 and time.time() > expires_at:
        return None
    return data


def write_approval_decision(request_id: str, decision: str) -> None:
    """Persist Tray GUI user decision ('approved' or 'rejected') for SYSTEM worker."""
    if decision not in ("approved", "rejected"):
        return
    data = _read_json_safe(APPROVAL_IPC_PATH)
    if data and data.get("request_id") == request_id:
        data["status"] = "resolved"
        data["decision"] = decision
        data["resolved_at"] = time.time()
        _atomic_write_json(APPROVAL_IPC_PATH, data)


def clear_approval_ipc() -> None:
    try:
        if APPROVAL_IPC_PATH.exists():
            APPROVAL_IPC_PATH.unlink()
    except Exception:
        pass


async def request_interactive_approval(
    client_id: str,
    client_name: str,
    timeout_sec: int = 30,
    in_process_callback: Optional[Callable[[str, str, str, int, Callable[[str], None]], None]] = None,
) -> str:
    """
    Request local user click-to-approve confirmation.
    - When `in_process_callback` is provided (GUI process), invokes the Tk modal dialog directly.
    - When headless (TouchDeskService --worker), writes `ipc_approval.json` and polls every 0.25s.
    Returns: "approved" | "rejected" | "timeout".
    """
    req_id = secrets.token_hex(8)
    safe_name = str(client_name or "Web Client").strip()[:64] or "Web Client"
    safe_cid = str(client_id or "unknown").strip()[:32] or "unknown"
    timeout_val = max(5, int(timeout_sec))

    if in_process_callback is not None:
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[str] = loop.create_future()

        def _resolve(decision: str) -> None:
            val = "approved" if decision == "approved" else "rejected"
            if not fut.done():
                loop.call_soon_threadsafe(fut.set_result, val)

        try:
            in_process_callback(req_id, safe_cid, safe_name, timeout_val, _resolve)
            return await asyncio.wait_for(fut, timeout=float(timeout_val))
        except asyncio.TimeoutError:
            return "timeout"
        except Exception:
            return "rejected"

    # Headless SYSTEM worker -> File-based IPC polled by Tray GUI
    now = time.time()
    payload = {
        "request_id": req_id,
        "client_id": safe_cid,
        "client_name": safe_name,
        "timeout_sec": timeout_val,
        "created_at": now,
        "expires_at": now + timeout_val,
        "status": "pending",
        "decision": "",
    }
    _atomic_write_json(APPROVAL_IPC_PATH, payload)

    deadline = time.monotonic() + float(timeout_val)
    try:
        while time.monotonic() < deadline:
            await asyncio.sleep(0.25)
            cur = _read_json_safe(APPROVAL_IPC_PATH)
            if cur.get("request_id") != req_id:
                continue
            decision = str(cur.get("decision") or "")
            if decision in ("approved", "rejected"):
                return decision
        return "timeout"
    finally:
        cur = _read_json_safe(APPROVAL_IPC_PATH)
        if cur.get("request_id") == req_id:
            clear_approval_ipc()


# ==================== Network MAC Discovery & Wake-on-LAN ====================
def _normalize_mac(mac_str: str) -> Optional[str]:
    cleaned = re.sub(r"[^0-9A-Fa-f]", "", str(mac_str or ""))
    if len(cleaned) != 12:
        return None
    if cleaned == "000000000000" or cleaned.lower() == "ffffffffffff":
        return None
    pairs = [cleaned[i : i + 2].upper() for i in range(0, 12, 2)]
    return ":".join(pairs)


def discover_local_macs() -> tuple[list[str], str]:
    """Discover non-loopback physical NIC MAC addresses and LAN broadcast IP."""
    macs: list[str] = []
    seen: set[str] = set()
    broadcast_ip = "255.255.255.255"

    try:
        res = subprocess.run(
            ["ipconfig", "/all"],
            capture_output=True,
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        out = (res.stdout or b"").decode("mbcs", errors="replace")
        cur_ip: Optional[str] = None
        cur_mask: Optional[str] = None
        for line in out.splitlines():
            low = line.lower()
            if "physical address" in low or "ที่อยู่ทางกายภาพ" in low or ". . . . . . . . . :" in line:
                m = _MAC_RE.search(line)
                if m:
                    norm = _normalize_mac(m.group(1))
                    if norm and norm not in seen:
                        seen.add(norm)
                        macs.append(norm)
            if "ipv4 address" in low or "ip address" in low:
                m_ip = _IPV4_RE.search(line)
                if m_ip and not m_ip.group(1).startswith("127."):
                    cur_ip = m_ip.group(1)
            elif "subnet mask" in low and cur_ip:
                m_mask = _IPV4_RE.search(line)
                if m_mask:
                    cur_mask = m_mask.group(1)
                    try:
                        net = ipaddress.IPv4Network(f"{cur_ip}/{cur_mask}", strict=False)
                        if net.is_private and broadcast_ip == "255.255.255.255":
                            broadcast_ip = str(net.broadcast_address)
                    except Exception:
                        pass
                    cur_ip = None
                    cur_mask = None
    except Exception:
        pass

    if not macs:
        try:
            node = uuid.getnode()
            hex_str = f"{node:012X}"
            norm = _normalize_mac(hex_str)
            if norm:
                macs.append(norm)
        except Exception:
            pass

    return macs, broadcast_ip


def send_wol_magic_packets(mac_addresses: Iterable[str], broadcast_ip: str = "255.255.255.255") -> int:
    """
    Send IEEE 802.3 102-byte UDP Wake-on-LAN Magic Packets to ports 9 and 7
    on both `broadcast_ip` and `255.255.255.255`.
    Returns the number of valid MAC addresses transmitted.
    """
    valid_macs: list[bytes] = []
    seen: set[str] = set()
    for raw_mac in mac_addresses or []:
        norm = _normalize_mac(raw_mac)
        if norm and norm not in seen:
            seen.add(norm)
            valid_macs.append(bytes.fromhex(norm.replace(":", "")))

    if not valid_macs:
        return 0

    targets = ["255.255.255.255"]
    if broadcast_ip and broadcast_ip.strip() and broadcast_ip.strip() != "255.255.255.255":
        targets.insert(0, broadcast_ip.strip())

    sent_count = 0
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for mac_bytes in valid_macs:
            packet = (b"\xff" * 6) + (mac_bytes * 16)
            sent_any = False
            for target_ip in targets:
                for port in (9, 7):
                    try:
                        sock.sendto(packet, (target_ip, port))
                        sent_any = True
                    except Exception:
                        continue
            if sent_any:
                sent_count += 1
    finally:
        try:
            sock.close()
        except Exception:
            pass

    return sent_count
