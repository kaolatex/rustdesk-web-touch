"""
Privacy Curtain (WDA_EXCLUDEFROMCAPTURE), Host Input Lock (BlockInput),
and Remote System Power Actions for TouchDesk Host v1.2.1.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import subprocess
import threading
import tkinter as tk
from typing import Optional

from messages import MESSAGES
from win_service import switch_to_input_desktop

user32 = ctypes.WinDLL("user32", use_last_error=True)

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79

WDA_NONE = 0x00000000
WDA_EXCLUDEFROMCAPTURE = 0x00000011
GA_ROOT = 2

# Explicit Win64-safe API signatures
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int

user32.SetWindowDisplayAffinity.argtypes = [wintypes.HWND, wintypes.DWORD]
user32.SetWindowDisplayAffinity.restype = wintypes.BOOL

user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
user32.GetAncestor.restype = wintypes.HWND

user32.BlockInput.argtypes = [wintypes.BOOL]
user32.BlockInput.restype = wintypes.BOOL

user32.LockWorkStation.argtypes = []
user32.LockWorkStation.restype = wintypes.BOOL


# ==================== Privacy Curtain (WDA_EXCLUDEFROMCAPTURE) ====================
class PrivacyCurtainManager:
    """
    Displays a black borderless topmost fullscreen window across the virtual desktop
    while calling SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) so physical
    monitors go dark while DXGI dxcam / GDI mss still capture the desktop normally.
    Local user can always dismiss instantly with Ctrl+Alt+P.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active = False
        self._thread: Optional[threading.Thread] = None
        self._root: Optional[tk.Tk] = None
        self._ready_evt = threading.Event()
        self._start_ok = False

    @property
    def is_active(self) -> bool:
        with self._lock:
            return self._active

    def set_enabled(self, enabled: bool) -> bool:
        want = bool(enabled)
        if not want:
            self.force_disable()
            return False

        with self._lock:
            if self._active and self._thread and self._thread.is_alive():
                return True
            self._ready_evt.clear()
            self._start_ok = False
            self._thread = threading.Thread(target=self._run_curtain_window, daemon=True)
            self._thread.start()

        self._ready_evt.wait(timeout=3.0)
        with self._lock:
            return self._active

    def force_disable(self) -> None:
        with self._lock:
            root = self._root
            self._active = False
        if root is not None:
            try:
                root.after(0, self._destroy_root_safe, root)
            except Exception:
                pass

    @staticmethod
    def _destroy_root_safe(root: tk.Tk) -> None:
        try:
            root.quit()
        except Exception:
            pass
        try:
            root.destroy()
        except Exception:
            pass

    def _run_curtain_window(self) -> None:
        root: Optional[tk.Tk] = None
        try:
            switch_to_input_desktop()
            vx = int(user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
            vy = int(user32.GetSystemMetrics(SM_YVIRTUALSCREEN))
            vw = max(640, int(user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)))
            vh = max(480, int(user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)))

            root = tk.Tk()
            root.overrideredirect(True)
            root.configure(bg="#000000")
            root.attributes("-topmost", True)
            root.geometry(f"{vw}x{vh}+{vx}+{vy}")

            container = tk.Frame(root, bg="#000000")
            container.place(relx=0.5, rely=0.5, anchor="center")

            tk.Label(
                container,
                text=MESSAGES["privacy"]["curtain_title"],
                bg="#000000",
                fg="#E5E5E5",
                font=("Segoe UI Semibold", 18),
            ).pack(pady=(0, 10))

            tk.Label(
                container,
                text=MESSAGES["privacy"]["curtain_body"],
                bg="#000000",
                fg="#8A8A8A",
                font=("Segoe UI", 11),
            ).pack()

            def _escape(_event=None):
                self.force_disable()

            root.bind_all("<Control-Alt-p>", _escape)
            root.bind_all("<Control-Alt-P>", _escape)
            root.update_idletasks()
            root.update()

            hwnd_raw = int(root.winfo_id())
            hwnd_top = int(user32.GetAncestor(hwnd_raw, GA_ROOT) or hwnd_raw)
            ok = bool(user32.SetWindowDisplayAffinity(hwnd_top, WDA_EXCLUDEFROMCAPTURE))
            if not ok and hwnd_top != hwnd_raw:
                ok = bool(user32.SetWindowDisplayAffinity(hwnd_raw, WDA_EXCLUDEFROMCAPTURE))

            if not ok:
                # Never leave an un-excluded black overlay that blinds remote capture
                self._destroy_root_safe(root)
                with self._lock:
                    self._root = None
                    self._active = False
                    self._start_ok = False
                self._ready_evt.set()
                return

            with self._lock:
                self._root = root
                self._active = True
                self._start_ok = True
            self._ready_evt.set()

            root.mainloop()
        except Exception:
            with self._lock:
                self._active = False
                self._start_ok = False
            self._ready_evt.set()
        finally:
            if root is not None:
                self._destroy_root_safe(root)
            with self._lock:
                if self._root is root:
                    self._root = None
                self._active = False


