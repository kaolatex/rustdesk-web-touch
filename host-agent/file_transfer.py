"""
Bidirectional File Transfer Manager over WebRTC 'file' DataChannel for TouchDesk Host v1.2.3.
Supports:
- Strict path-containment sandbox (User Home subdirs + non-OS drives; denies Windows/ProgramData/AppData)
- Chunked binary upload (Client -> Host) with offloaded ordered disk I/O & atomic .tdpart rename
- Flow-controlled chunked binary download (Host -> Client) with offloaded disk reads & SCTP backpressure
- Cancellation and clean resource disposal on peer disconnect
"""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import string
from typing import Any, Dict, Optional

from messages import MESSAGES

MAX_LIST_ENTRIES = 400
DOWNLOAD_CHUNK_BYTES = 32768
SCTP_HIGH_WATER_BYTES = 262144
_FORBIDDEN_WIN_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]+')


def _resolve_user_home() -> Path:
    """Resolve interactive user profile directory even when running under LocalSystem."""
    home = Path.home()
    low = str(home).lower()
    if "systemprofile" in low or "windows\\system32" in low:
        users_dir = Path(os.environ.get("SystemDrive", "C:") + "\\Users")
        if users_dir.is_dir():
            skip = {"public", "default", "default user", "all users", "defaultapppool"}
            candidates = []
            try:
                for entry in users_dir.iterdir():
                    if entry.is_dir() and entry.name.lower() not in skip:
                        if (entry / "Downloads").is_dir() or (entry / "Desktop").is_dir():
                            try:
                                mtime = entry.stat().st_mtime
                            except Exception:
                                mtime = 0.0
                            candidates.append((mtime, entry))
            except Exception:
                pass
            if candidates:
                candidates.sort(key=lambda item: item[0], reverse=True)
                return candidates[0][1]
    return home


def _system_drive_prefix() -> str:
    sd = str(os.environ.get("SystemDrive") or "C:").strip().rstrip("\\/")
    if len(sd) == 1 and sd.isalpha():
        sd = f"{sd}:"
    if not sd:
        sd = "C:"
    return sd.upper()


def _is_same_or_subpath(child_norm: str, root_norm: str) -> bool:
    try:
        return os.path.commonpath([child_norm, root_norm]) == root_norm
    except ValueError:
        return False


def _is_path_allowed(target: Path) -> bool:
    """
    Strict path-containment guard enforced for ALL list/upload/download operations.
    - Resolves symlinks/reparse points and '..' segments before checking.
    - Explicitly denies OS/system/ProgramData/AppData/Recycle/Recovery/Boot paths & UNC paths.
    - Explicitly allows ONLY active user home (excluding AppData) and non-OS local data drives.
    """
    try:
        resolved = Path(target).resolve()
    except Exception:
        return False

    norm = os.path.normcase(os.path.abspath(str(resolved)))
    # Reject UNC / network share paths
    if norm.startswith("\\\\"):
        return False

    # Must be a standard local drive path like C:\...
    drive = os.path.splitdrive(norm)[0].upper()
    if len(drive) != 2 or not drive[0].isalpha() or drive[1] != ":":
        return False

    sys_drive = _system_drive_prefix()
    program_data = os.environ.get("PROGRAMDATA", f"{sys_drive}\\ProgramData")
    denied_roots = [
        f"{sys_drive}\\Windows",
        f"{sys_drive}\\Program Files",
        f"{sys_drive}\\Program Files (x86)",
        program_data,
        f"{program_data}\\RustDeskWebTouch",
        f"{sys_drive}\\ProgramData",
        f"{sys_drive}\\$Recycle.Bin",
        f"{sys_drive}\\System Volume Information",
        f"{sys_drive}\\Recovery",
        f"{sys_drive}\\Boot",
        f"{drive}\\$Recycle.Bin",
        f"{drive}\\System Volume Information",
        "C:\\Windows",
        "C:\\Program Files",
        "C:\\Program Files (x86)",
        "C:\\ProgramData",
        "C:\\ProgramData\\RustDeskWebTouch",
        "C:\\$Recycle.Bin",
        "C:\\System Volume Information",
        "C:\\Recovery",
        "C:\\Boot",
    ]
    for d_root in denied_roots:
        d_norm = os.path.normcase(os.path.abspath(d_root))
        if _is_same_or_subpath(norm, d_norm):
            return False

    home = _resolve_user_home()
    try:
        home_resolved = home.resolve()
    except Exception:
        home_resolved = home
    home_norm = os.path.normcase(os.path.abspath(str(home_resolved)))

    # Deny sensitive AppData subtree inside user profile
    appdata_norm = os.path.normcase(os.path.abspath(str(home_resolved / "AppData")))
    if _is_same_or_subpath(norm, appdata_norm):
        return False

    # Allow active user home & its standard subfolders (Downloads, Desktop, Documents, Pictures, Videos, etc.)
    if _is_same_or_subpath(norm, home_norm):
        return True

    # Allow non-OS local data drives (e.g., D:\, E:\) excluding Recycle/System Volume Info (already denied above)
    if drive != sys_drive:
        return True

    return False


