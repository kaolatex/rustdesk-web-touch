# TouchDesk (`v1.2.3`)

**TouchDesk** คือระบบรีโมตคอมพิวเตอร์ Windows ผ่าน WebRTC ความหน่วงต่ำพิเศษ ออกแบบมาเพื่อการควบคุมผ่าน **iPadOS, แท็บเล็ต และเบราว์เซอร์มือถือ** โดยเฉพาะ ผสานระบบ Virtual Trackpad (แยกนิ้วกับเคอร์เซอร์) และ Dual Keyboard เข้ากับฟีเจอร์ระดับ Desktop สำหรับเปิดเครื่องทิ้งไว้ระยะไกลอย่างครบวงจร

**TouchDesk** is an ultra-low-latency WebRTC Remote Desktop platform engineered specifically for controlling Windows PCs from **iPadOS, tablets, and mobile browsers** — combining a touch-first Virtual Trackpad & Dual Keyboard experience with full unattended desktop parity.

- **Live Web Client / หน้าเว็บใช้งานจริง:** https://touchdesk.pages.dev
- **Touch Sandbox / โหมดทดสอบทัชสกรีน:** https://touchdesk.pages.dev/sandbox
- **Windows Host Agent (Latest Stable / ตัวติดตั้งล่าสุด):** [TouchDesk-Host-Win64.exe](https://github.com/kaolatex/rustdesk-web-touch/releases/latest/download/TouchDesk-Host-Win64.exe)
- **Release Checksums (SHA-256):** [TouchDesk-Host-SHA256SUMS.txt](https://github.com/kaolatex/rustdesk-web-touch/releases/latest/download/TouchDesk-Host-SHA256SUMS.txt)
- **All Releases / เวอร์ชันทั้งหมด:** https://github.com/kaolatex/rustdesk-web-touch/releases

---

## Core Architecture (6 Subsystems) / สถาปัตยกรรมหลัก 6 แกนระบบ

| Subsystem / แกนระบบ | ความสามารถหลัก (ภาษาไทย) | Capabilities (English) |
| :--- | :--- | :--- |
| **1. Global Network, TURN Relay & WoL** | ระบบจับคู่ผ่าน Cloudflare Workers + Durable Objects (`wss://`) พร้อม **STUN + Cloudflare Calls TURN / Custom TURN** (`turn:` UDP/TCP และ `turns:` TLS 5349), สลับจาก Direct P2P ไป Forced TURN Relay อัตโนมัติเมื่อติด CGNAT/4G/5G, จัดกลุ่ม LAN ด้วย IPv6 `/64` และส่งต่อแพ็กเก็ต **Wake-on-LAN (WoL)** | Cloudflare Workers + Durable Objects signaling (`wss://`) with dynamic **STUN + Cloudflare Calls TURN / Custom TURN** (`turn:` UDP/TCP + `turns:` TLS 5349), automatic Direct P2P → Forced TURN Relay failover, IPv6 `/64` LAN peer grouping, and **Wake-on-LAN (WoL)** UDP Magic Packet relay. |
| **2. Windows Service & Boot Persistence** | Windows Service สิทธิ์ `LocalSystem` (`TouchDeskService`) เขียนด้วย `ctypes` ล้วน ควบคู่ Task Scheduler บูตอัตโนมัติระดับสูงสุด (`TouchDeskHostBoot` `ONSTART / HIGHEST`), สลับเดสก์ท็อปคุมหน้าจอล็อก `Winlogon` และหน้าต่าง UAC (`switch_to_input_desktop`), พับลง System Tray เมื่อกดปิดหน้าต่าง, กันเครื่องสลีปด้วย `SetThreadExecutionState` และปิดเวิร์กเกอร์อย่างสะอาดผ่าน `Global\TouchDeskWorkerStop_v1` | Pure-`ctypes` `LocalSystem` Windows Service (`TouchDeskService`) + redundant `ONSTART / HIGHEST` Task Scheduler boot trigger (`TouchDeskHostBoot`), `Winlogon` Lock Screen & UAC desktop switching (`switch_to_input_desktop`), silent close-to-tray, `SetThreadExecutionState` anti-sleep, and graceful worker shutdown (`Global\TouchDeskWorkerStop_v1`). |
| **3. Ultra-Low Latency Media & Audio** | จับภาพหน้าจอด้วย **DXGI Desktop Duplication (`dxcam`)** บน Single-Thread COM พร้อมสลับเป็น GDI (`mss`) และเฟรมจำลองอัตโนมัติเมื่อไม่มีจอ (Headless), สตรีม **WebCodecs H.264 Annex-B** แบบไร้ Jitter Buffer ผ่าน DataChannel (สลับกลับ `<video>` อัตโนมัติหากไม่รองรับ), สลับหลายหน้าจอ (Multi-Monitor), ปรับ 3 โปรไฟล์ความคมชัด (`Best Quality` / `Balanced` / `Low Latency`) และส่งเสียงระบบ **WASAPI Loopback** (`48 kHz` Stereo Opus) | Single-thread COM-initialized **DXGI Desktop Duplication (`dxcam`)** with automatic GDI (`mss`) & headless virtual-frame fallback, zero-jitter-buffer **WebCodecs H.264 Annex-B** over WebRTC DataChannel (with automatic `<video>` fallback), Multi-Monitor live switching, 3 Quality Profiles (`Best Quality` / `Balanced` / `Low Latency`), and **WASAPI Loopback System Audio** (`48 kHz` stereo Opus). |
| **4. Touch UX, Clipboard & File Transfer** | **Virtual Trackpad** (เคอร์เซอร์แยกจากนิ้ว, แตะ 1 นิ้วคลิกซ้าย, แตะ 2 นิ้วคลิกขวา, ลาก 2 นิ้วเลื่อนจอ, แตะ 2 ครั้งแล้วลากคลุมดำ) + **Direct Touch**, **Dual Keyboard** (สะพานคีย์บอร์ดไทย/อังกฤษของ iPadOS พร้อม Sentinel แก้ Backspace + แผงปุ่มลัด Windows/Fn ครบชุด), ซิงก์คลิปบอร์ดข้อความและรูปภาพ PNG แบบแบ่งก้อน (`24 KB`), รับ-ส่งไฟล์สองทางผ่าน `file` DataChannel, ล็อกอินพุตฝั่ง Host และคำสั่งระบบ (`Ctrl+Alt+Del` SAS, Lock, Sleep, Restart) | **Virtual Trackpad** (separated relative cursor, 1-finger tap, 2-finger right-click, 2-finger scroll, double-tap drag) + **Direct Touch**, **Dual Keyboard** (iPadOS Thai/EN IME bridge with Backspace sentinel + Full Windows Shortcut/Fn Overlay), **Chunked Text & PNG Image Clipboard** (`24 KB` chunks), bidirectional **File Transfer Manager** over dedicated `file` DataChannel, and Host Input Lock / Remote System Actions (`Ctrl+Alt+Del` SAS, Lock, Sleep, Restart). |
| **5. Security & Privacy Model** | ล็อกสิทธิ์ห้องด้วย Host Registration Token (`hostToken` SHA-256) ป้องกันการสวมรอย, ยืนยันตัวตนด้วย **`authNonce` แบบใช้ครั้งเดียว** จากฝั่ง Host (`SHA-256` ไม่ส่งรหัสผ่านเป็นข้อความเปลือย), ระบบรหัสผ่านคู่ (รหัสชั่วคราว OTP + รหัสถาวร), หน้าต่างกดอนุญาต (Click-to-Approve), บัญชีขาว Client ID, จำกัดอัตราการเดารหัส 2 ชั้น (Room + IP Hash), กักกันเส้นทางไฟล์ (Path Containment), ล็อกสิทธิ์โฟลเดอร์ `ProgramData` ด้วย NTFS ACL, ตรวจสอบลายนิ้วมือ DTLS SHA-256 และ **Privacy Curtain** ด้วย Win32 ล้วน (`WDA_EXCLUDEFROMCAPTURE` + ปุ่มลัด `Ctrl+Alt+P`) | Host Registration Token (`hostToken` SHA-256) preventing room hijacking, **Host-issued single-use `authNonce`** SHA-256 challenge-response (zero plaintext passwords), Dual Passwords (auto-rotating OTP + Permanent Password), Click-to-Approve dialog, Client ID Whitelist, dual-layer Room + IP Hash brute-force rate limiting, File Transfer Path Containment, `ProgramData` NTFS ACL hardening, DTLS SHA-256 E2E Fingerprint, and pure Win32 **Privacy Curtain** (`WDA_EXCLUDEFROMCAPTURE` + global `Ctrl+Alt+P`). |
| **6. Client Recovery & Self-Updater** | ปรับขนาดหน้าจอตามคีย์บอร์ด iPadOS ด้วย `window.visualViewport` + Smart Auto-Pan, เชื่อมต่อใหม่อัตโนมัติแบบ Exponential Backoff เมื่อสลับแท็บหรือเน็ตกลับมา (`sessionStorage` + `visibilitychange` + `online`), แยกโหมดทดสอบ `/sandbox` ออกจากหน้าหลัก, ข้อความระบบภาษาไทย/อังกฤษตามมาตรฐาน **ISO/IEC 25010 และ ISO 9241-110**, และระบบอัปเดตตัวเองด้วย **PowerShell + SHA-256** พร้อมสำรอง `.bak` เพื่อย้อนกลับอัตโนมัติและตรวจสอบ `--smoke-test` | iPadOS `window.visualViewport` keyboard resize + Smart Auto-Pan, `sessionStorage` + `visibilitychange` + `online` Exponential Backoff Silent Auto-Reconnect, isolated `/sandbox` touch test route, **ISO/IEC 25010 & ISO 9241-110** formal Thai/English microcopy, and **PowerShell SHA-256 Self-Updater** with automatic `.bak` rollback and `--smoke-test` verification. |

---

## Quick Start / เริ่มต้นใช้งานอย่างรวดเร็ว

### 1. สำหรับผู้ใช้งานทั่วไป / For End Users (Windows Host + iPad / Mobile Browser)

1. **ดาวน์โหลดตัวติดตั้ง / Download Host Agent:** ดาวน์โหลดไฟล์ [TouchDesk-Host-Win64.exe](https://github.com/kaolatex/rustdesk-web-touch/releases/latest/download/TouchDesk-Host-Win64.exe) ลงบนเครื่อง Windows 10/11 ปลายทาง / Download `TouchDesk-Host-Win64.exe` onto the target Windows 10/11 PC.
2. **เปิดโปรแกรมและยืนยันสิทธิ์ / Launch & Approve UAC:** เปิดไฟล์และกดอนุญาต UAC (การรันครั้งแรกจะติดตั้ง `TouchDeskService`, งานเปิดเครื่องอัตโนมัติ, กฎ Firewall, ค่า `SoftwareSASGeneration` และสิทธิ์ NTFS ACL ของ `ProgramData` ให้อัตโนมัติ) / Run the executable and approve UAC (first run automatically registers `TouchDeskService`, boot Task Scheduler, firewall rules, `SoftwareSASGeneration`, and hardened `ProgramData` ACLs).
3. **จดรหัสประจำเครื่องและตั้งรหัสถาวร / Record Device ID & Set Password:** จด **รหัสประจำเครื่อง 9 หลัก** (เช่น `XXX XXX XXX`) และตั้ง **รหัสผ่านถาวร** ความยาว 12 ตัวอักษรขึ้นไปสำหรับใช้งานระยะไกล / Note your **9-digit Device ID** (e.g., `XXX XXX XXX`) and set a strong **Permanent Password** (12+ characters recommended) for unattended access.
4. **เชื่อมต่อจาก iPad หรือมือถือ / Connect from iPad or Mobile:** เปิด https://touchdesk.pages.dev กรอกรหัสประจำเครื่องและรหัสผ่าน แล้วกด **เชื่อมต่อระยะไกล** / Open https://touchdesk.pages.dev, enter the Device ID and Password, and tap **เชื่อมต่อระยะไกล**.

> หากต้องการทดสอบการใช้งาน Trackpad และคีย์บอร์ดโดยไม่ต้องเชื่อมเครื่องจริง สามารถเข้าได้ที่ https://touchdesk.pages.dev/sandbox  
> *To test touch gestures and keyboard locally without a host, visit https://touchdesk.pages.dev/sandbox.*

---

### 2. สำหรับติดตั้งเซิร์ฟเวอร์เอง / For Self-Hosting (Cloudflare Pages + Signaling Worker)

#### ขั้นที่ 1: Deploy ตัว Signaling & TURN Worker / Deploy the Signaling & TURN Worker
```bash
cd signaling-worker
npx wrangler deploy
```

เปิดใช้งานการทะลุเครือข่ายมือถือ 4G/5G (CGNAT) ด้วย **Cloudflare Realtime TURN** (ตั้งค่า Secret 1 บรรทัดในรูปแบบ `<KEY_ID>:<API_TOKEN>`):  
*Enable global 4G/5G CGNAT traversal by configuring **Cloudflare Realtime TURN** (1 secret line in `<KEY_ID>:<API_TOKEN>` format):*
```bash
npx wrangler secret put CF_TURN_TOKEN
# Paste: <YOUR_TURN_KEY_ID>:<YOUR_TURN_API_TOKEN>
```

หรือกำหนดค่าเซิร์ฟเวอร์ Coturn / Metered TURN ของคุณเองแทน:  
*Or configure any custom Coturn / Metered TURN server instead:*
```bash
npx wrangler secret put CUSTOM_TURN_URL   # e.g. turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp
npx wrangler secret put CUSTOM_TURN_USER  # <YOUR_TURN_USERNAME>
npx wrangler secret put CUSTOM_TURN_PASS  # <YOUR_TURN_CREDENTIAL>
```

#### ขั้นที่ 2: Build และ Deploy หน้าเว็บขึ้น Cloudflare Pages / Build & Deploy the Web Client
```bash
npm install
npm run build
npx wrangler pages deploy dist --project-name=touchdesk --branch=main
```

> ไฟล์ `public/_headers` ตั้งค่า `Cross-Origin-Opener-Policy: same-origin` และ `Cross-Origin-Embedder-Policy: require-corp` สำหรับ WebCodecs/WASM อัตโนมัติ และ `public/_redirects` จัดเส้นทาง `/sandbox` ให้ทำงานได้ถูกต้อง  
> *`public/_headers` automatically configures COOP/COEP headers for WebCodecs/WASM support, and `public/_redirects` routes `/sandbox` cleanly.*

---

## Security Model & Unattended Host Checklist / โมเดลความปลอดภัยและเช็กลิสต์เปิดคอมทิ้งไว้ระยะไกล

### กลไกความปลอดภัยในตัว / Built-In Security Guarantees
- **ป้องกันการสวมรอยห้อง / Zero Room Hijacking:** เครื่อง Host จะสร้าง `host_token` ขนาด 256 บิตเมื่อรันครั้งแรก และ Signaling Worker จะผูกค่าแฮช SHA-256 ไว้กับห้อง พร้อมปฏิเสธคำขอ `?role=host`, `/api/ice` และ `/api/presence` ที่ไม่ได้รับอนุญาตด้วย `403 Forbidden` / Each host generates a 256-bit `host_token` on first startup; the Signaling Worker binds its SHA-256 hash to the room and rejects unauthorized calls with `403 Forbidden`.
- **ยืนยันตัวตนแบบ Nonce ใช้ครั้งเดียว / Single-Use Challenge Auth:** ฝั่ง Host สร้าง `authNonce` แบบใช้ครั้งเดียวต่อการเชื่อมต่อ (`SHA-256(deviceId:nonce:password)`) ปฏิเสธการส่งซ้ำ (Replay) และไม่รับรหัสผ่านแบบข้อความเปลือย / The Host issues a cryptographic single-use `authNonce` per connection; replayed nonces and plaintext passwords are rejected.
- **ป้องกันการเดารหัสผ่าน / Anti-Brute-Force:** จำกัดความถี่ 2 ชั้นโดยอิงจาก IP Hash ที่ Worker ฉีดให้ (ผิด 5 ครั้งใน 60 วินาที → ล็อก 60 วินาที) ร่วมกับเพดานรวมระดับห้อง (12 ครั้งใน 60 วินาที) / Dual-layer rate limiting keyed by Worker-injected client IP hash (`5` failures / `60s` → `60s` lockout) plus a global room cap (`12` failures / `60s`).
- **แยกสิทธิ์และกักกันไฟล์ฝั่งเครื่อง / Host Isolation:** ล็อกสิทธิ์ `C:\ProgramData\RustDeskWebTouch` ด้วย `icacls` ให้เข้าถึงได้เฉพาะ `SYSTEM` และ `Administrators` และระบบรับ-ส่งไฟล์บล็อกโฟลเดอร์ระบบ (`C:\Windows`, `C:\Program Files`, `C:\ProgramData`, `AppData`) อย่างเด็ดขาด / `C:\ProgramData\RustDeskWebTouch` is locked via `icacls` to `SYSTEM` and `Administrators`, and `FileTransferSession` strictly blocks system paths.
- **ตรวจสอบความถูกต้องก่อนอัปเดต / Verified Self-Updates:** ตรวจสอบโดเมน HTTPS ของ GitHub, หัวไฟล์ PE (`MZ`), ค่า SHA-256 จาก `TouchDesk-Host-SHA256SUMS.txt` และทดสอบ `--smoke-test` ก่อนทับไฟล์ พร้อมกู้คืนไฟล์สำรอง `.bak` อัตโนมัติหากผิดพลาด / Updates verify GitHub HTTPS origin, `MZ` PE header, SHA-256 digest, and `--smoke-test` before replacing binaries, rolling back `.bak` automatically on failure.

### เช็กลิสต์ตั้งค่า Windows ก่อนเดินทาง / Unattended Windows PC Checklist
- [ ] **รหัสผ่านถาวรที่รัดกุม / Strong Permanent Password:** ตั้งรหัสถาวรความยาว 12 ตัวอักษรขึ้นไปและไม่ใช้ซ้ำกับรหัสอื่น / Set a unique 12+ character permanent password.
- [ ] **แผนพลังงานประหยัดไฟที่ไม่สลีป / Low-Power AC Plan (Never Sleep):** ใช้โหมด `Balanced`, ตั้ง Sleep = **Never**, ปิด Hibernate และ Fast Startup (`powercfg /h off`), จำกัด CPU `5%–99%` แบบ `Passive` และปิด USB Selective Suspend / Use `Balanced` AC power plan with Sleep = **Never**, Hibernate & Fast Startup off, Processor `5%–99%` (`Passive`), and USB Selective Suspend disabled.
- [ ] **ความเสถียรเครือข่าย / Network Stability:** ตั้งโปรไฟล์เครือข่ายเป็น **Private**, ปิดโหมดประหยัดไฟของการ์ดเครือข่าย และเปิด **Wake on Magic Packet** (WoL) / Set Network Profile to **Private**, disable NIC power saving, and enable **Wake on Magic Packet**.
- [ ] **การกู้คืนเซอร์วิสและไฟร์วอลล์ / Service Recovery & Firewall:** ตรวจสอบว่า `TouchDeskService` เป็น `AUTO_START` พร้อม `sc.exe failure` รีสตาร์ทอัตโนมัติ และมีกฎ Windows Defender Firewall ครบทั้ง Inbound/Outbound / Verify `TouchDeskService` is `AUTO_START` with auto-recovery and Inbound/Outbound firewall rules.
- [ ] **BIOS และหน้าจอ / BIOS & Display:** เปิด **Restore on AC Power Loss = Power On** ใน BIOS และทดสอบปลุกจอผ่าน TouchDesk (หรือเสียบ **HDMI / DisplayPort Dummy Plug** หากปิดสวิตช์จอ) / Enable **Restore on AC Power Loss = Power On** in BIOS and test monitor wake-up (or use an **HDMI/DisplayPort Dummy Plug** if powering off the display).
- [ ] **ตั้งค่า TURN Secret / TURN Secret Configured:** ตรวจสอบว่าตั้งค่า `CF_TURN_TOKEN` (หรือ `CUSTOM_TURN_*`) เป็น **Secret** บน Cloudflare Worker เรียบร้อยแล้ว / Verify `CF_TURN_TOKEN` (or `CUSTOM_TURN_*`) is configured as an encrypted **Secret** in Cloudflare Worker settings.

---

## Project Structure & Tech Stack / โครงสร้างโปรเจกต์และเทคโนโลยีที่ใช้

```text
rustdesk-web-touch/
├── src/                        # React 19 + TypeScript + Vite Web Client (Touch UX, WebRTC, WebCodecs)
│   ├── components/             # ConnectionHub, RemoteSession, TouchSurface, FloatingDock, Keyboards, FileTransferModal, TelemetryHud
│   ├── core/                   # WebRTC P2P/TURN engine, Annex-B WebCodecs decoder, chunked File/Clipboard protocols
│   ├── i18n/messages.ts        # ISO/IEC 25010 & ISO 9241-110 centralized Thai/English microcopy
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

**Tech Stack / เทคโนโลยีหลัก:** TypeScript, React 19, Vite, WebRTC, WebCodecs, Cloudflare Pages, Cloudflare Workers & Durable Objects, Python 3.12, `aiortc`, `PyAV` (`libx264`/Opus), `dxcam` (DXGI), `PyAudioWPatch` (WASAPI), pure Win32 `ctypes`, PyInstaller.
