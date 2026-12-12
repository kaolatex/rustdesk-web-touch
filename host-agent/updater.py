"""
In-App GitHub Releases Auto-Updater for TouchDesk Host Agent v1.2.3.
Checks https://api.github.com/repos/kaolatex/rustdesk-web-touch/releases/latest,
validates download URLs & SHA-256 checksum manifests + PE header,
and performs safe UTF-8 BOM PowerShell self-replacement with automatic .bak rollback.
"""

import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path

from messages import APP_VERSION, MESSAGES

GITHUB_LATEST_RELEASE_API = "https://api.github.com/repos/kaolatex/rustdesk-web-touch/releases/latest"
PROGRAM_DATA_ROOT = Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / "RustDeskWebTouch"
SERVICE_INSTALLED_EXE = PROGRAM_DATA_ROOT / "TouchDesk-Host.exe"
STAGING_DIR = PROGRAM_DATA_ROOT / "staging"
MIN_VALID_BINARY_BYTES = 5_000_000

ALLOWED_DOWNLOAD_HOSTS = (
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
)


def _validate_download_url(url: str) -> bool:
    """Strictly validate that URL uses HTTPS on an official GitHub Releases host."""
    try:
        parsed = urllib.parse.urlparse(str(url or "").strip())
        if parsed.scheme.lower() != "https":
            return False
        host = (parsed.hostname or "").lower()
        return host in ALLOWED_DOWNLOAD_HOSTS
    except Exception:
        return False


def _parse_version(tag: str) -> tuple[int, ...]:
    """Strip leading 'v'/'V' and extract numeric version tuple (e.g. 'v1.2.3' -> (1, 2, 3))."""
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
        if not _validate_download_url(url):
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


def _select_sha256_asset(assets: list) -> str:
    """Locate TouchDesk-Host-SHA256SUMS.txt (case-insensitive) in GitHub Release assets."""
    for asset in assets or []:
        if not isinstance(asset, dict):
            continue
        name = str(asset.get("name") or "").strip()
        url = str(asset.get("browser_download_url") or "").strip()
        if name.lower() == "touchdesk-host-sha256sums.txt" and _validate_download_url(url):
            return url
    return ""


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
        sha256_url = _select_sha256_asset(assets)

        cur_tuple = _parse_version(current_version)
        latest_tuple = _parse_version(clean_latest)
        has_update = bool(download_url and latest_tuple > cur_tuple)

        return {
            "ok": True,
            "has_update": has_update,
            "latest_version": clean_latest or current_version,
            "download_url": download_url,
            "asset_name": asset_name,
            "sha256_url": sha256_url,
        }
    except Exception:
        return {
            "ok": False,
            "error": MESSAGES["errors"]["update_check_failed"],
        }