def _build_safe_roots() -> list[dict[str, str]]:
    home = _resolve_user_home()
    roots: list[dict[str, str]] = []
    seen: set[str] = set()

    named_candidates = [
        ("Downloads", home / "Downloads"),
        ("Desktop", home / "Desktop"),
        ("Documents", home / "Documents"),
        ("Pictures", home / "Pictures"),
        ("Videos", home / "Videos"),
        ("User Home", home),
    ]
    for label, p in named_candidates:
        try:
            if p.exists() and p.is_dir() and _is_path_allowed(p):
                norm = str(p.resolve())
                if norm.lower() not in seen:
                    seen.add(norm.lower())
                    roots.append({"label": label, "path": norm})
        except Exception:
            continue

    sys_drive_letter = _system_drive_prefix()[0]
    for letter in string.ascii_uppercase:
        if letter == sys_drive_letter:
            continue
        drive = f"{letter}:\\"
        if os.path.exists(drive) and _is_path_allowed(Path(drive)):
            if drive.lower() not in seen:
                seen.add(drive.lower())
                roots.append({"label": f"{letter}:", "path": drive})

    return roots


def _default_browse_dir() -> Path:
    home = _resolve_user_home()
    downloads = home / "Downloads"
    if downloads.is_dir():
        return downloads
    if home.is_dir():
        return home
    return home


def _default_upload_dir() -> Path:
    home = _resolve_user_home()
    base = home / "Downloads" if (home / "Downloads").is_dir() else home
    target = base / "TouchDesk"
    target.mkdir(parents=True, exist_ok=True)
    return target


def _sanitize_filename(name: str) -> str:
    leaf = Path(str(name or "").replace("\\", "/")).name
    clean = _FORBIDDEN_WIN_CHARS.sub("_", leaf).strip(" .")
    if not clean or clean in (".", ".."):
        return "upload.bin"
    return clean[:180]


def _pick_non_colliding_path(dest_dir: Path, safe_name: str) -> Path:
    candidate = dest_dir / safe_name
    if not candidate.exists():
        return candidate
    stem = candidate.stem
    suffix = candidate.suffix
    for idx in range(1, 1000):
        alt = dest_dir / f"{stem} ({idx}){suffix}"
        if not alt.exists():
            return alt
    return candidate


