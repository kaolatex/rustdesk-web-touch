"""
Privacy Curtain (Pure Win32 CreateWindowExW + WDA_EXCLUDEFROMCAPTURE + Global Hotkey),
Host Input Lock (BlockInput), and Remote System Power Actions for TouchDesk Host v1.2.3.
Zero Tkinter usage — safe to invoke from both GUI and SYSTEM worker processes.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import subprocess
import threading
from typing import Optional

from messages import MESSAGES
from win_service import switch_to_input_desktop

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79

WDA_NONE = 0x00000000
WDA_EXCLUDEFROMCAPTURE = 0x00000011

WS_POPUP = 0x80000000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080

SW_SHOW = 5
BLACK_BRUSH = 4
TRANSPARENT = 1

WM_DESTROY = 0x0002
WM_PAINT = 0x000F
WM_CLOSE = 0x0010
WM_HOTKEY = 0x0312

MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
HOTKEY_ID_EXIT = 1

DT_CENTER = 0x00000001
DT_VCENTER = 0x00000004
DT_WORDBREAK = 0x00000010

ERROR_CLASS_ALREADY_EXISTS = 1410
CURTAIN_CLASS_NAME = "TouchDeskPrivacyCurtainClass"

LRESULT = ctypes.c_ssize_t
WPARAM = ctypes.c_size_t
LPARAM = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, WPARAM, LPARAM)


class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", wintypes.UINT),
        ("style", wintypes.UINT),
        ("lpfnWndProc", WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wintypes.HINSTANCE),
        ("hIcon", wintypes.HANDLE),
        ("hCursor", wintypes.HANDLE),
        ("hbrBackground", wintypes.HBRUSH),
        ("lpszMenuName", wintypes.LPCWSTR),
        ("lpszClassName", wintypes.LPCWSTR),
        ("hIconSm", wintypes.HANDLE),
    ]


class PAINTSTRUCT(ctypes.Structure):
    _fields_ = [
        ("hdc", wintypes.HDC),
        ("fErase", wintypes.BOOL),
        ("rcPaint", wintypes.RECT),
        ("fRestore", wintypes.BOOL),
        ("fIncUpdate", wintypes.BOOL),
        ("rgbReserved", wintypes.BYTE * 32),
    ]


# Explicit Win64-safe API signatures
kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
kernel32.GetModuleHandleW.restype = wintypes.HMODULE

gdi32.GetStockObject.argtypes = [ctypes.c_int]
gdi32.GetStockObject.restype = wintypes.HGDIOBJ
gdi32.SetBkMode.argtypes = [wintypes.HDC, ctypes.c_int]
gdi32.SetBkMode.restype = ctypes.c_int
gdi32.SetTextColor.argtypes = [wintypes.HDC, wintypes.COLORREF]
gdi32.SetTextColor.restype = wintypes.COLORREF

user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int

user32.SetWindowDisplayAffinity.argtypes = [wintypes.HWND, wintypes.DWORD]
user32.SetWindowDisplayAffinity.restype = wintypes.BOOL

user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
user32.RegisterClassExW.restype = wintypes.ATOM

user32.CreateWindowExW.argtypes = [
    wintypes.DWORD,
    wintypes.LPCWSTR,
    wintypes.LPCWSTR,
    wintypes.DWORD,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.HWND,
    wintypes.HMENU,
    wintypes.HINSTANCE,
    ctypes.c_void_p,
]
user32.CreateWindowExW.restype = wintypes.HWND

user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user32.ShowWindow.restype = wintypes.BOOL

user32.UpdateWindow.argtypes = [wintypes.HWND]
user32.UpdateWindow.restype = wintypes.BOOL

user32.DestroyWindow.argtypes = [wintypes.HWND]
user32.DestroyWindow.restype = wintypes.BOOL

user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM, LPARAM]
user32.PostMessageW.restype = wintypes.BOOL

user32.PostQuitMessage.argtypes = [ctypes.c_int]
user32.PostQuitMessage.restype = None

user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM, LPARAM]
user32.DefWindowProcW.restype = LRESULT

user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
user32.GetMessageW.restype = wintypes.BOOL

user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
user32.TranslateMessage.restype = wintypes.BOOL

user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
user32.DispatchMessageW.restype = LRESULT

user32.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT]
user32.RegisterHotKey.restype = wintypes.BOOL

user32.UnregisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int]
user32.UnregisterHotKey.restype = wintypes.BOOL

user32.BeginPaint.argtypes = [wintypes.HWND, ctypes.POINTER(PAINTSTRUCT)]
user32.BeginPaint.restype = wintypes.HDC

user32.EndPaint.argtypes = [wintypes.HWND, ctypes.POINTER(PAINTSTRUCT)]
user32.EndPaint.restype = wintypes.BOOL

user32.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user32.GetClientRect.restype = wintypes.BOOL

user32.DrawTextW.argtypes = [wintypes.HDC, wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(wintypes.RECT), wintypes.UINT]
user32.DrawTextW.restype = ctypes.c_int

user32.BlockInput.argtypes = [wintypes.BOOL]
user32.BlockInput.restype = wintypes.BOOL

user32.LockWorkStation.argtypes = []
user32.LockWorkStation.restype = wintypes.BOOL


def _curtain_wndproc(hwnd, msg, wparam, lparam):
    if msg == WM_HOTKEY:
        if wparam == HOTKEY_ID_EXIT:
            user32.UnregisterHotKey(hwnd, HOTKEY_ID_EXIT)
            user32.DestroyWindow(hwnd)
            return 0
    elif msg == WM_CLOSE:
        user32.UnregisterHotKey(hwnd, HOTKEY_ID_EXIT)
        user32.DestroyWindow(hwnd)
        return 0
    elif msg == WM_DESTROY:
        user32.UnregisterHotKey(hwnd, HOTKEY_ID_EXIT)
        user32.PostQuitMessage(0)
        return 0
    elif msg == WM_PAINT:
        ps = PAINTSTRUCT()
        hdc = user32.BeginPaint(hwnd, ctypes.byref(ps))
        if hdc:
            try:
                rect = wintypes.RECT()
                user32.GetClientRect(hwnd, ctypes.byref(rect))
                gdi32.SetBkMode(hdc, TRANSPARENT)
                gdi32.SetTextColor(hdc, 0x00E5E5E5)
                notice = f"{MESSAGES['privacy']['curtain_title']}\n\n{MESSAGES['privacy']['curtain_body']}"
                mid_y = max(0, (rect.bottom - rect.top) // 2 - 40)
                text_rect = wintypes.RECT(rect.left + 40, mid_y, max(rect.left + 80, rect.right - 40), rect.bottom)
                user32.DrawTextW(hdc, notice, -1, ctypes.byref(text_rect), DT_CENTER | DT_WORDBREAK)
            finally:
                user32.EndPaint(hwnd, ctypes.byref(ps))
            return 0
    return user32.DefWindowProcW(hwnd, msg, wparam, lparam)


# Keep module-level reference so GC never frees the Win32 WNDPROC thunk
_CURTAIN_WNDPROC_CB = WNDPROC(_curtain_wndproc)


# ==================== Privacy Curtain (Pure Win32 + WDA_EXCLUDEFROMCAPTURE) ====================
class PrivacyCurtainManager:
    """
    Displays a pure Win32 borderless topmost black window across the virtual desktop,
    calls SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) BEFORE ShowWindow so
    physical monitors go dark while DXGI/GDI still capture normally, and registers a
    system-wide Ctrl+Alt+P emergency hotkey via RegisterHotKey.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active = False
        self._thread: Optional[threading.Thread] = None
        self._hwnd: Optional[int] = None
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
            self._thread = threading.Thread(
                target=self._run_curtain_window,
                name="td_privacy_curtain",
                daemon=True,
            )
            self._thread.start()

        self._ready_evt.wait(timeout=3.0)
        with self._lock:
            return self._active

    def force_disable(self) -> None:
        with self._lock:
            hwnd = self._hwnd
            self._active = False
        if hwnd:
            try:
                user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
            except Exception:
                pass

    def _run_curtain_window(self) -> None:
        hwnd = None
        try:
            switch_to_input_desktop()
            vx = int(user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
            vy = int(user32.GetSystemMetrics(SM_YVIRTUALSCREEN))
            vw = max(640, int(user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)))
            vh = max(480, int(user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)))

            hinstance = kernel32.GetModuleHandleW(None)
            black_brush = gdi32.GetStockObject(BLACK_BRUSH)

            wc = WNDCLASSEXW()
            wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
            wc.style = 0
            wc.lpfnWndProc = _CURTAIN_WNDPROC_CB
            wc.cbClsExtra = 0
            wc.cbWndExtra = 0
            wc.hInstance = hinstance
            wc.hIcon = None
            wc.hCursor = None
            wc.hbrBackground = black_brush
            wc.lpszMenuName = None
            wc.lpszClassName = CURTAIN_CLASS_NAME
            wc.hIconSm = None

            atom = user32.RegisterClassExW(ctypes.byref(wc))
            if not atom and ctypes.get_last_error() != ERROR_CLASS_ALREADY_EXISTS:
                with self._lock:
                    self._active = False
                    self._start_ok = False
                self._ready_evt.set()
                return

            hwnd = user32.CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                CURTAIN_CLASS_NAME,
                MESSAGES["privacy"]["curtain_title"],
                WS_POPUP,
                vx,
                vy,
                vw,
                vh,
                None,
                None,
                hinstance,
                None,
            )
            if not hwnd:
                with self._lock:
                    self._active = False
                    self._start_ok = False
                self._ready_evt.set()
                return

            # CRITICAL: Set WDA_EXCLUDEFROMCAPTURE BEFORE ShowWindow so remote capture is never blinded
            ok = bool(user32.SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE))
            if not ok:
                user32.DestroyWindow(hwnd)
                hwnd = None
                with self._lock:
                    self._hwnd = None
                    self._active = False
                    self._start_ok = False
                self._ready_evt.set()
                return

            # Register system-wide Ctrl+Alt+P emergency exit hotkey (works even without focus)
            user32.RegisterHotKey(hwnd, HOTKEY_ID_EXIT, MOD_CONTROL | MOD_ALT, ord("P"))

            user32.ShowWindow(hwnd, SW_SHOW)
            user32.UpdateWindow(hwnd)

            with self._lock:
                self._hwnd = int(hwnd)
                self._active = True
                self._start_ok = True
            self._ready_evt.set()

            msg = wintypes.MSG()
            while True:
                ret = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if ret <= 0:
                    break
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        except Exception:
            with self._lock:
                self._active = False
                self._start_ok = False
            self._ready_evt.set()
        finally:
            if hwnd:
                try:
                    user32.UnregisterHotKey(hwnd, HOTKEY_ID_EXIT)
                except Exception:
                    pass
                try:
                    user32.DestroyWindow(hwnd)
                except Exception:
                    pass
            with self._lock:
                if self._hwnd == (int(hwnd) if hwnd else None):
                    self._hwnd = None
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
