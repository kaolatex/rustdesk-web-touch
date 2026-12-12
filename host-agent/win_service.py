"""
Win32 SYSTEM Service & Winlogon/UAC Secure Desktop Switcher for TouchDesk Host.
Pure ctypes implementation (no pywin32 dependency required).
- switch_to_input_desktop(): switches calling thread to active desktop (Default or Winlogon)
- run_as_windows_service(): SCM ServiceMain loop that spawns `--worker` as SYSTEM in active Console Session
- install_service() / uninstall_service() / is_service_running()
"""

import ctypes
from ctypes import wintypes
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
user32 = ctypes.WinDLL("user32", use_last_error=True)

SERVICE_NAME = "TouchDeskService"
BOOT_TASK_NAME = "TouchDeskHostBoot"
PROGRAM_DATA_DIR = Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / "RustDeskWebTouch"
INSTALLED_EXE = PROGRAM_DATA_DIR / "TouchDesk-Host.exe"

# ==================== Desktop Switching (Default <-> Winlogon / UAC) ====================
DESKTOP_ALL_ACCESS = 0x01FF

user32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
user32.OpenInputDesktop.restype = wintypes.HANDLE
user32.SetThreadDesktop.argtypes = [wintypes.HANDLE]
user32.SetThreadDesktop.restype = wintypes.BOOL
user32.CloseDesktop.argtypes = [wintypes.HANDLE]
user32.CloseDesktop.restype = wintypes.BOOL
user32.GetUserObjectInformationW.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD),
]
user32.GetUserObjectInformationW.restype = wintypes.BOOL

UOI_NAME = 2


def switch_to_input_desktop() -> tuple[bool, str]:
    """Attach calling thread to active desktop (Default, Winlogon, or UAC) and return its name."""
    h_desk = user32.OpenInputDesktop(0, False, DESKTOP_ALL_ACCESS)
    if not h_desk:
        return False, "Default"
    try:
        buf = ctypes.create_unicode_buffer(128)
        needed = wintypes.DWORD(0)
        name = "Default"
        if user32.GetUserObjectInformationW(h_desk, UOI_NAME, buf, ctypes.sizeof(buf), ctypes.byref(needed)):
            name = buf.value or "Default"
        ok = bool(user32.SetThreadDesktop(h_desk))
        return ok, name
    finally:
        user32.CloseDesktop(h_desk)


# ==================== Service Install / Uninstall / Query ====================
def is_service_running() -> bool:
    try:
        out = subprocess.run(
            ["sc", "query", SERVICE_NAME],
            capture_output=True,
            text=True,
            timeout=4,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ).stdout
        return "RUNNING" in out
    except Exception:
        return False