class FileTransferSession:
    """Manages file browsing, uploads, and downloads over a WebRTC DataChannel."""

    def __init__(self, channel: Any) -> None:
        self.channel = channel
        self._closed = False
        self._uploads: Dict[str, dict[str, Any]] = {}
        self._downloads: Dict[str, asyncio.Task] = {}
        # Single-worker executor preserves strict FIFO write ordering for upload chunks off the event loop
        self._io_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="td_file_io")

        @channel.on("message")
        def _on_message(msg: Any) -> None:
            self.handle_message(msg)

        @channel.on("close")
        def _on_close() -> None:
            self.close()

    def _send_json(self, payload: dict[str, Any]) -> None:
        if self._closed or getattr(self.channel, "readyState", "") != "open":
            return
        try:
            self.channel.send(json.dumps(payload))
        except Exception:
            pass

    def _send_error(self, message: str, transfer_id: Optional[str] = None) -> None:
        payload: dict[str, Any] = {"type": "file_error", "message": message}
        if transfer_id:
            payload["transferId"] = transfer_id
        self._send_json(payload)

    @staticmethod
    def _tid_key(transfer_id: str) -> str:
        return str(transfer_id or "").strip()[:8]

    def handle_message(self, msg: Any) -> None:
        if self._closed:
            return
        if isinstance(msg, (bytes, bytearray, memoryview)):
            raw_bytes = bytes(msg)
            try:
                loop = asyncio.get_running_loop()
                loop.run_in_executor(self._io_executor, self._handle_binary_chunk, raw_bytes)
            except RuntimeError:
                self._handle_binary_chunk(raw_bytes)
            return
        if not isinstance(msg, str):
            return
        try:
            data = json.loads(msg)
        except Exception:
            return
        if not isinstance(data, dict):
            return

        mtype = data.get("type")
        if mtype == "file_list":
            req_path = str(data.get("path") or "")
            try:
                loop = asyncio.get_running_loop()
                loop.create_task(self._handle_list_async(req_path))
            except RuntimeError:
                self._handle_list(req_path)
        elif mtype == "file_upload_start":
            try:
                loop = asyncio.get_running_loop()
                loop.run_in_executor(self._io_executor, self._handle_upload_start, data)
            except RuntimeError:
                self._handle_upload_start(data)
        elif mtype == "file_upload_end":
            try:
                loop = asyncio.get_running_loop()
                loop.run_in_executor(self._io_executor, self._handle_upload_end, data)
            except RuntimeError:
                self._handle_upload_end(data)
        elif mtype == "file_download_request":
            self._handle_download_request(data)
        elif mtype == "file_cancel":
            self._handle_cancel(str(data.get("transferId") or ""))

    async def _handle_list_async(self, req_path: str) -> None:
        await asyncio.to_thread(self._handle_list, req_path)

    def _handle_list(self, req_path: str) -> None:
        roots = _build_safe_roots()
        try:
            target = Path(req_path.strip()) if req_path.strip() else _default_browse_dir()
            if not _is_path_allowed(target):
                self._send_error(MESSAGES["errors"]["file_access_denied"])
                return
            if not target.exists():
                self._send_error(MESSAGES["errors"]["file_not_found"])
                return
            if not target.is_dir():
                target = target.parent
                if not _is_path_allowed(target):
                    self._send_error(MESSAGES["errors"]["file_access_denied"])
                    return
            target = target.resolve()
            if not _is_path_allowed(target):
                self._send_error(MESSAGES["errors"]["file_access_denied"])
                return

            dirs: list[dict[str, Any]] = []
            files: list[dict[str, Any]] = []
            with os.scandir(target) as it:
                for entry in it:
                    try:
                        st = entry.stat(follow_symlinks=False)
                        is_dir = entry.is_dir(follow_symlinks=False)
                        # Hide denied directories (e.g. AppData) inside allowed roots
                        if is_dir and not _is_path_allowed(Path(entry.path)):
                            continue
                        item = {
                            "name": entry.name,
                            "path": entry.path,
                            "isDir": is_dir,
                            "size": 0 if is_dir else int(st.st_size),
                            "mtime": int(st.st_mtime),
                            "modifiedAt": int(st.st_mtime * 1000),
                        }
                        if is_dir:
                            dirs.append(item)
                        else:
                            files.append(item)
                    except OSError:
                        continue

            dirs.sort(key=lambda e: e["name"].lower())
            files.sort(key=lambda e: e["name"].lower())
            entries = (dirs + files)[:MAX_LIST_ENTRIES]

            parent = target.parent
            parent_str = "" if (parent == target or not _is_path_allowed(parent)) else str(parent)

            list_payload = {
                "path": str(target),
                "parentPath": parent_str,
                "roots": roots,
                "entries": entries,
            }
            self._send_json({"type": "file_list", **list_payload})
        except PermissionError:
            self._send_error(MESSAGES["errors"]["file_access_denied"])
        except FileNotFoundError:
            self._send_error(MESSAGES["errors"]["file_not_found"])
        except Exception:
            self._send_error(MESSAGES["errors"]["file_access_denied"])

    def _handle_upload_start(self, data: dict[str, Any]) -> None:
        full_tid = str(data.get("transferId") or "").strip()
        tid_key = self._tid_key(full_tid)
        if not tid_key:
            self._send_error(MESSAGES["errors"]["file_transfer_failed"])
            return

        dir_raw = str(data.get("dirPath") or "").strip()
        safe_name = _sanitize_filename(str(data.get("name") or "upload.bin"))
        expected_size = int(data.get("size") or 0)

        try:
            dest_dir = Path(dir_raw) if dir_raw else _default_upload_dir()
            if not _is_path_allowed(dest_dir) or not _is_path_allowed(dest_dir / safe_name):
                self._send_error(MESSAGES["errors"]["file_access_denied"], full_tid)
                return
            dest_dir.mkdir(parents=True, exist_ok=True)
            dest_dir = dest_dir.resolve()
            if not _is_path_allowed(dest_dir):
                self._send_error(MESSAGES["errors"]["file_access_denied"], full_tid)
                return
            part_path = dest_dir / f"{safe_name}.tdpart"
            if part_path.exists():
                part_path = dest_dir / f"{safe_name}.{tid_key}.tdpart"

            # Close any stale upload with same transferId
            self._abort_upload(tid_key)

            fh = open(part_path, "wb")
            self._uploads[tid_key] = {
                "transferId": full_tid,
                "destDir": dest_dir,
                "safeName": safe_name,
                "partPath": part_path,
                "file": fh,
                "expectedSize": expected_size,
                "written": 0,
            }
        except PermissionError:
            self._send_error(MESSAGES["errors"]["file_access_denied"], full_tid)
        except Exception:
            self._send_error(MESSAGES["errors"]["file_transfer_failed"], full_tid)

    def _handle_binary_chunk(self, raw: bytes) -> None:
        if len(raw) <= 8:
            return
        tid_key = raw[:8].decode("ascii", errors="ignore").strip()
        up = self._uploads.get(tid_key)
        if not up:
            return
        chunk = raw[8:]
        try:
            up["file"].write(chunk)
            up["written"] += len(chunk)
        except Exception:
            full_tid = up.get("transferId", tid_key)
            self._abort_upload(tid_key)
            self._send_error(MESSAGES["errors"]["file_transfer_failed"], full_tid)

    def _handle_upload_end(self, data: dict[str, Any]) -> None:
        full_tid = str(data.get("transferId") or "").strip()
        tid_key = self._tid_key(full_tid)
        up = self._uploads.pop(tid_key, None)
        if not up:
            self._send_error(MESSAGES["errors"]["file_transfer_failed"], full_tid)
            return

        part_path: Path = up["partPath"]
        dest_dir: Path = up["destDir"]
        safe_name: str = up["safeName"]
        try:
            up["file"].flush()
            up["file"].close()
            final_path = _pick_non_colliding_path(dest_dir, safe_name)
            os.replace(str(part_path), str(final_path))
            self._send_json(
                {
                    "type": "file_upload_complete",
                    "transferId": up["transferId"],
                    "savedPath": str(final_path),
                    "ok": True,
                }
            )
        except Exception:
            try:
                if part_path.exists():
                    part_path.unlink()
            except Exception:
                pass
            self._send_error(MESSAGES["errors"]["file_transfer_failed"], up["transferId"])

    def _handle_download_request(self, data: dict[str, Any]) -> None:
        full_tid = str(data.get("transferId") or "").strip()
        tid_key = self._tid_key(full_tid)
        req_path = str(data.get("path") or "").strip()
        if not tid_key or not req_path:
            self._send_error(MESSAGES["errors"]["file_not_found"], full_tid)
            return

        p = Path(req_path)
        if not _is_path_allowed(p):
            self._send_error(MESSAGES["errors"]["file_access_denied"], full_tid)
            return
        if not p.exists():
            self._send_error(MESSAGES["errors"]["file_not_found"], full_tid)
            return
        if not p.is_file():
            self._send_error(MESSAGES["errors"]["file_access_denied"], full_tid)
            return
        p = p.resolve()
        if not _is_path_allowed(p):
            self._send_error(MESSAGES["errors"]["file_access_denied"], full_tid)
            return

        # Cancel any existing download with same id
        old_task = self._downloads.pop(tid_key, None)
        if old_task:
            old_task.cancel()

        task = asyncio.create_task(self._run_download(full_tid, tid_key, p))
        self._downloads[tid_key] = task

    async def _run_download(self, full_tid: str, tid_key: str, path: Path) -> None:
        header_prefix = full_tid.ljust(8)[:8].encode("ascii", errors="replace")
        try:
            size = int((await asyncio.to_thread(path.stat)).st_size)
            self._send_json(
                {
                    "type": "file_download_start",
                    "transferId": full_tid,
                    "name": path.name,
                    "size": size,
                }
            )

            fh = await asyncio.to_thread(open, path, "rb")
            try:
                while not self._closed and getattr(self.channel, "readyState", "") == "open":
                    chunk = await asyncio.to_thread(fh.read, DOWNLOAD_CHUNK_BYTES)
                    if not chunk:
                        break
                    while (
                        not self._closed
                        and getattr(self.channel, "readyState", "") == "open"
                        and getattr(self.channel, "bufferedAmount", 0) > SCTP_HIGH_WATER_BYTES
                    ):
                        await asyncio.sleep(0.008)
                    if self._closed or getattr(self.channel, "readyState", "") != "open":
                        return
                    self.channel.send(header_prefix + chunk)
                    await asyncio.sleep(0)
            finally:
                await asyncio.to_thread(fh.close)

            if not self._closed and getattr(self.channel, "readyState", "") == "open":
                self._send_json({"type": "file_download_end", "transferId": full_tid})
        except asyncio.CancelledError:
            return
        except PermissionError:
            self._send_error(MESSAGES["errors"]["file_access_denied"], full_tid)
        except FileNotFoundError:
            self._send_error(MESSAGES["errors"]["file_not_found"], full_tid)
        except Exception:
            self._send_error(MESSAGES["errors"]["file_transfer_failed"], full_tid)
        finally:
            self._downloads.pop(tid_key, None)

    def _abort_upload(self, tid_key: str) -> None:
        up = self._uploads.pop(tid_key, None)
        if not up:
            return
        try:
            up["file"].close()
        except Exception:
            pass
        try:
            part_path: Path = up["partPath"]
            if part_path.exists():
                part_path.unlink()
        except Exception:
            pass

    def _handle_cancel(self, transfer_id: str) -> None:
        tid_key = self._tid_key(transfer_id)
        if not tid_key:
            return
        task = self._downloads.pop(tid_key, None)
        if task:
            task.cancel()
        self._abort_upload(tid_key)

    def close(self) -> None:
        self._closed = True
        for task in list(self._downloads.values()):
            task.cancel()
        self._downloads.clear()
        for tid_key in list(self._uploads.keys()):
            self._abort_upload(tid_key)
        try:
            self._io_executor.shutdown(wait=False, cancel_futures=True)
        except Exception:
            pass
