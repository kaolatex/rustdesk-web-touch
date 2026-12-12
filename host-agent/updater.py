"""
In-App GitHub Releases Auto-Updater for TouchDesk Host Agent.
Checks https://api.github.com/repos/kaolatex/rustdesk-web-touch/releases/latest,
downloads standalone Win64 binary safely, and performs detached self-replacement.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

from messages import APP_VERSION, MESSAGES

GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/kaolatex/rustdesk-web-touch/releases/latest"
SERVICE_INSTALLED_EXE = Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / "RustDeskWebTouch" / "TouchDesk-Host.exe"
MIN_VALID_BINARY_BYTES = 5_000_000


def _parse_version(tag: str) -> tuple[int, ...]:
    """Strip leading 'v'/'V' and extract numeric version tuple (e.g. 'v1.2.1' -> (1, 2, 1))."""
    clean = str(tag or "").strip()
    if clean.startswith(("v", "V")):
        clean = clean[1:]
    parts = re.findall(r"\d+", clean)
    if not parts:
        return (0,)
    return tuple(int(p) for p in parts[:4])


def _select_exe_asset(assets: list) -> tuple[str, str]:
    """Choose best Windows Host .exe asset from GitHub Release assets list."""
    preferred_versioned = None
    preferred_generic = None
    fallback_exe = None

    for asset in assets or []:
        if not isinstance(asset, dict):
            continue
        name = str(asset.get("name") or "")
        url = str(asset.get("browser_download_url") or "")
        if not name or not url or not name.lower().endswith(".exe"):
            continue
        low = name.lower()
        if re.match(r"^touchdesk-host-v[\d.]+-win64\.exe$", low):
            preferred_versioned = (name, url)
            break
        if low == "touchdesk-host-win64.exe" and preferred_generic is None:
            preferred_generic = (name, url)
        elif fallback_exe is None:
            fallback_exe = (name, url)

    chosen = preferred_versioned or preferred_generic or fallback_exe
    if chosen:
        return chosen
    return "", ""


def check_for_update(current_version: str = APP_VERSION) -> dict:
    """Query GitHub Releases API and compare latest version against current_version."""
    req = urllib.request.Request(
        GITHUB_LATEST_RELEASE_API,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": f"TouchDesk-Host/{APP_VERSION}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
        data = json.loads(raw)
        tag_name = str(data.get("tag_name") or "").strip()
        clean_latest = tag_name.lstrip("vV").strip()
        assets = data.get("assets") or []
        asset_name, download_url = _select_exe_asset(assets)

        cur_tuple = _parse_version(current_version)
        latest_tuple = _parse_version(clean_latest)
        has_update = bool(download_url and latest_tuple > cur_tuple)

        return {
            "ok": True,
            "has_update": has_update,
            "latest_version": clean_latest or current_version,
            "download_url": download_url,
            "asset_name": asset_name,
        }
    except Exception:
        return {
            "ok": False,
            "error": MESSAGES["errors"]["update_check_failed"],
        }


def download_and_apply_update(download_url: str, target_version: str) -> tuple[bool, str]:
    """Download updated executable and launch detached Windows self-replace script."""
    if not getattr(sys, "frozen", False):
        return False, MESSAGES["errors"]["update_dev_mode"]

    safe_ver = re.sub(r"[^0-9A-Za-z._-]", "", str(target_version or "latest")) or "latest"
    temp_dir = Path(tempfile.gettempdir())
    part_exe = temp_dir / f"TouchDesk-Host-Update-{safe_ver}.exe.part"
    temp_exe = temp_dir / f"TouchDesk-Host-Update-{safe_ver}.exe"
    bat_path = temp_dir / "touchdesk_self_update.bat"
    current_exe = Path(sys.executable).resolve()

    try:
        req = urllib.request.Request(
            download_url,
            headers={"User-Agent": f"TouchDesk-Host/{APP_VERSION}"},
        )
        total_bytes = 0
        with urllib.request.urlopen(req, timeout=30) as resp, open(part_exe, "wb") as out_f:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                out_f.write(chunk)
                total_bytes += len(chunk)

        if total_bytes < MIN_VALID_BINARY_BYTES:
            raise ValueError("Downloaded binary is smaller than expected threshold")

        os.replace(str(part_exe), str(temp_exe))

        service_sync_lines: list[str] = []
        try:
            svc_resolved = SERVICE_INSTALLED_EXE.resolve()
        except Exception:
            svc_resolved = SERVICE_INSTALLED_EXE

        if svc_resolved != current_exe:
            service_sync_lines = [
                f'if exist "{SERVICE_INSTALLED_EXE}" (',
                "  set /a svctries=0",
                "  :retry_svc_copy",
                "  set /a svctries+=1",
                f'  copy /Y "{temp_exe}" "{SERVICE_INSTALLED_EXE}" >nul 2>&1',
                "  if errorlevel 1 (",
                "    if %svctries% lss 10 (",
                "      ping 127.0.0.1 -n 2 >nul",
                "      goto retry_svc_copy",
                "    )",
                "  )",
                ")",
            ]

        lines = [
            "@echo off",
            "set _PYI_PARENT_PROCESS_LEVEL=",
            "set _PYI_ARCHIVE_FILE=",
            "set _PYI_APPLICATION_HOME_DIR=",
            "set _MEIPASS=",
            "set _MEIPASS2=",
            "ping 127.0.0.1 -n 3 >nul",
            "sc stop TouchDeskService >nul 2>&1",
            f"taskkill /PID {os.getpid()} /F >nul 2>&1",
            'taskkill /IM "TouchDesk-Host.exe" /F >nul 2>&1',
            f'taskkill /IM "{current_exe.name}" /F >nul 2>&1',
            "ping 127.0.0.1 -n 2 >nul",
            "set /a tries=0",
            ":retry_copy",
            "set /a tries+=1",
            f'copy /Y "{temp_exe}" "{current_exe}" >nul 2>&1',
            "if errorlevel 1 (",
            "  if %tries% lss 10 (",
            "    ping 127.0.0.1 -n 2 >nul",
            "    goto retry_copy",
            "  )",
            ")",
            *service_sync_lines,
            "sc query TouchDeskService >nul 2>&1",
            "if not errorlevel 1 sc start TouchDeskService >nul 2>&1",
            "set _PYI_PARENT_PROCESS_LEVEL=",
            "set _PYI_ARCHIVE_FILE=",
            "set _PYI_APPLICATION_HOME_DIR=",
            "set _MEIPASS=",
            "set _MEIPASS2=",
            f'start "" "{current_exe}"',
            f'del /f /q "{temp_exe}" >nul 2>&1',
            f'del /f /q "{temp_dir}\\TouchDesk-Host-Update-*.exe" >nul 2>&1',
            '(goto) 2>nul & del /f /q "%~f0"',
        ]
        bat_path.write_bytes(("\r\n".join(lines) + "\r\n").encode("mbcs", errors="replace"))

        clean_env = os.environ.copy()
        for pyi_var in (
            "_PYI_PARENT_PROCESS_LEVEL",
            "_PYI_ARCHIVE_FILE",
            "_PYI_APPLICATION_HOME_DIR",
            "_MEIPASS",
            "_MEIPASS2",
        ):
            clean_env.pop(pyi_var, None)

        creation_flags = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0)
            | getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
        )
        subprocess.Popen(
            ["cmd.exe", "/c", str(bat_path)],
            env=clean_env,
            creationflags=creation_flags,
            close_fds=True,
        )
        return True, ""
    except Exception:
        try:
            if part_exe.exists():
                part_exe.unlink()
        except Exception:
            pass
        return False, MESSAGES["errors"]["update_download_failed"]
