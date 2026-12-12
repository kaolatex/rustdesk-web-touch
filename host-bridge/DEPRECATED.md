# DEPRECATED — Legacy TouchDesk v1.0 `host-bridge/`

> **Status:** Deprecated (retained only for historical reference).
> **Superseded By:** [`host-agent/`](../host-agent/) (`TouchDesk Host v1.2.3+`)

## Why `host-bridge/` Is Deprecated

The scripts under `host-bridge/` were part of the original **TouchDesk v1.0** prototype and do **not** receive security patches, protocol updates, or CI builds. They lack critical production and security capabilities implemented in `host-agent/`:

- **Authentication & Replay Protection:** `host-agent/security_manager.py` enforces Host-issued single-use `authNonce` SHA-256 challenge-response (zero plaintext passwords), dual-layer brute-force rate limiting (per-IP hash + global room), and Host Registration Token verification (`host_token`).
- **Windows Service & Secure Desktop:** `host-agent/win_service.py` provides `LocalSystem` `TouchDeskService`, `--worker` interactive Console Session supervision, Winlogon/UAC desktop switching, ONSTART Task Scheduler bootstrap, and `ProgramData\RustDeskWebTouch` NTFS ACL hardening (`SYSTEM` + `Administrators` only).
- **Path-Contained File Transfer:** `host-agent/file_transfer.py` enforces strict user-home / non-OS drive path containment and offloaded I/O.
- **Privacy Curtain & Media Pipeline:** `host-agent/privacy_curtain.py` (pure Win32 `WDA_EXCLUDEFROMCAPTURE` + `Ctrl+Alt+P`), `host-agent/audio_loopback.py` (WASAPI loopback), DXGI/GDI/Headless capture, and `turns:` / TURN TCP priority on `forceRelay`.
- **Signed-Manifest Self-Updater:** `host-agent/updater.py` verifies `TouchDesk-Host-SHA256SUMS.txt` + PE headers and executes UTF-8 PowerShell self-replacement with `--smoke-test` and automatic `.bak` rollback.

## Recommended Action

Do **not** deploy or run `host-bridge/` in production. Use the official `TouchDesk-Host-v1.2.3-Win64.exe` release artifact or run directly from `host-agent/app.py`.
