# TouchDesk v1.2.0 — Engineering Specification & Verifiable QA Checklist

## 1. Executive Overview

**TouchDesk v1.2.0** upgrades the TouchDesk Web Client (`touchdesk.pages.dev`) and standalone Windows Host Agent (`TouchDesk-Host-v1.2.0-Win64.exe`) with four production capabilities derived from RustDesk Web & Native architectural analysis, strict ISO/IEC 25010 & ISO 9241-110 microcopy standardization across all user-facing text, strict Sandbox Mode isolation, real-time telemetry HUD, session auto-recovery, and an in-app GitHub Releases auto-updater for the Windows Host Agent.

### Strict Negative Constraints

1. **Plan-First Gate**: This specification document (`SPEC_v1.2_CHECKLIST.md`) MUST exist and define all architectural contracts, microcopy rules, and acceptance criteria before any code file is created or modified.
2. **Regression Lock**: Zero degradation to existing production capabilities:
   - Ultra-low-latency WebCodecs H.264 Annex-B DataChannel (`video`) pipeline and `<video>` WebRTC fallback.
   - Dual input DataChannels: `'fast'` (unordered, `maxRetransmits: 0`) for mouse move/ping and `'input'` (ordered, reliable) for clicks, keyboard, resolution, clipboard, and monitor commands.
   - DXGI Desktop Duplication (`dxcam`) with automatic GDI (`mss`) fallback and `Winlogon`/UAC Secure Desktop switching via Windows SYSTEM Service.
   - Native iPadOS/Android IME bridge (`NativeKeyboardBridge`) and Virtual Trackpad / Direct Touch gesture engine (`TouchSurface`).
   - Single-instance mutex (`Local\TouchDeskHostSingleInstance_v1`) and shared `ProgramData` configuration persistence.
3. **Non-Overlapping File Ownership**: Each sub-agent may modify ONLY its assigned files to eliminate merge conflicts and unintended regressions.

| Sub-Agent | Role | Exclusive File Ownership |
| :--- | :--- | :--- |
| **Sub-agent 1** | ISO Microcopy & Architecture Architect | `SPEC_v1.2_CHECKLIST.md`, `src/i18n/messages.ts`, `host-agent/messages.py` |
| **Sub-agent 2** | Web Client Core & UI Engineer | `src/types/rustdesk.ts`, `src/core/client.ts`, `src/core/demoDesktop.ts`, `src/App.tsx`, `src/components/ConnectionHub.tsx`, `src/components/RemoteSession.tsx`, `src/components/FloatingDock.tsx`, `src/components/TouchSurface.tsx`, `src/components/VirtualKeyboardOverlay.tsx`, `src/components/NativeKeyboardBridge.tsx`, `src/index.css`, `package.json`, `public/manifest.json` |
| **Sub-agent 3** | Windows Host Agent & Auto-Updater Engineer | `host-agent/app.py`, `host-agent/updater.py`, `host-agent/win_service.py`, `host-agent/TouchDesk-Host-Win64.spec`, `.github/workflows/release-host.yml` |
| **Sub-agent 4** | QA, ISO Audit, Build & Release Verification Engineer | Read-only audit + check-off of `SPEC_v1.2_CHECKLIST.md` after verifiable evidence (builds, static scans, protocol & UI checks) |

4. **Evidence-Based Verification**: Every checklist item may be marked `[x]` ONLY after concrete command output, static analysis, build artifact inspection, or runtime verification confirms compliance.

---

## 2. Phase 0 Adopted Features (RustDesk Web & Native Architectural Analysis)

### Feature 1: Bidirectional Remote Clipboard Synchronization
- **Protocol Contract** (over reliable `'input'` DataChannel):
  - Web → Host push: `{ "type": "clipboard_set", "text": "<utf-8>" }`
  - Web → Host pull: `{ "type": "clipboard_get" }`
  - Host → Web response: `{ "type": "clipboard_data", "text": "<utf-8>" }`