# ==================== Host Input Lock (BlockInput) ====================
_INPUT_LOCK_MUTEX = threading.Lock()
_HOST_INPUT_LOCKED = False


def set_host_input_lock(locked: bool) -> bool:
    """Block or unblock local keyboard & mouse input on the host machine."""
    global _HOST_INPUT_LOCKED
    want = bool(locked)
    with _INPUT_LOCK_MUTEX:
        try:
            switch_to_input_desktop()
            ok = bool(user32.BlockInput(want))
            if ok:
                _HOST_INPUT_LOCKED = want
            elif not want:
                _HOST_INPUT_LOCKED = False
            return ok
        except Exception:
            if not want:
                _HOST_INPUT_LOCKED = False
            return False


def is_host_input_locked() -> bool:
    with _INPUT_LOCK_MUTEX:
        return _HOST_INPUT_LOCKED


def release_all_locks(curtain: Optional[PrivacyCurtainManager] = None) -> None:
    """Guarantee local host input lock & privacy curtain are always released."""
    global _HOST_INPUT_LOCKED
    if curtain is not None:
        try:
            curtain.force_disable()
        except Exception:
            pass
    with _INPUT_LOCK_MUTEX:
        try:
            user32.BlockInput(False)
        except Exception:
            pass
        _HOST_INPUT_LOCKED = False


# ==================== Remote System Actions ====================
def _send_cad_fallback() -> bool:
    try:
        # Fallback Ctrl+Alt+Delete sequence via keybd_event if SendSAS is unavailable
        VK_CONTROL = 0x11
        VK_MENU = 0x12
        VK_DELETE = 0x2E
        KEYEVENTF_EXTENDEDKEY = 0x0001
        KEYEVENTF_KEYUP = 0x0002
        user32.keybd_event(VK_CONTROL, 0, 0, 0)
        user32.keybd_event(VK_MENU, 0, 0, 0)
        user32.keybd_event(VK_DELETE, 0, KEYEVENTF_EXTENDEDKEY, 0)
        user32.keybd_event(VK_DELETE, 0, KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP, 0)
        user32.keybd_event(VK_MENU, 0, KEYEVENTF_KEYUP, 0)
        user32.keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0)
        return True
    except Exception:
        return False


def execute_remote_action(action: str) -> bool:
    """
    Execute a privileged Windows system action requested by the remote client:
    - 'cad': Ctrl+Alt+Del Secure Attention Sequence (sas.dll!SendSAS(False))
    - 'lock': Lock Windows workstation
    - 'sleep': Suspend system (powrprof.dll!SetSuspendState(0, 0, 0))
    - 'restart': Graceful 5-second Windows reboot
    """
    act = str(action or "").strip().lower()
    if act == "cad":
        try:
            sas = ctypes.WinDLL("sas", use_last_error=True)
            sas.SendSAS.argtypes = [wintypes.BOOL]
            sas.SendSAS.restype = None
            sas.SendSAS(False)
            return True
        except Exception:
            return _send_cad_fallback()

    if act == "lock":
        try:
            return bool(user32.LockWorkStation())
        except Exception:
            return False

    if act == "sleep":
        try:
            powrprof = ctypes.WinDLL("powrprof", use_last_error=True)
            powrprof.SetSuspendState.argtypes = [wintypes.BOOL, wintypes.BOOL, wintypes.BOOL]
            powrprof.SetSuspendState.restype = wintypes.BOOL
            return bool(powrprof.SetSuspendState(False, False, False))
        except Exception:
            return False

    if act == "restart":
        try:
            subprocess.Popen(
                ["shutdown", "/r", "/t", "5", "/c", "TouchDesk Remote Restart"],
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                close_fds=True,
            )
            return True
        except Exception:
            return False

    return False
