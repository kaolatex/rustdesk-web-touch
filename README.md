# TouchDesk (`v1.2.3`)

**TouchDesk** is an ultra-low-latency WebRTC Remote Desktop platform engineered specifically for controlling Windows PCs from **iPadOS, tablets, and mobile browsers** — combining a touch-first Virtual Trackpad & Dual Keyboard experience with full unattended desktop parity.

- **Live Web Client:** https://touchdesk.pages.dev
- **Windows Host Agent (Latest Stable):** [TouchDesk-Host-Win64.exe](https://github.com/kaolatex/rustdesk-web-touch/releases/latest/download/TouchDesk-Host-Win64.exe)
- **Release Checksums (SHA-256):** [TouchDesk-Host-SHA256SUMS.txt](https://github.com/kaolatex/rustdesk-web-touch/releases/latest/download/TouchDesk-Host-SHA256SUMS.txt)
- **All Releases:** https://github.com/kaolatex/rustdesk-web-touch/releases

---

## Core Architecture (6 Subsystems)

| Subsystem | Capabilities (`v1.2.3`) |
| :--- | :--- |
| **1. Global Network, TURN Relay & WoL** | Cloudflare Workers + Durable Objects Signaling (`wss://`) with dynamic **STUN + Cloudflare Calls TURN / Custom TURN** (`turn:` UDP/TCP + `turns:` TLS 5349), automatic Direct P2P → Forced TURN Relay failover, IPv6 `/64` LAN peer grouping, and **Wake-on-LAN (WoL)** UDP Magic Packet relay. |
| **2. Windows Service & Boot Persistence** | Pure-`ctypes` `LocalSystem` Windows Service (`TouchDeskService`) + redundant `ONSTART / HIGHEST` Task Scheduler boot trigger (`TouchDeskHostBoot`), `Winlogon` Lock Screen & UAC desktop switching (`switch_to_input_desktop`), silent close-to-tray, `SetThreadExecutionState` anti-sleep, and graceful worker shutdown (`Global\TouchDeskWorkerStop_v1`). |
| **3. Ultra-Low Latency Media & Audio** | Single-thread COM-initialized **DXGI Desktop Duplication (`dxcam`)** with automatic GDI (`mss`) & headless virtual-frame fallback, zero-jitter-buffer **WebCodecs H.264 Annex-B** over WebRTC DataChannel (with automatic `<video>` fallback), Multi-Monitor live switching, 3 Quality Profiles (`Best Quality` / `Balanced` / `Low Latency`), and **WASAPI Loopback System Audio** (`48 kHz` stereo Opus). |
| **4. Touch UX, Clipboard & File Transfer** | **Virtual Trackpad** (separated relative cursor, 1-finger tap, 2-finger right-click, 2-finger scroll, double-tap drag) + **Direct Touch**, **Dual Keyboard** (iPadOS Thai/EN IME bridge with Backspace sentinel + Full Windows Shortcut/Fn Overlay), **Chunked Text & PNG Image Clipboard** (`24 KB` chunks), bidirectional **File Transfer Manager** over dedicated `file` DataChannel, and Host Input Lock / Remote System Actions (`Ctrl+Alt+Del` SAS, Lock, Sleep, Restart). |
| **5. Security & Privacy Model** | Host Registration Token (`hostToken` SHA-256) preventing room hijacking, **Host-issued single-use `authNonce`** SHA-256 challenge-response (zero plaintext passwords), Dual Passwords (auto-rotating OTP + Permanent Password), Click-to-Approve dialog, Client ID Whitelist, dual-layer Room + IP Hash brute-force rate limiting, File Transfer Path Containment, `ProgramData` NTFS ACL hardening, DTLS SHA-256 E2E Fingerprint, and pure Win32 **Privacy Curtain** (`WDA_EXCLUDEFROMCAPTURE` + global `Ctrl+Alt+P`). |
| **6. Client Recovery & Self-Updater** | iPadOS `window.visualViewport` keyboard resize + Smart Auto-Pan, `sessionStorage` + `visibilitychange` + `online` Exponential Backoff Silent Auto-Reconnect, isolated `/sandbox` touch test route, **ISO/IEC 25010 & ISO 9241-110** formal Thai/English microcopy, and **PowerShell SHA-256 Self-Updater** with automatic `.bak` rollback and `--smoke-test` verification. |

---

## Quick Start

### For End Users (Windows Host + iPad / Mobile Browser)
1. Download [TouchDesk-Host-Win64.exe](https://github.com/kaolatex/rustdesk-web-touch/releases/latest/download/TouchDesk-Host-Win64.exe) onto the target Windows 10/11 PC.
2. Run the executable and approve the UAC prompt (first run automatically registers `TouchDeskService`, boot Task Scheduler, firewall rules, `SoftwareSASGeneration`, and hardened `ProgramData` ACLs).
3. Note your **9-digit Device ID** (e.g., `XXX XXX XXX`) and set a strong **Permanent Password** (12+ characters recommended) for unattended access.
4. Open https://touchdesk.pages.dev on your iPad, tablet, or phone, enter the Device ID and Password, and tap **เชื่อมต่อระยะไกล**.

*(To test touch gestures and keyboard locally without a host, visit https://touchdesk.pages.dev/sandbox.)*

---

### For Self-Hosting (Cloudflare Pages + Signaling Worker)

#### 1. Deploy the Signaling & TURN Worker
```bash
cd signaling-worker
npx wrangler deploy
```

Enable global 4G/5G CGNAT traversal by configuring **Cloudflare Realtime TURN** (1 secret line in `<KEY_ID>:<API_TOKEN>` format):
```bash
npx wrangler secret put CF_TURN_TOKEN
# Paste: <YOUR_TURN_KEY_ID>:<YOUR_TURN_API_TOKEN>
```

Or use any custom Coturn / Metered TURN server instead:
```bash
npx wrangler secret put CUSTOM_TURN_URL   # e.g. turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp
npx wrangler secret put CUSTOM_TURN_USER  # <YOUR_TURN_USERNAME>
npx wrangler secret put CUSTOM_TURN_PASS  # <YOUR_TURN_CREDENTIAL>
```

#### 2. Build & Deploy the Web Client (Cloudflare Pages)
```bash
npm install
npm run build
npx wrangler pages deploy dist --project-name=touchdesk --branch=main
```

> `public/_headers` automatically configures `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` for WebCodecs/WASM support, and `public/_redirects` routes `/sandbox` cleanly.

---

## Security Model & Unattended Host Checklist

### Built-In Security Guarantees
- **Zero Room Hijacking:** Each host generates a 256-bit `host_token` on first startup; Signaling Worker binds its SHA-256 hash to the room and rejects unauthorized `?role=host`, `/api/ice`, and `/api/presence` calls with `403 Forbidden`.
- **Single-Use Challenge Auth:** The Host issues a cryptographic single-use `authNonce` per connection (`SHA-256(deviceId:nonce:password)`). Replayed nonces and plaintext passwords are rejected.
- **Anti-Brute-Force:** Dual-layer rate limiting keyed by Worker-injected client IP hash (`5` failures / `60s` → `60s` lockout) plus a global room cap (`12` failures / `60s`).
- **Host Isolation:** `C:\ProgramData\RustDeskWebTouch` is locked via `icacls` to `SYSTEM` and `Administrators`, and `FileTransferSession` strictly blocks system paths (`C:\Windows`, `C:\Program Files`, `C:\ProgramData`, `AppData`).
- **Verified Self-Updates:** Updates verify GitHub HTTPS origin, `MZ` PE header, `TouchDesk-Host-SHA256SUMS.txt` digest, and `--smoke-test` before replacing binaries, rolling back `.bak` automatically on any failure.

### Recommended Unattended Windows PC Checklist (Before Traveling)
- [ ] **Strong Permanent Password:** Set a unique 12+ character permanent password (never reuse public usernames).
- [ ] **Power Options (AC):** Set *Put the computer to sleep* = **Never** and *Lid close action* (laptops) = **Do nothing**.
- [ ] **BIOS / UEFI:** Enable **Restore on AC Power Loss = Power On** so the PC boots automatically after a power outage.
- [ ] **Headless / Monitor Off:** Plug in an **HDMI / DisplayPort Dummy Plug** if you plan to power off or disconnect the physical monitor so GPU/DXGI frames stay active.
- [ ] **TURN Secret Configured:** Verify `CF_TURN_TOKEN` (or `CUSTOM_TURN_*`) is set as an encrypted **Secret** in your Cloudflare Worker settings.

---

## Project Structure & Tech Stack

```text
rustdesk-web-touch/
├── src/                        # React 19 + TypeScript + Vite Web Client (Touch UX, WebRTC, WebCodecs)
│   ├── components/             # ConnectionHub, RemoteSession, TouchSurface, FloatingDock, Keyboards, FileTransferModal, TelemetryHud
│   ├── core/                   # WebRTC P2P/TURN engine, Annex-B WebCodecs decoder, chunked File/Clipboard protocols
│   ├── i18n/messages.ts        # ISO/IEC 25010 & ISO 9241-110 centralized microcopy
│   └── utils/                  # Keymaps, localStorage/sessionStorage helpers
├── signaling-worker/           # Cloudflare Workers + Durable Objects Signaling, TURN minting & WoL relay
├── host-agent/                 # Standalone Windows Host (Python 3.12 + PyInstaller Win64)
│   ├── app.py                  # WebRTC HostEngine, DXGI/mss capture, DirectAnnexBStreamer & Tray GUI
│   ├── win_service.py          # LocalSystem SCM Service, Task Scheduler ONSTART, ACL & SAS setup
│   ├── security_manager.py     # Single-use authNonce, dual passwords, rate limiter, approval IPC & WoL
│   ├── file_transfer.py        # Path-contained bidirectional File Transfer DataChannel server
│   ├── privacy_curtain.py      # Pure Win32 WDA_EXCLUDEFROMCAPTURE curtain, BlockInput & remote power actions
│   ├── audio_loopback.py       # WASAPI Loopback 48 kHz stereo system audio capture (PyAudioWPatch)
│   ├── clipboard_win32.py      # Win64-safe Unicode text + DIB/PNG image clipboard & anti-sleep
│   ├── updater.py              # PowerShell UTF-8 SHA-256 self-updater with .bak rollback
│   └── messages.py             # ISO/IEC 25010 & ISO 9241-110 host microcopy
├── public/                     # COOP/COEP _headers, SPA _redirects, PWA manifest & icons
├── .github/workflows/          # Automated Win64 PyInstaller build, --smoke-test & SHA-256 release pipeline
└── host-bridge/                # Deprecated legacy v1.0 prototype (see host-bridge/DEPRECATED.md)
```

**Tech Stack:** TypeScript, React 19, Vite, WebRTC, WebCodecs, Cloudflare Pages, Cloudflare Workers & Durable Objects, Python 3.12, `aiortc`, `PyAV` (`libx264`/Opus), `dxcam` (DXGI), `PyAudioWPatch` (WASAPI), pure Win32 `ctypes`, PyInstaller.