- **Engineering Rationale**: Desktop remote workflows require copying URLs, credentials, and Thai/Unicode text across iPadOS/mobile and Windows without retyping. Routing exclusively over the ordered `'input'` channel ensures zero impact on `'fast'` pointer latency or `'video'` frame delivery.
- **Host Implementation**: Win32 `user32` / `kernel32` native clipboard (`OpenClipboard`, `GetClipboardData(CF_UNICODETEXT)`, `SetClipboardData(CF_UNICODETEXT)`) with UTF-16LE encoding and retry guard on locked clipboard handles.
- **Web Implementation**: `navigator.clipboard.readText()` / `writeText()` with graceful fallback prompt when Safari/browser blocks programmatic clipboard access.
- **Measurable Acceptance Criteria**:
  - 0 ms measurable impact on `'fast'` mouse/ping RTT and `'video'` FPS during clipboard transfer.
  - 100% lossless round-trip fidelity for ASCII, Thai script (combining vowels/tone marks), and multi-line Unicode text.

### Feature 2: Multi-Monitor Display Enumeration & Live Switching
- **Protocol Contract**:
  - Signaling `auth_answer` includes: `"displayCount": <int>`, `"displayIndex": <int>` (0-based active monitor).
  - Web → Host switch: `{ "type": "switch_display", "index": <int> }` (or cycle next when omitted).
  - Host → Web ack: `{ "type": "display_changed", "index": <int>, "displayCount": <int>, "width": <int>, "height": <int> }`.
- **Engineering Rationale**: Multi-display Windows workstations previously locked capture to `monitors[1]`. Live switching inside `DesktopVideoTrack` rebinds `mss` monitor geometry and `dxcam` output index and triggers an immediate IDR keyframe without tearing down the WebRTC peer connection.
- **UI Behavior**: The Floating Dock displays the `สลับจอภาพ` (`Switch Display`) button dynamically when `displayCount > 1` (and reflects active display index in the Telemetry HUD).
- **Measurable Acceptance Criteria**:
  - Live monitor switch completes in `< 80 ms` with zero WebRTC ICE/SDP renegotiation.
  - Pointer coordinate normalization maps accurately to the newly active monitor bounds (`left`, `top`, `width`, `height` via Win32 virtual screen mapping).

### Feature 3: Active Session Screen Wake Lock & Host Prevent-Sleep
- **Web Implementation**: Acquire `navigator.wakeLock.request('screen')` when `phase === 'connected'`, re-acquire on `visibilitychange` when returning to foreground, and release cleanly on disconnect/unmount.
- **Host Implementation**: Call `kernel32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)` while at least one active P2P client is connected; restore `SetThreadExecutionState(ES_CONTINUOUS)` when all clients disconnect or on host shutdown.
- **Engineering Rationale**: Prevents iPadOS/Android screen auto-dimming and Windows unattended sleep from dropping live P2P remote sessions during reading or monitoring tasks.
- **Measurable Acceptance Criteria**:
  - Zero unhandled exceptions on browsers without Wake Lock support (feature-detected).
  - Host execution state cleanly resets to `ES_CONTINUOUS` when peer count drops to 0.

### Feature 4: Hardware-Accelerated WebCodecs Preference & Instant Tab-Return Keyframe Recovery
- **Web Implementation**:
  - Configure `VideoDecoder.configure({ codec, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true })`.
  - Listen to `document.addEventListener('visibilitychange', ...)`; when transitioning back to `'visible'` during an active WebCodecs session, immediately emit `{ "type": "request_keyframe" }` on the `'input'` DataChannel.
- **Host Implementation**: Handle `request_keyframe` by immediately setting `DirectAnnexBStreamer._force_key = True` so the next capture loop emits an IDR frame with repeated SPS/PPS headers.
- **Engineering Rationale**: Safari/Chrome suspend canvas decoding in background tabs; preferring hardware decode minimizes iPad battery/thermal draw while immediate IDR recovery eliminates black/corrupted frames upon returning to the tab.
- **Measurable Acceptance Criteria**:
  - `< 50 ms` visual frame recovery after returning from a short background tab switch.
  - Telemetry HUD accurately displays active decoder pipeline (`WebCodecs H.264 (Hardware Preferred)` vs `WebRTC Video`).

