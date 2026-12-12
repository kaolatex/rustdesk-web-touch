"""
Win64-Safe Pure-ctypes Win32 Unicode Clipboard & System Prevent-Sleep Helpers.
Explicitly configures 64-bit pointer/handle argtypes and restypes so handles are
never truncated on 64-bit Windows.
"""

import base64
import ctypes
from ctypes import wintypes
import io
import time

from PIL import Image, ImageGrab

try:
    from win_service import switch_to_input_desktop
except Exception:
    def switch_to_input_desktop():
        return False, "Default"

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

CF_DIB = 8
CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001
ES_DISPLAY_REQUIRED = 0x00000002

# Explicit Win64-safe Win32 API signatures
user32.OpenClipboard.argtypes = [wintypes.HWND]
user32.OpenClipboard.restype = wintypes.BOOL

user32.EmptyClipboard.argtypes = []
user32.EmptyClipboard.restype = wintypes.BOOL

user32.GetClipboardData.argtypes = [wintypes.UINT]
user32.GetClipboardData.restype = wintypes.HANDLE

user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
user32.SetClipboardData.restype = wintypes.HANDLE

user32.CloseClipboard.argtypes = []
user32.CloseClipboard.restype = wintypes.BOOL

user32.IsClipboardFormatAvailable.argtypes = [wintypes.UINT]
user32.IsClipboardFormatAvailable.restype = wintypes.BOOL

kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = wintypes.HANDLE

kernel32.GlobalLock.argtypes = [wintypes.HANDLE]
kernel32.GlobalLock.restype = ctypes.c_void_p

kernel32.GlobalUnlock.argtypes = [wintypes.HANDLE]
kernel32.GlobalUnlock.restype = wintypes.BOOL

kernel32.GlobalFree.argtypes = [wintypes.HANDLE]
kernel32.GlobalFree.restype = wintypes.HANDLE

kernel32.SetThreadExecutionState.argtypes = [wintypes.DWORD]
kernel32.SetThreadExecutionState.restype = wintypes.DWORD


def _open_clipboard_with_retry(retries: int = 3, delay_s: float = 0.025) -> bool:
    for attempt in range(retries):
        if user32.OpenClipboard(None):
            return True
        if attempt + 1 < retries:
            time.sleep(delay_s)
    return False


def get_clipboard_text(max_chars: int = 16384) -> str:
    """Read CF_UNICODETEXT from Windows clipboard safely, truncated to max_chars."""
    try:
        switch_to_input_desktop()
    except Exception:
        pass
    if not user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
        return ""
    if not _open_clipboard_with_retry():
        return ""
    try:
        h_data = user32.GetClipboardData(CF_UNICODETEXT)
        if not h_data:
            return ""
        ptr = kernel32.GlobalLock(h_data)
        if not ptr:
            return ""
        try:
            text = ctypes.wstring_at(ptr)
            if max_chars > 0 and len(text) > max_chars:
                return text[:max_chars]
            return text
        finally:
            kernel32.GlobalUnlock(h_data)
    except Exception:
        return ""
    finally:
        user32.CloseClipboard()


def set_clipboard_text(text: str) -> bool:
    """Write UTF-16-LE null-terminated text to Windows clipboard via CF_UNICODETEXT."""
    try:
        switch_to_input_desktop()
    except Exception:
        pass
    raw = (str(text) + "\0").encode("utf-16-le")
    h_mem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(raw))
    if not h_mem:
        return False

    ptr = kernel32.GlobalLock(h_mem)
    if not ptr:
        kernel32.GlobalFree(h_mem)
        return False

    try:
        ctypes.memmove(ptr, raw, len(raw))
    finally:
        kernel32.GlobalUnlock(h_mem)

    if not _open_clipboard_with_retry():
        kernel32.GlobalFree(h_mem)
        return False

    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_UNICODETEXT, h_mem):
            kernel32.GlobalFree(h_mem)
            return False
        # Ownership of h_mem transfers to Windows upon successful SetClipboardData.
        return True
    except Exception:
        kernel32.GlobalFree(h_mem)
        return False
    finally:
        user32.CloseClipboard()


def get_clipboard_image_png_b64(max_bytes: int = 2_500_000) -> str:
    """Read image from Windows clipboard via PIL.ImageGrab and return base64-encoded PNG (or '')."""
    try:
        switch_to_input_desktop()
        grabbed = ImageGrab.grabclipboard()
        if not isinstance(grabbed, Image.Image):
            return ""
        img = grabbed.convert("RGBA") if grabbed.mode in ("P", "LA", "RGBA") else grabbed.convert("RGB")
        max_dim = 1920
        if img.width > max_dim or img.height > max_dim:
            img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)

        buf = io.BytesIO()
        img.save(buf, format="PNG", optimize=True)
        raw_png = buf.getvalue()

        # If still over max_bytes, downscale once more gracefully
        if len(raw_png) > max_bytes:
            img.thumbnail((1280, 1280), Image.Resampling.LANCZOS)
            buf = io.BytesIO()
            img.save(buf, format="PNG", optimize=True)
            raw_png = buf.getvalue()

        if not raw_png or len(raw_png) > max_bytes:
            return ""
        return base64.b64encode(raw_png).decode("ascii")
    except Exception:
        return ""


def set_clipboard_image_png_b64(b64_data: str) -> bool:
    """Decode base64 PNG/image data and write CF_DIB bitmap to Windows clipboard (Win64-safe)."""
    try:
        switch_to_input_desktop()
    except Exception:
        pass
    raw_str = str(b64_data or "").strip()
    if not raw_str:
        return False
    if "," in raw_str and raw_str.lower().startswith("data:"):
        raw_str = raw_str.split(",", 1)[1]
    try:
        img_bytes = base64.b64decode(raw_str)
        with Image.open(io.BytesIO(img_bytes)) as img:
            rgb = img.convert("RGB")
            bmp_buf = io.BytesIO()
            rgb.save(bmp_buf, format="BMP")
            bmp_raw = bmp_buf.getvalue()
        if len(bmp_raw) <= 14:
            return False
        dib_bytes = bmp_raw[14:]
    except Exception:
        return False

    h_mem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(dib_bytes))
    if not h_mem:
        return False

    ptr = kernel32.GlobalLock(h_mem)
    if not ptr:
        kernel32.GlobalFree(h_mem)
        return False

    try:
        ctypes.memmove(ptr, dib_bytes, len(dib_bytes))
    finally:
        kernel32.GlobalUnlock(h_mem)

    if not _open_clipboard_with_retry():
        kernel32.GlobalFree(h_mem)
        return False

    try:
        user32.EmptyClipboard()
        if not user32.SetClipboardData(CF_DIB, h_mem):
            kernel32.GlobalFree(h_mem)
            return False
        # Ownership of h_mem transfers to Windows upon successful SetClipboardData.
        return True
    except Exception:
        kernel32.GlobalFree(h_mem)
        return False
    finally:
        user32.CloseClipboard()


def set_prevent_sleep(active: bool, display_required: bool = True) -> None:
    """
    Prevent Windows from entering Standby/Sleep while TouchDesk Host is active.
    - active=True, display_required=True: active remote session (keeps system + display awake for DXGI)
    - active=True, display_required=False: always-on host standby (keeps CPU/network awake; monitor may turn off)
    - active=False: restore normal Windows power management on clean exit
    """
    try:
        if active:
            flags = ES_CONTINUOUS | ES_SYSTEM_REQUIRED | (ES_DISPLAY_REQUIRED if display_required else 0)
        else:
            flags = ES_CONTINUOUS
        kernel32.SetThreadExecutionState(flags)
    except Exception:
        pass
