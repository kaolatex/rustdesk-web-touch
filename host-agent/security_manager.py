"""
Security, Authentication, Interactive Approval IPC, and Wake-on-LAN Engine
for TouchDesk Host v1.2.3.

Provides:
- Shared One-Time Password (OTP) state synchronized between SYSTEM --worker and Tray GUI
- Host-generated single-use authNonce store (replay-proof SHA-256 challenge-response)
- Hardened dual-layer brute-force rate limiter (per-IP hash + global room + bounded dict size)
- Device ID Whitelist enforcement
- Interactive Click-to-Approve IPC bridge (in-process GUI callback + ProgramData file IPC)
- Physical-NIC MAC address discovery & IEEE 802.3 UDP Wake-on-LAN Magic Packet sender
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
RATE_LIMIT_LOCKOUT_SEC = 60.0

GLOBAL_ROOM_RATE_KEY = "__global_room__"
GLOBAL_RATE_LIMIT_MAX_FAILURES = 12
GLOBAL_RATE_LIMIT_WINDOW_SEC = 60.0
GLOBAL_RATE_LIMIT_LOCKOUT_SEC = 30.0

APPROVAL_RATE_LIMIT_MAX = 3
APPROVAL_RATE_LIMIT_WINDOW_SEC = 60.0

MAX_TRACKED_KEYS = 256
MAX_ACTIVE_NONCES = 64
DEFAULT_NONCE_TTL_SEC = 45.0

_VIRTUAL_ADAPTER_KEYWORDS = (
    "wsl",
    "hyper-v",
    "docker",
    "vethernet",
    "loopback",
    "virtualbox",
    "vmware",
    "bluetooth",
    "teredo",
    "isatap",
    "tap-windows",
    "wintun",
    "wireguard",
    "tailscale",
    "zerotier",
)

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
    for attempt in range(3):
        try:
            if not path.exists():
                return {}
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict):
                return data
            return {}
        except (OSError, json.JSONDecodeError):
            if attempt < 2:
                time.sleep(0.03)
        except Exception:
            break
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
    """Stateful authentication verifier with single-use nonces and dual-layer brute-force rate limiting."""

    def __init__(self) -> None:
        self._failures: Dict[str, list[float]] = {}
        self._lockouts: Dict[str, float] = {}
        self._nonces: Dict[str, tuple[str, float]] = {}
        self._approval_attempts: Dict[str, list[float]] = {}

    @staticmethod
    def _cap_dict(store: Dict[str, Any], limit: int) -> None:
        while len(store) > limit:
            oldest_key = next(iter(store))
            store.pop(oldest_key, None)

    def issue_nonce(self, client_id: str, ttl_sec: float = DEFAULT_NONCE_TTL_SEC) -> str:
        """Issue a fresh 32-hex single-use authNonce bound to `client_id`."""
        now = time.monotonic()
        # Prune expired nonces first
        expired = [cid for cid, (_n, exp) in self._nonces.items() if exp <= now]
        for cid in expired:
            self._nonces.pop(cid, None)

        cid_key = str(client_id or "").strip() or "default"
        nonce = secrets.token_hex(16)
        self._nonces.pop(cid_key, None)
        self._nonces[cid_key] = (nonce, now + max(5.0, float(ttl_sec)))
        self._cap_dict(self._nonces, MAX_ACTIVE_NONCES)
        return nonce

    def consume_nonce(self, client_id: str, provided_nonce: str) -> bool:
        """Verify and immediately delete a single-use nonce (zero replay)."""
        cid_key = str(client_id or "").strip()
        cand = str(provided_nonce or "").strip()
        if not cid_key or not cand:
            return False
        entry = self._nonces.pop(cid_key, None)
        if entry is None:
            return False
        expected, expires_at = entry
        if time.monotonic() > expires_at:
            return False
        return hmac.compare_digest(cand, expected)

    def _is_locked_out(self, rate_key: str, now: float) -> bool:
        for check_key in (rate_key, GLOBAL_ROOM_RATE_KEY):
            until = self._lockouts.get(check_key, 0.0)
            if until > now:
                return True
            if until > 0.0:
                self._lockouts.pop(check_key, None)
        return False

    def _record_failure_for_key(
        self,
        key: str,
        now: float,
        window_sec: float,
        max_failures: int,
        lockout_sec: float,
    ) -> bool:
        recent = [ts for ts in self._failures.get(key, []) if (now - ts) <= window_sec]
        recent.append(now)
        self._failures.pop(key, None)
        self._failures[key] = recent
        self._cap_dict(self._failures, MAX_TRACKED_KEYS)
        if len(recent) >= max_failures:
            self._lockouts.pop(key, None)
            self._lockouts[key] = now + lockout_sec
            self._cap_dict(self._lockouts, MAX_TRACKED_KEYS)
            self._failures[key] = []
            return True
        return False

    def _record_failure(self, rate_key: str, now: float) -> bool:
        ip_locked = self._record_failure_for_key(
            rate_key,
            now,
            RATE_LIMIT_WINDOW_SEC,
            RATE_LIMIT_MAX_FAILURES,
            RATE_LIMIT_LOCKOUT_SEC,
        )
        room_locked = self._record_failure_for_key(
            GLOBAL_ROOM_RATE_KEY,
            now,
            GLOBAL_RATE_LIMIT_WINDOW_SEC,
            GLOBAL_RATE_LIMIT_MAX_FAILURES,
            GLOBAL_RATE_LIMIT_LOCKOUT_SEC,
        )
        return ip_locked or room_locked

    def _clear_failures(self, rate_key: str) -> None:
        self._failures.pop(rate_key, None)
        self._lockouts.pop(rate_key, None)

    def _check_approval_rate_limit(self, rate_key: str, now: float) -> bool:
        recent = [
            ts for ts in self._approval_attempts.get(rate_key, [])
            if (now - ts) <= APPROVAL_RATE_LIMIT_WINDOW_SEC
        ]
        if len(recent) >= APPROVAL_RATE_LIMIT_MAX:
            self._approval_attempts[rate_key] = recent
            return False
        recent.append(now)
        self._approval_attempts.pop(rate_key, None)
        self._approval_attempts[rate_key] = recent
        self._cap_dict(self._approval_attempts, MAX_TRACKED_KEYS)
        return True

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
        nonce_client_id: str = "",
        password_upper_hash: str = "",
    ) -> tuple[str, str, str]:
        """
        Verify incoming client authentication request.
        Returns (decision, mode_or_reason, error_message):
        - ("accepted", "permanent" | "otp", "")
        - ("need_approval", "interactive", "")
        - ("denied", "rate_limited" | "whitelist_blocked" | "auth_nonce_invalid" | "wrong_password", iso_error_msg)
        """
        now = time.monotonic()
        # NEVER key rate limiting on client-supplied client_device_id
        rate_key = str(client_key or "anonymous").strip() or "anonymous"
        nonce_key = str(nonce_client_id or client_key or "").strip()
        clean_dev_id = str(device_id or "").replace(" ", "").strip()
        nonce = str(auth_nonce or "").strip()
        pw_hash = str(password_hash or "").strip().lower()
        pw_upper_hash = str(password_upper_hash or "").strip().lower()
        legacy_pw = str(legacy_password or "")
        client_dev = str(client_device_id or "").replace(" ", "").strip()

        # 1) Dual-layer brute-force rate limiter (per-IP hash + global room)
        if self._is_locked_out(rate_key, now):
            return ("denied", "rate_limited", MESSAGES["errors"]["rate_limited"])

        # 2) Device ID Whitelist
        if bool(cfg.get("whitelist_enabled", False)):
            allowed = parse_whitelist_ids(cfg.get("whitelist_ids", []))
            if not client_dev or client_dev.lower() not in allowed:
                return ("denied", "whitelist_blocked", MESSAGES["errors"]["whitelist_blocked"])

        # 3) Interactive Click-to-Approve when no password/hash was supplied
        if pw_hash == "" and legacy_pw == "" and bool(cfg.get("allow_click_approve", True)):
            if not self._check_approval_rate_limit(rate_key, now):
                return ("denied", "rate_limited", MESSAGES["errors"]["rate_limited"])
            return ("need_approval", "interactive", "")

        # 4) Reject plaintext legacy_password or missing hash outright
        if not pw_hash or not nonce:
            return ("denied", "auth_nonce_invalid", MESSAGES["errors"]["auth_nonce_invalid"])

        # 5) Enforce Host-issued single-use authNonce (zero replay, zero client-chosen nonce)
        if not self.consume_nonce(nonce_key, nonce):
            return ("denied", "auth_nonce_invalid", MESSAGES["errors"]["auth_nonce_invalid"])

        # 6) Match Permanent Password (hashed with single-use Host nonce)
        perm_pw = str(cfg.get("password") or "").strip()
        if perm_pw:
            expected_perm = compute_auth_hash(clean_dev_id, nonce, perm_pw)
            if hmac.compare_digest(pw_hash, expected_perm):
                self._clear_failures(rate_key)
                return ("accepted", "permanent", "")

        # 7) Match One-Time Password (OTP — case-insensitive for uppercase/lowercase/mixed input)
        cur_otp = str(otp or "").strip()
        if cur_otp:
            for candidate_otp in (cur_otp, cur_otp.upper(), cur_otp.lower()):
                expected_otp = compute_auth_hash(clean_dev_id, nonce, candidate_otp)
                if hmac.compare_digest(pw_hash, expected_otp):
                    self._clear_failures(rate_key)
                    return ("accepted", "otp", "")
            if pw_upper_hash:
                expected_otp_upper = compute_auth_hash(clean_dev_id, nonce, cur_otp.upper())
                if hmac.compare_digest(pw_upper_hash, expected_otp_upper):
                    self._clear_failures(rate_key)
                    return ("accepted", "otp", "")

        # 8) Wrong password -> record failure & possibly engage lockout
        just_locked = self._record_failure(rate_key, now)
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
    nonce_client_id: str = "",
    password_upper_hash: str = "",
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
        nonce_client_id=nonce_client_id,
        password_upper_hash=password_upper_hash,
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
    """Persist Tray GUI user decision ('approved', 'rejected', or 'timeout') for SYSTEM worker."""
    if decision not in ("approved", "rejected", "timeout"):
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
            val = decision if decision in ("approved", "rejected", "timeout") else "rejected"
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
            if decision in ("approved", "rejected", "timeout"):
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


def _is_virtual_adapter_name(name: str) -> bool:
    low = str(name or "").lower()
    return any(kw in low for kw in _VIRTUAL_ADAPTER_KEYWORDS)


def _discover_physical_adapters() -> tuple[list[str], str, list[str]]:
    """Parse `ipconfig /all` excluding virtual adapters (WSL/Hyper-V/Docker/vEthernet/Loopback)."""
    macs: list[str] = []
    seen_macs: set[str] = set()
    lan_ips: list[str] = []
    seen_ips: set[str] = set()
    broadcast_ip = "255.255.255.255"

    try:
        res = subprocess.run(
            ["ipconfig", "/all"],
            capture_output=True,
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        out = (res.stdout or b"").decode("mbcs", errors="replace")

        skip_adapter = False
        adapter_disconnected = False
        cur_ip: Optional[str] = None

        for raw_line in out.splitlines():
            # Non-indented line ending with ':' starts a new adapter section
            if raw_line and not raw_line[0].isspace() and raw_line.rstrip().endswith(":"):
                skip_adapter = _is_virtual_adapter_name(raw_line)
                adapter_disconnected = False
                cur_ip = None
                continue

            if skip_adapter:
                continue

            low = raw_line.lower()
            if "description" in low or "คำอธิบาย" in low:
                if _is_virtual_adapter_name(raw_line):
                    skip_adapter = True
                    cur_ip = None
                    continue

            if "media disconnected" in low or "สื่อถูกตัดการเชื่อมต่อ" in low:
                adapter_disconnected = True
                continue

            if adapter_disconnected:
                continue

            if "physical address" in low or "ที่อยู่ทางกายภาพ" in low or ". . . . . . . . . :" in raw_line:
                m = _MAC_RE.search(raw_line)
                if m:
                    norm = _normalize_mac(m.group(1))
                    if norm and norm not in seen_macs:
                        seen_macs.add(norm)
                        macs.append(norm)

            if "ipv4 address" in low or "ip address" in low:
                m_ip = _IPV4_RE.search(raw_line)
                if m_ip and not m_ip.group(1).startswith(("127.", "169.254.")):
                    cur_ip = m_ip.group(1)
            elif "subnet mask" in low and cur_ip:
                m_mask = _IPV4_RE.search(raw_line)
                if m_mask:
                    cur_mask = m_mask.group(1)
                    try:
                        net = ipaddress.IPv4Network(f"{cur_ip}/{cur_mask}", strict=False)
                        if net.is_private:
                            if cur_ip not in seen_ips:
                                seen_ips.add(cur_ip)
                                lan_ips.append(cur_ip)
                            if broadcast_ip == "255.255.255.255":
                                broadcast_ip = str(net.broadcast_address)
                    except Exception:
                        pass
                    cur_ip = None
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

    return macs, broadcast_ip, lan_ips


def discover_local_macs() -> tuple[list[str], str]:
    """Discover non-loopback physical NIC MAC addresses and LAN broadcast IP."""
    macs, broadcast_ip, _ = _discover_physical_adapters()
    return macs, broadcast_ip


def send_wol_magic_packets(mac_addresses: Iterable[str], broadcast_ip: str = "255.255.255.255") -> int:
    """
    Send IEEE 802.3 102-byte UDP Wake-on-LAN Magic Packets to ports 9 and 7
    on both `broadcast_ip` and `255.255.255.255`, binding to discovered physical
    LAN IPv4 interface(s) so packets are not routed into WSL/Hyper-V vSwitches.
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

    _, _, bind_ips = _discover_physical_adapters()
    bind_candidates: list[Optional[str]] = list(bind_ips) if bind_ips else [None]

    sent_mac_indices: set[int] = set()
    for bind_ip in bind_candidates:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            if bind_ip:
                try:
                    sock.bind((bind_ip, 0))
                except Exception:
                    pass
            for idx, mac_bytes in enumerate(valid_macs):
                packet = (b"\xff" * 6) + (mac_bytes * 16)
                for target_ip in targets:
                    for port in (9, 7):
                        try:
                            sock.sendto(packet, (target_ip, port))
                            sent_mac_indices.add(idx)
                        except Exception:
                            continue
        finally:
            try:
                sock.close()
            except Exception:
                pass

    return len(sent_mac_indices)