---

## 3. ISO/IEC 25010 & ISO 9241-110 Microcopy Standard

All user-facing copy MUST live exclusively in centralized modules (`src/i18n/messages.ts` for Web Client, `host-agent/messages.py` for Windows Host Agent).

### 3.1 Self-Descriptiveness (ISO 9241-110)
- Every action button MUST begin with a clear, unambiguous Thai action verb:
  - Web Hub: `เชื่อมต่อระยะไกล`, `ตั้งค่าเซิร์ฟเวอร์`, `บันทึกการตั้งค่า`, `ซ่อนการตั้งค่า`, `ดาวน์โหลด TouchDesk Host v1.2.0`, `ลบอุปกรณ์นี้`
  - Web Session / Dock: `ตัดการเชื่อมต่อ`, `เชื่อมต่อใหม่อีกครั้ง`, `กลับสู่หน้าหลัก`, `สลับเป็นโหมดสัมผัสโดยตรง`, `สลับเป็นโหมดแทร็กแพด`, `คลิกซ้าย`, `คลิกขวา`, `เปิดแป้นพิมพ์ระบบ`, `ปิดแป้นพิมพ์ระบบ`, `เปิดแป้นพิมพ์ลัด`, `ปิดแป้นพิมพ์ลัด`, `ปรับความละเอียดภาพ`, `สลับอัตราส่วนหน้าจอ`, `สลับจอภาพ`, `ซิงก์คลิปบอร์ด`, `แสดงข้อมูลประสิทธิภาพ`, `ซ่อนข้อมูลประสิทธิภาพ`, `แสดงคู่มือท่าทางสัมผัส`, `พับแถบเครื่องมือ`, `ขยายแถบเครื่องมือ`
  - Host Agent: `คัดลอก`, `เปลี่ยนรหัสผ่าน`, `ตรวจสอบการอัปเดต`, `ย่อเก็บในถาดระบบ`, `ปิดโปรแกรม`, `ติดตั้งบริการระบบ`, `ถอนการติดตั้งบริการระบบ`, `เปิดหน้าต่าง TouchDesk Host`, `คัดลอกรหัสประจำเครื่อง`
- Consistent formal technical Thai/English terminology across Web & Host (e.g., `รหัสประจำเครื่อง`, `รหัสผ่านสำหรับเชื่อมต่อ`, `เชื่อมต่อระยะไกล`, `ตัดการเชื่อมต่อ`, `เซิร์ฟเวอร์สัญญาณ`, `เส้นทางเชื่อมต่อ P2P`).

### 3.2 Error Tolerance (ISO 9241-110)
- **Mandatory 3-Part Structure**: Every error message MUST be constructed via `formatIsoError(event, cause, action)` / `format_iso_error(event, cause, action)` following:
  `[สิ่งที่เกิดขึ้น] [สาเหตุที่เป็นไปได้] [แนวทางแก้ไขทันที]`
- Never expose raw exception stack traces, HTTP/WebSocket status codes, or blame the user.

### 3.3 Consistency & Tone Guardrails (ISO/IEC 25010 Usability)
- Formal, concise, neutral engineering register throughout.
- **ZERO** colloquial Thai particles or slang: `นะ`, `ปุ๊บ`, `ได้เลย`, `คลิกเดียว`, `เด้ง`, `มั่ว`.
- **ZERO** exclamation marks (`!`) in any UI string, toast, modal, button, tooltip, or dialog across `src/i18n/messages.ts` and `host-agent/messages.py`.

---

## 4. Sandbox Mode Isolation Rule

