# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_all

datas = []
binaries = []
hiddenimports = [
    'messages',
    'updater',
    'clipboard_win32',
    'win_service',
    'audio_loopback',
    'file_transfer',
    'security_manager',
    'privacy_curtain',
    'numpy',
    'PIL._tkinter_finder',
    'pystray._win32',
]
for pkg in ('numpy', 'dxcam', 'comtypes', 'aiortc', 'aioice', 'pyee', 'av', 'pystray', 'cryptography', 'websockets', 'mss', 'pyaudiowpatch'):
    tmp_ret = collect_all(pkg)
    datas += tmp_ret[0]
    binaries += tmp_ret[1]
    hiddenimports += tmp_ret[2]

a = Analysis(
    ['app.py'],
    pathex=['.'],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='TouchDesk-Host-v1.2.3-Win64',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    uac_admin=True,
)