def _compute_file_sha256(file_path: Path) -> str:
    h = hashlib.sha256()
    with open(file_path, "rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest().lower()


def verify_sha256_manifest(file_path: Path, asset_name: str, sha256_url: str) -> tuple[bool, str]:
    """
    Verify downloaded PE executable integrity:
    1) File size >= MIN_VALID_BINARY_BYTES and PE MZ header present.
    2) Compute SHA-256 of `file_path`.
    3) When `sha256_url` is provided, fetch manifest and match `<hex>  <filename>`.
    """
    try:
        fp = Path(file_path)
        if not fp.is_file():
            return False, "downloaded file not found"
        size = fp.stat().st_size
        if size < MIN_VALID_BINARY_BYTES:
            return False, "binary smaller than minimum threshold"
        with open(fp, "rb") as fh:
            magic = fh.read(2)
        if magic != b"MZ":
            return False, "invalid PE header"

        actual_hex = _compute_file_sha256(fp)
        clean_url = str(sha256_url or "").strip()
        if not clean_url:
            return True, actual_hex

        if not _validate_download_url(clean_url):
            return False, "invalid checksum manifest url"

        req = urllib.request.Request(
            clean_url,
            headers={"User-Agent": f"TouchDesk-Host/{APP_VERSION}"},
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            manifest_text = resp.read().decode("utf-8", errors="replace")

        target_name = Path(str(asset_name or fp.name)).name.lower()
        expected_hex = ""
        for line in manifest_text.splitlines():
            m = re.match(r"^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$", line)
            if not m:
                continue
            digest = m.group(1).lower()
            fname = Path(m.group(2).strip()).name.lower()
            if fname == target_name:
                expected_hex = digest
                break

        if not expected_hex:
            return False, "checksum mismatch"
        if not hmac.compare_digest(actual_hex, expected_hex):
            return False, "checksum mismatch"
        return True, actual_hex
    except Exception:
        return False, "checksum mismatch"


def _ps_quote(val: str) -> str:
    """Safely single-quote a literal string for Windows PowerShell."""
    return "'" + str(val).replace("'", "''") + "'"


def build_self_update_ps1(temp_exe: Path, current_exe: Path, service_exe: Path, parent_pid: int) -> str:
    """
    Generate a clean, UTF-8-safe PowerShell self-updater script that:
    - Clears PyInstaller _PYI_* / _MEIPASS* environment variables
    - Gracefully stops TouchDeskService and waits up to 15s for Status == Stopped
    - Stops parent PID and lingering TouchDesk-Host* processes
    - Creates .bak backups of CurrentExe and ServiceExe before overwriting (10x retry)
    - Validates new binary via `--smoke-test` (`SMOKE_TEST_OK`) and auto-rolls back on failure
    - Restarts TouchDeskService (if installed), launches updated GUI, and cleans up files
    """
    q_temp = _ps_quote(str(temp_exe))
    q_cur = _ps_quote(str(current_exe))
    q_svc = _ps_quote(str(service_exe))
    pid_val = max(0, int(parent_pid))

    lines = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$env:_PYI_PARENT_PROCESS_LEVEL = $null",
        "$env:_PYI_ARCHIVE_FILE = $null",
        "$env:_PYI_APPLICATION_HOME_DIR = $null",
        "$env:_MEIPASS = $null",
        "$env:_MEIPASS2 = $null",
        "",
        f"$TempExe = {q_temp}",
        f"$CurrentExe = {q_cur}",
        f"$ServiceExe = {q_svc}",
        f"$ParentPid = {pid_val}",
        "$CurrentBak = $CurrentExe + '.bak'",
        "$ServiceBak = $ServiceExe + '.bak'",
        "$SameAsService = ($CurrentExe.ToLowerInvariant() -eq $ServiceExe.ToLowerInvariant())",
        "",
        "Start-Sleep -Seconds 1",
        "",
        "$svc = Get-Service -Name 'TouchDeskService' -ErrorAction SilentlyContinue",
        "$svcInstalled = ($null -ne $svc)",
        "if ($svcInstalled) {",
        "    if ($svc.Status -ne 'Stopped') {",
        "        Stop-Service -Name 'TouchDeskService' -Force -ErrorAction SilentlyContinue",
        "        $deadline = (Get-Date).AddSeconds(15)",
        "        while ((Get-Date) -lt $deadline) {",
        "            $svc = Get-Service -Name 'TouchDeskService' -ErrorAction SilentlyContinue",
        "            if ($null -eq $svc -or $svc.Status -eq 'Stopped') { break }",
        "            Start-Sleep -Milliseconds 500",
        "        }",
        "    }",
        "}",
        "",
        "if ($ParentPid -gt 0) {",
        "    Stop-Process -Id $ParentPid -Force -ErrorAction SilentlyContinue",
        "}",
        "Get-Process -Name 'TouchDesk-Host*' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue",
        "Start-Sleep -Seconds 1",
        "",
        "function Copy-WithRetry([string]$Src, [string]$Dst, [int]$Attempts = 10) {",
        "    for ($i = 0; $i -lt $Attempts; $i++) {",
        "        try {",
        "            Copy-Item -LiteralPath $Src -Destination $Dst -Force -ErrorAction Stop",
        "            return $true",
        "        } catch {",
        "            Start-Sleep -Seconds 1",
        "        }",
        "    }",
        "    return $false",
        "}",
        "",
        "$hadCurBak = $false",
        "$hadSvcBak = $false",
        "if (Test-Path -LiteralPath $CurrentExe) {",
        "    $hadCurBak = Copy-WithRetry $CurrentExe $CurrentBak 5",
        "}",
        "$needServiceSync = (-not $SameAsService) -and (Test-Path -LiteralPath $ServiceExe)",
        "if ($needServiceSync) {",
        "    $hadSvcBak = Copy-WithRetry $ServiceExe $ServiceBak 5",
        "}",
        "",
        "$curOk = Copy-WithRetry $TempExe $CurrentExe 10",
        "$svcOk = $true",
        "if ($needServiceSync) {",
        "    $svcOk = Copy-WithRetry $TempExe $ServiceExe 10",
        "}",
        "",
        "$smokeOk = $false",
        "if ($curOk -and $svcOk) {",
        "    try {",
        "        $smokeOut = (& $CurrentExe --smoke-test 2>&1 | Out-String)",
        "        if ($LASTEXITCODE -eq 0 -and $smokeOut -match 'SMOKE_TEST_OK') {",
        "            $smokeOk = $true",
        "        }",
        "    } catch {",
        "        $smokeOk = $false",
        "    }",
        "}",
        "",
        "if (-not $smokeOk) {",
        "    if ($hadCurBak -and (Test-Path -LiteralPath $CurrentBak)) {",
        "        Copy-WithRetry $CurrentBak $CurrentExe 10 | Out-Null",
        "    }",
        "    if ($hadSvcBak -and (Test-Path -LiteralPath $ServiceBak)) {",
        "        Copy-WithRetry $ServiceBak $ServiceExe 10 | Out-Null",
        "    }",
        "}",
        "",
        "if ($svcInstalled) {",
        "    Start-Service -Name 'TouchDeskService' -ErrorAction SilentlyContinue",
        "}",
        "",
        "$env:_PYI_PARENT_PROCESS_LEVEL = $null",
        "$env:_PYI_ARCHIVE_FILE = $null",
        "$env:_PYI_APPLICATION_HOME_DIR = $null",
        "$env:_MEIPASS = $null",
        "$env:_MEIPASS2 = $null",
        "",
        "if (Test-Path -LiteralPath $CurrentExe) {",
        "    Start-Process -FilePath $CurrentExe -ErrorAction SilentlyContinue",
        "}",
        "",
        "Remove-Item -LiteralPath $CurrentBak -Force -ErrorAction SilentlyContinue",
        "Remove-Item -LiteralPath $ServiceBak -Force -ErrorAction SilentlyContinue",
        "Remove-Item -LiteralPath $TempExe -Force -ErrorAction SilentlyContinue",
        "if ($PSCommandPath) {",
        "    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue",
        "}",
    ]
    return "\r\n".join(lines) + "\r\n"


def _resolve_staging_dir() -> Path:
    """Use C:\\ProgramData\\RustDeskWebTouch\\staging when writable; else secure temp dir."""
    try:
        STAGING_DIR.mkdir(parents=True, exist_ok=True)
        probe = STAGING_DIR / f".probe_{os.getpid()}"
        probe.write_bytes(b"ok")
        probe.unlink(missing_ok=True)
        return STAGING_DIR
    except Exception:
        return Path(tempfile.mkdtemp(prefix="td_upd_"))


def download_and_apply_update(
    download_url: str,
    target_version: str,
    asset_name: str = "",
    sha256_url: str = "",
) -> tuple[bool, str]:
    """Download updated executable, verify SHA-256 & PE header, and launch PowerShell self-updater."""
    if not getattr(sys, "frozen", False):
        return False, MESSAGES["errors"]["update_dev_mode"]

    if not _validate_download_url(download_url):
        return False, MESSAGES["errors"]["update_download_failed"]

    safe_ver = re.sub(r"[^0-9A-Za-z._-]", "", str(target_version or "latest")) or "latest"
    stage_dir = _resolve_staging_dir()
    part_exe = stage_dir / f"TouchDesk-Host-Update-{safe_ver}.exe.part"
    temp_exe = stage_dir / f"TouchDesk-Host-Update-{safe_ver}.exe"
    ps1_path = stage_dir / "touchdesk_self_update.ps1"
    current_exe = Path(sys.executable).resolve()

    try:
        req = urllib.request.Request(
            download_url,
            headers={"User-Agent": f"TouchDesk-Host/{APP_VERSION}"},
        )
        total_bytes = 0
        first_two = b""
        with urllib.request.urlopen(req, timeout=30) as resp, open(part_exe, "wb") as out_f:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                if len(first_two) < 2:
                    first_two += chunk[: 2 - len(first_two)]
                out_f.write(chunk)
                total_bytes += len(chunk)

        if total_bytes < MIN_VALID_BINARY_BYTES or first_two != b"MZ":
            raise ValueError("Downloaded binary failed PE/size validation")

        os.replace(str(part_exe), str(temp_exe))

        verify_ok, verify_info = verify_sha256_manifest(
            temp_exe,
            asset_name or Path(urllib.parse.urlparse(download_url).path).name,
            sha256_url,
        )
        if not verify_ok:
            try:
                temp_exe.unlink(missing_ok=True)
            except Exception:
                pass
            return False, MESSAGES["errors"]["update_checksum_failed"]

        ps1_content = build_self_update_ps1(
            temp_exe=temp_exe,
            current_exe=current_exe,
            service_exe=SERVICE_INSTALLED_EXE,
            parent_pid=os.getpid(),
        )
        # Write UTF-8 with BOM so Windows PowerShell 5.1 preserves Unicode/Thai paths
        ps1_path.write_text(ps1_content, encoding="utf-8-sig")

        clean_env = os.environ.copy()
        for pyi_var in (
            "_PYI_PARENT_PROCESS_LEVEL",
            "_PYI_ARCHIVE_FILE",
            "_PYI_APPLICATION_HOME_DIR",
            "_MEIPASS",
            "_MEIPASS2",
        ):
            clean_env.pop(pyi_var, None)

        # Use CREATE_NO_WINDOW ONLY (never combine with DETACHED_PROCESS on Windows)
        subprocess.Popen(
            [
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(ps1_path),
            ],
            env=clean_env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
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