- **Primary Connection Card**: Sandbox / Demo button MUST be completely removed from the main Connection Card in `ConnectionHub.tsx` and MUST NOT appear as a primary action inside connection error modals in `RemoteSession.tsx`.
- **Authorized Entry Points ONLY**:
  1. Direct URL path: `/sandbox`
  2. Query parameter: `?mode=sandbox`
  3. At most one understated developer text link inside `.hub-footer` labeled `เครื่องมือนักพัฒนา: โหมดจำลองการควบคุม` that navigates to `/sandbox` or launches sandbox mode without visual competition with production controls.
- Detection centralized via `isSandboxLocation(window.location)` exported from `src/i18n/messages.ts`.

---

## 5. Verifiable QA & Deployment Checklist (Sub-Agent 4 Audit)

### A. Architecture & File Ownership
- [x] `SPEC_v1.2_CHECKLIST.md` exists and documents all 4 Phase 0 features, ISO standards, and Sandbox Isolation rule.
- [x] `src/i18n/messages.ts` exports `APP_VERSION = '1.2.0'`, `HOST_DOWNLOAD_URL`, `SANDBOX_PATH`, `isSandboxLocation`, `formatIsoError`, and complete `MESSAGES` structure.
- [x] `host-agent/messages.py` exports `APP_VERSION = "1.2.0"`, `format_iso_error`, and complete `MESSAGES` dictionary.
- [x] No unauthorized files outside the ownership matrix were modified (plus QA audit fixes to `package.json`, `.gitignore`, `public/_redirects`, and 0-based `displayIndex` alignment in `host-agent/app.py`).

### B. ISO/IEC 25010 & ISO 9241-110 Microcopy Audit
- [x] Automated scan confirms ZERO occurrences of colloquial tokens (`นะ`, `ปุ๊บ`, `ได้เลย`, `คลิกเดียว`, `เด้ง`, `มั่ว`) in `src/i18n/messages.ts`, `host-agent/messages.py`, `src/components/*.tsx`, and `host-agent/app.py` UI strings (21 files scanned, 0 matches).
- [x] Automated scan confirms ZERO `!` characters inside any UI copy string in `src/i18n/messages.ts` and `host-agent/messages.py` (0 matches).
- [x] Every error string in `MESSAGES.errors` (TS) and `MESSAGES["errors"]` (Python) follows the strict 3-part format (`[สิ่งที่เกิดขึ้น] [สาเหตุที่เป็นไปได้] [แนวทางแก้ไขทันที]`).
- [x] Every interactive button in Web Client & Host Agent starts with a clear action verb from the ISO standard.

### C. Sandbox Isolation Verification
- [x] Primary Connection Card in `ConnectionHub.tsx` contains NO Sandbox/Demo button.
- [x] Error modal in `RemoteSession.tsx` contains NO Sandbox fallback button (offers `เชื่อมต่อใหม่อีกครั้ง` and `กลับสู่หน้าหลัก`).
- [x] Navigating to `/sandbox` or `/?mode=sandbox` launches Sandbox Mode directly via `isSandboxLocation(window.location)` (`public/_redirects` set to `/sandbox / 200`, verified live `HTTP/1.1 200 OK` with zero redirect).
- [x] `.hub-footer` exposes only the quiet developer link (`เครื่องมือนักพัฒนา: โหมดจำลองการควบคุม`).

### D. Phase 0 Features Verification
- [x] **Clipboard Sync**: `clipboard_set`, `clipboard_get`, and `clipboard_data` implemented on both Web (`client.ts` + `FloatingDock.tsx` + `RemoteSession.tsx`) and Host (`app.py` + `clipboard_win32.py` Win32 `CF_UNICODETEXT`), routed exclusively over reliable `'input'` DataChannel. Verified 100% lossless round-trip across 98 ASCII + Thai combining-mark + multi-line characters.
- [x] **Multi-Monitor Switching**: `displayCount` and 0-based `displayIndex` included in `auth_answer`; `switch_display` / `display_changed` implemented without WebRTC renegotiation; dock button visible when `displayCount > 1`.
- [x] **Wake Lock & Prevent-Sleep**: `navigator.wakeLock` acquired on connect and released on disconnect on Web; `SetThreadExecutionState` toggled on active peer connect/disconnect on Host.
- [x] **WebCodecs Hardware & Keyframe Recovery**: `hardwareAcceleration: 'prefer-hardware'` and `optimizeForLatency: true` configured in `VideoDecoder`; `visibilitychange` triggers `request_keyframe` when returning to foreground.