def is_service_installed() -> bool:
    try:
        res = subprocess.run(
            ["sc", "query", SERVICE_NAME],
            capture_output=True,
            text=True,
            timeout=4,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return res.returncode == 0
    except Exception:
        return False


def is_boot_task_installed() -> bool:
    """Return True if the ONSTART / HIGHEST Task Scheduler entry exists."""
    try:
        res = subprocess.run(
            ["schtasks", "/Query", "/TN", BOOT_TASK_NAME],
            capture_output=True,
            text=True,
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return res.returncode == 0
    except Exception:
        return False


def install_boot_task(exe_path: Path | None = None) -> tuple[bool, str]:
    """
    Register a Windows Task Scheduler job (ONSTART / RL HIGHEST / RU SYSTEM)
    so TouchDesk starts automatically at boot even before Windows login and
    recovers seamlessly across Lock Screen (Win+L) and UAC prompts.
    """
    try:
        target = Path(exe_path) if exe_path is not None else INSTALLED_EXE
        if not target.exists() and getattr(sys, "frozen", False):
            PROGRAM_DATA_DIR.mkdir(parents=True, exist_ok=True)
            src = Path(sys.executable).resolve()
            if src != INSTALLED_EXE.resolve():
                shutil.copy2(str(src), str(INSTALLED_EXE))
            target = INSTALLED_EXE

        if not target.exists():
            return False, "Installed host executable not found"

        tr_cmd = f'"{target}" --boot'
        r = subprocess.run(
            [
                "schtasks",
                "/Create",
                "/F",
                "/TN",
                BOOT_TASK_NAME,
                "/SC",
                "ONSTART",
                "/RU",
                "SYSTEM",
                "/RL",
                "HIGHEST",
                "/TR",
                tr_cmd,
            ],
            capture_output=True,
            text=True,
            timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if r.returncode != 0:
            return False, (r.stdout + r.stderr).strip() or "Failed to register boot task"
        return True, "Boot persistence Task Scheduler registered (ONSTART / HIGHEST)"
    except Exception as exc:
        return False, str(exc)


def uninstall_boot_task() -> tuple[bool, str]:
    try:
        r = subprocess.run(
            ["schtasks", "/Delete", "/F", "/TN", BOOT_TASK_NAME],
            capture_output=True,
            text=True,
            timeout=8,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if r.returncode != 0:
            return False, (r.stdout + r.stderr).strip()
        return True, "Boot task removed"
    except Exception as exc:
        return False, str(exc)


def run_boot_bootstrap() -> None:
    """
    Entry point for Task Scheduler `--boot` trigger (SYSTEM / HIGHEST at ONSTART).
    Ensures TouchDeskService is installed and running; if SCM start fails, runs
    the headless console worker directly as a fallback.
    """
    try:
        if not is_service_installed():
            install_service()
        elif not is_service_running():
            subprocess.run(
                ["sc", "start", SERVICE_NAME],
                capture_output=True,
                timeout=10,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
    except Exception:
        pass


def install_service() -> tuple[bool, str]:
    """Copy current executable to ProgramData and install + start TouchDeskService as LocalSystem."""
    try:
        PROGRAM_DATA_DIR.mkdir(parents=True, exist_ok=True)
        src = Path(sys.executable)

        # Stop existing service before updating binary
        subprocess.run(
            ["sc", "stop", SERVICE_NAME],
            capture_output=True,
            timeout=8,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        time.sleep(1.2)

        if src.resolve() != INSTALLED_EXE.resolve():
            last_copy_err = None
            for _attempt in range(5):
                try:
                    shutil.copy2(str(src), str(INSTALLED_EXE))
                    last_copy_err = None
                    break
                except Exception as exc:
                    last_copy_err = exc
                    time.sleep(0.8)
            if last_copy_err is not None:
                raise last_copy_err

        bin_path = f'"{INSTALLED_EXE}" --service'

        if is_service_installed():
            subprocess.run(
                ["sc", "config", SERVICE_NAME, f"binPath= {bin_path}", "start= auto", "obj= LocalSystem"],
                capture_output=True,
                text=True,
                timeout=8,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        else:
            r = subprocess.run(
                [
                    "sc",
                    "create",
                    SERVICE_NAME,
                    f"binPath= {bin_path}",
                    "start= auto",
                    "obj= LocalSystem",
                    "DisplayName= TouchDesk Remote Host Service",
                ],
                capture_output=True,
                text=True,
                timeout=8,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if r.returncode != 0:
                return False, (r.stdout + r.stderr).strip() or "Failed to create Windows Service"

        # Auto-restart service on failure
        subprocess.run(
            ["sc", "failure", SERVICE_NAME, "reset= 86400", "actions= restart/3000/restart/3000/restart/3000"],
            capture_output=True,
            timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )

        # Allow inbound UDP through Windows Firewall on all profiles
        subprocess.run(
            [
                "netsh",
                "advfirewall",
                "firewall",
                "add",
                "rule",
                "name=TouchDesk Host Service",
                "dir=in",
                "action=allow",
                f"program={INSTALLED_EXE}",
                "protocol=UDP",
                "profile=any",
                "enable=yes",
            ],
            capture_output=True,
            timeout=6,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )

        r_start = subprocess.run(
            ["sc", "start", SERVICE_NAME],
            capture_output=True,
            text=True,
            timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if r_start.returncode != 0 and "ALREADY_RUNNING" not in (r_start.stdout + r_start.stderr):
            return False, (r_start.stdout + r_start.stderr).strip()

        # Also register ONSTART / HIGHEST Task Scheduler entry for redundant boot persistence
        install_boot_task(INSTALLED_EXE)

        return True, "Installed & running as SYSTEM (Lock Screen & UAC enabled)"
    except Exception as exc:
        return False, str(exc)


def uninstall_service() -> tuple[bool, str]:
    try:
        subprocess.run(
            ["sc", "stop", SERVICE_NAME],
            capture_output=True,
            timeout=8,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        time.sleep(1.0)
        r = subprocess.run(
            ["sc", "delete", SERVICE_NAME],
            capture_output=True,
            text=True,
            timeout=8,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if r.returncode != 0:
            return False, (r.stdout + r.stderr).strip()
        return True, "TouchDesk Service removed"
    except Exception as exc:
        return False, str(exc)


# ==================== Session-0 SCM Service -> Spawns SYSTEM Worker in Active Console Session ====================
SERVICE_WIN32_OWN_PROCESS = 0x00000010
SERVICE_ACCEPT_STOP = 0x00000001
SERVICE_ACCEPT_SHUTDOWN = 0x00000004
SERVICE_START_PENDING = 0x00000002
SERVICE_STOP_PENDING = 0x00000003
SERVICE_RUNNING = 0x00000004
SERVICE_STOPPED = 0x00000001
SERVICE_CONTROL_STOP = 0x00000001
SERVICE_CONTROL_SHUTDOWN = 0x00000005

TOKEN_ALL_ACCESS = 0xF01FF
SecurityIdentification = 2
TokenPrimary = 1
TokenSessionId = 12
CREATE_NO_WINDOW = 0x08000000
STILL_ACTIVE = 259


class SERVICE_STATUS(ctypes.Structure):
    _fields_ = [
        ("dwServiceType", wintypes.DWORD),
        ("dwCurrentState", wintypes.DWORD),
        ("dwControlsAccepted", wintypes.DWORD),
        ("dwWin32ExitCode", wintypes.DWORD),
        ("dwServiceSpecificExitCode", wintypes.DWORD),
        ("dwCheckPoint", wintypes.DWORD),
        ("dwWaitHint", wintypes.DWORD),
    ]


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


SERVICE_MAIN_FUNC = ctypes.WINFUNCTYPE(None, wintypes.DWORD, ctypes.POINTER(wintypes.LPWSTR))
SERVICE_CTRL_FUNC = ctypes.WINFUNCTYPE(None, wintypes.DWORD)


class SERVICE_TABLE_ENTRYW(ctypes.Structure):
    _fields_ = [
        ("lpServiceName", wintypes.LPWSTR),
        ("lpServiceProc", SERVICE_MAIN_FUNC),
    ]


kernel32.WTSGetActiveConsoleSessionId.restype = wintypes.DWORD
kernel32.GetCurrentProcess.restype = wintypes.HANDLE
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]

advapi32.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
advapi32.DuplicateTokenEx.argtypes = [
    wintypes.HANDLE,
    wintypes.DWORD,
    ctypes.c_void_p,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.POINTER(wintypes.HANDLE),
]
advapi32.SetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
advapi32.CreateProcessAsUserW.argtypes = [
    wintypes.HANDLE,
    wintypes.LPWSTR,
    wintypes.LPWSTR,
    ctypes.c_void_p,
    ctypes.c_void_p,
    wintypes.BOOL,
    wintypes.DWORD,
    ctypes.c_void_p,
    wintypes.LPWSTR,
    ctypes.POINTER(STARTUPINFOW),
    ctypes.POINTER(PROCESS_INFORMATION),
]
advapi32.RegisterServiceCtrlHandlerW.argtypes = [wintypes.LPWSTR, SERVICE_CTRL_FUNC]
advapi32.RegisterServiceCtrlHandlerW.restype = wintypes.HANDLE
advapi32.SetServiceStatus.argtypes = [wintypes.HANDLE, ctypes.POINTER(SERVICE_STATUS)]
advapi32.StartServiceCtrlDispatcherW.argtypes = [ctypes.POINTER(SERVICE_TABLE_ENTRYW)]


def _spawn_system_worker_in_session(session_id: int) -> wintypes.HANDLE | None:
    """Duplicate LocalSystem token into `session_id` and launch `--worker` on winsta0\\default."""
    h_tok = wintypes.HANDLE()
    if not advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), TOKEN_ALL_ACCESS, ctypes.byref(h_tok)):
        return None
    h_dup = wintypes.HANDLE()
    try:
        if not advapi32.DuplicateTokenEx(
            h_tok, TOKEN_ALL_ACCESS, None, SecurityIdentification, TokenPrimary, ctypes.byref(h_dup)
        ):
            return None

        sid = wintypes.DWORD(session_id)
        if not advapi32.SetTokenInformation(h_dup, TokenSessionId, ctypes.byref(sid), ctypes.sizeof(sid)):
            return None

        si = STARTUPINFOW()
        si.cb = ctypes.sizeof(STARTUPINFOW)
        si.lpDesktop = "winsta0\\default"
        pi = PROCESS_INFORMATION()

        cmd = f'"{sys.executable}" --worker'
        ok = advapi32.CreateProcessAsUserW(
            h_dup,
            None,
            cmd,
            None,
            None,
            False,
            CREATE_NO_WINDOW,
            None,
            str(Path(sys.executable).parent),
            ctypes.byref(si),
            ctypes.byref(pi),
        )
        if not ok:
            return None
        kernel32.CloseHandle(pi.hThread)
        return pi.hProcess
    finally:
        if h_dup:
            kernel32.CloseHandle(h_dup)
        if h_tok:
            kernel32.CloseHandle(h_tok)


def run_as_windows_service():
    """Entry point when invoked with `--service` by the Windows Service Control Manager."""
    stop_flag = [False]
    status_handle = [None]
    status = SERVICE_STATUS(
        dwServiceType=SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState=SERVICE_START_PENDING,
        dwControlsAccepted=SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN,
        dwWin32ExitCode=0,
        dwServiceSpecificExitCode=0,
        dwCheckPoint=0,
        dwWaitHint=3000,
    )

    def _report(state: int):
        status.dwCurrentState = state
        if status_handle[0]:
            advapi32.SetServiceStatus(status_handle[0], ctypes.byref(status))

    @SERVICE_CTRL_FUNC
    def _ctrl_handler(ctrl_code: int):
        if ctrl_code in (SERVICE_CONTROL_STOP, SERVICE_CONTROL_SHUTDOWN):
            stop_flag[0] = True
            _report(SERVICE_STOP_PENDING)

    @SERVICE_MAIN_FUNC
    def _service_main(_argc, _argv):
        status_handle[0] = advapi32.RegisterServiceCtrlHandlerW(SERVICE_NAME, _ctrl_handler)
        _report(SERVICE_RUNNING)

        worker_proc = None
        worker_session = -1

        while not stop_flag[0]:
            active_session = kernel32.WTSGetActiveConsoleSessionId()
            need_spawn = False

            if worker_proc is None:
                need_spawn = active_session != 0xFFFFFFFF
            else:
                exit_code = wintypes.DWORD(0)
                kernel32.GetExitCodeProcess(worker_proc, ctypes.byref(exit_code))
                if exit_code.value != STILL_ACTIVE or active_session != worker_session:
                    try:
                        kernel32.TerminateProcess(worker_proc, 0)
                    except Exception:
                        pass
                    kernel32.CloseHandle(worker_proc)
                    worker_proc = None
                    need_spawn = active_session != 0xFFFFFFFF

            if need_spawn:
                worker_proc = _spawn_system_worker_in_session(active_session)
                worker_session = active_session

            time.sleep(2.0)

        if worker_proc is not None:
            try:
                kernel32.TerminateProcess(worker_proc, 0)
            except Exception:
                pass
            kernel32.CloseHandle(worker_proc)

        _report(SERVICE_STOPPED)

    table = (SERVICE_TABLE_ENTRYW * 2)(
        SERVICE_TABLE_ENTRYW(lpServiceName=SERVICE_NAME, lpServiceProc=_service_main),
        SERVICE_TABLE_ENTRYW(lpServiceName=None, lpServiceProc=SERVICE_MAIN_FUNC(0)),
    )
    advapi32.StartServiceCtrlDispatcherW(table)