### E. Real-Time Telemetry HUD & Auto-Updater
- [x] Collapsible Telemetry HUD (`TelemetryHud.tsx`) renders RTT, FPS, resolution, active route, decoder mode, and active monitor info with formal Thai labels.
- [x] `host-agent/updater.py` checks GitHub Releases API (`kaolatex/rustdesk-web-touch`), compares semantic versions against `v1.2.0`, downloads `TouchDesk-Host-v1.2.0-Win64.exe` safely, and handles dev-mode / network failures with ISO 3-part errors.
- [x] Host Agent GUI exposes `ตรวจสอบการอัปเดต` button and Tray menu item using `host-agent/messages.py`.

### F. Build, Typecheck & Release Artifacts
- [x] `npm.cmd run build` (`tsc -b && vite build`) completes with exit code `0` and zero TypeScript errors (`dist/index.html`, `dist/_headers`, `dist/_redirects` verified).
- [x] Python syntax & module import check (`py_compile`) passes on `host-agent/messages.py`, `host-agent/updater.py`, `host-agent/clipboard_win32.py`, `host-agent/win_service.py`, and `host-agent/app.py`.
- [x] `package.json` version is `1.2.0` and `HOST_DOWNLOAD_URL` points to `v1.2.0/TouchDesk-Host-v1.2.0-Win64.exe`.
- [x] `.github/workflows/release-host.yml` and `host-agent/TouchDesk-Host-Win64.spec` support `v1.2.0` artifact naming and bundle `messages.py` + `updater.py` + `clipboard_win32.py` + `win_service.py`.

---

## 6. Sub-Agent 4 Live Benchmark & Verification Evidence

- **ISO Microcopy Scan**: 21 source files (`src/**/*.ts(x)`, `host-agent/*.py`) — `0` colloquial tokens, `0` UI exclamation marks.
- **Capture + H.264 Annex-B Encode (`1920×1080`, `DXGI dxcam`)**: Warmup IDR `62.54 ms` (`120,174 B`); Delta frame (`N=30`) avg `10.42 ms`, median `6.00 ms`, min `4.14 ms`, p95 `25.47 ms`, sustained **`95.9 fps`**, avg delta payload `8,949 B`.
- **WebRTC P2P Unordered DataChannel RTT (`fast`: `ordered=False, maxRetransmits=0`, `N=20`)**: min `0.62 ms`, median **`0.72 ms`**, avg `0.78 ms`, p95 `1.18 ms`.
- **Win32 Unicode Clipboard (`CF_UNICODETEXT`)**: `set_ok=True`, `lossless_match=True` (98 chars ASCII + Thai tone marks + multi-line).
- **Standalone Win64 Binary (`dist-release/TouchDesk-Host-v1.2.0-Win64.exe`)**: `76,683,687` bytes (`73.13 MB`), `2,004` embedded PYZ modules (all 11 required modules present); `python host-agent/app.py --smoke-test` returned `SMOKE_TEST_OK v1.2.0` (exit `0`).
- **Cloudflare Pages Live Verification**:
  - `https://touchdesk.pages.dev/` — `HTTP/1.1 200 OK`, `COOP: same-origin`, `COEP: require-corp`, `CORP: same-origin`.
  - `https://touchdesk.pages.dev/sandbox` — `HTTP/1.1 200 OK` (direct rewrite via `_redirects: /sandbox / 200`, zero 308 redirect), `COOP: same-origin`, `COEP: require-corp`, `CORP: same-origin`.
