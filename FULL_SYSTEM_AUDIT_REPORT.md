# TouchDesk — Full-Power Adversarial System Audit Report

- **Audit Date:** 2026-12-13
- **Audited Commit:** `74f1501` (`main` / tag `v1.2.2` backend, `v1.2.1` Web Client UI)
- **Audit Mode:** Strictly Read-Only Adversarial Audit & Live Proof-of-Failure Probes (Zero production code modified)
- **Core Question Answered:** *"หากนำ TouchDesk ไปใช้งานจริงในทุกสถานการณ์ของโลกความจริง (โดยเฉพาะการทิ้งเครื่อง Windows ไว้ต่างจังหวัดแล้วคุมจาก iPad/มือถือภายนอก) ระบบจะพัง ค้าง หลุด รั่ว หรือใช้งานไม่ได้ในสถานการณ์ไหนบ้าง?"*

---

## 1. Skills, Frameworks & Audit Methods Used

| Method / Framework | Purpose in This Audit | Scope Applied |
| :--- | :--- | :--- |
| **Multi-Agent Adversarial Swarm (5 Read-Only Sub-agents)** | แยกมุมมองการเจาะระบบแบบขนาน โดยปิดสิทธิ์เขียนไฟล์ (`EnableWriteTools: false`) 100% เพื่อป้องกันการแก้ไขโค้ดโดยไม่ได้รับอนุมัติ | `src/`, `signaling-worker/`, `host-agent/`, `host-bridge/`, `.github/` |
| **Threat Modeling & Red-Team Attack Surface Analysis** | จำลองผู้โจมตีภายนอก (Unauthenticated Internet Attacker) และภายในเครื่อง (Local Standard User -> `LocalSystem` LPE) | Signaling Worker, Auth/Crypto, `ProgramData` ACLs, Auto-Updater, File Transfer |
| **Chaos & State-Machine Failure Analysis** | ไล่สถานะจริงของ WebRTC, ICE/TURN, WebSocket Watchdog, และ Multi-Client Race Conditions ภายใต้เน็ตมือถือ 4G/5G CGNAT และการสลับเครือข่าย | `signaling-worker/src/index.js`, `src/core/client.ts`, `RemoteSession.tsx`, `host-agent/app.py` |
| **Windows Internals & Lifecycle Audit** | ตรวจพฤติกรรม Session 0, `Winlogon`/UAC, DXGI/GDI Handle Lifecycle, PyInstaller `--onefile`, และ `cmd.exe` Self-Replace | `host-agent/*.py`, `win_service.py`, `updater.py`, `privacy_curtain.py` |
| **iPadOS Safari / WebKit Runtime Stress Analysis** | ตรวจข้อจำกัดเฉพาะของ Safari/WebKit (WebCodecs VideoToolbox, Autoplay, Thai IME `compositionend`, `touchcancel`, SCTP `maxMessageSize`, Jetsam OOM) | `src/core/client.ts`, `TouchSurface.tsx`, `NativeKeyboardBridge.tsx`, `RemoteSession.tsx`, `FileTransferModal.tsx` |
| **Live Read-Only Reproduction Probes (Phase 2)** | รันทดสอบจริงบนเครื่อง Windows เป้าหมายเพื่อยืนยันบั๊ก P0 ด้วย Exit Code / Output จริง (ไม่เดา) | `cmd.exe` batch probe, `icacls`, `aiortc.rtcicetransport` inspection, `SecurityManager` & `FileTransferSession` in-memory probes |

> **Marketplace Skill Discovery Note:** ค้นหา Skill เสริมใน Marketplace (`security audit`, `qa testing`, `code review`) แล้วไม่พบรายการติดตั้งเพิ่มเติม จึงใช้ระเบียบวิธีวิศวกรรมแบบ Evidence-Based Adversarial Swarm + Live Probes แทน

---

## 2. Unusable / Failure Scenarios Map (ตารางสถานการณ์ที่ยังใช้งานจริงไม่ได้ หรือพังง่าย)

| # | สถานการณ์จริงที่เกิดขึ้น | อาการที่ผู้ใช้จะเจอ | ประเภท | แนวทางรับมือ / แก้ไข |
| :-: | :--- | :--- | :--- | :--- |
| 1 | **คุมจากเน็ตมือถือ 4G/5G (AIS/True/DTAC) เข้าเน็ตบ้าน (CGNAT)** | เชื่อมไม่ติดเลย 100% (STUN อย่างเดียวทะลุ Symmetric NAT ไม่ได้) แม้กดปุ่ม "เชื่อมต่อผ่าน TURN Relay" ก็จะค้าง 15 วิแล้วพัง | `[Hard Limitation]` (Infra ยังไม่ตั้ง TURN) + `[Fixable Bug]` (`aiortc` ตัด TCP/TLS TURN ทิ้ง & Host เมิน `forceRelay`) | ต้องตั้งค่า TURN จริง (`CF_TURN_TOKEN` / `CUSTOM_TURN_*`) + แก้ Host ให้รองรับ `forceRelay` และเลือก `turns:`/`transport=tcp` เมื่อ UDP ถูกบล็อก |
| 2 | **กดอัปเดตโปรแกรม Host (`ตรวจสอบการอัปเดต`) ขณะติดตั้ง Service อยู่** | สคริปต์ `.bat` พังทันที (`10 was unexpected at this time`, `BAT_EXIT=255`) หลังปิดตัวเก่าไปแล้ว ทำให้ **เครื่องปลายทางออฟไลน์ถาวร (Brick)** จนกว่าจะมีคนเดินไปเปิดหน้าเครื่อง | `[Fixable Bug]` | แก้สคริปต์อัปเดตใน `updater.py` (ย้าย label ออกจาก `if (...)`, ใช้ PowerShell/Wait-Service, ทำ `.bak` rollback และตรวจ SHA-256) |
| 3 | **ส่งรูปภาพแคปหน้าจอ iPad ผ่าน Clipboard (`ส่งรูปภาพ`)** | รูปแคปหน้าจอ iPad ขนาด 1.5–10 MB ถูกส่งเป็น JSON ก้อนเดียวเกินลิมิต WebRTC SCTP (64–256 KB) ทำให้ **`dc` (`input` DataChannel) ปิดตัวลง เมาส์และคีย์บอร์ดพังทั้งเซสชัน** | `[Fixable Bug]` | แบ่งส่ง Image Clipboard เป็น Chunk (`<= 32 KB`) ผ่าน `file` DataChannel หรือย่อขนาด/JPEG ก่อนส่ง |
| 4 | **ทิ้งเครื่องไว้ต่างจังหวัดแล้วจอมอนิเตอร์ดับ / ถอดสายจอ / กด `Win+L` / เจอ UAC** | หน้าจอค้างเฟรมเดิมหรือจอดำถาวร (เพราะ `dx_cam.grab()` ไม่ recreate เมื่อ `DXGI_ERROR_ACCESS_LOST` และ `np.reshape` crash ด้วย `ValueError` เมื่อความละเอียดเปลี่ยน) | `[Fixable Bug]` + `[Hard Limitation]` (ถ้าไม่มีจอ/Dummy Plug เลย DXGI จับภาพไม่ได้) | แก้ `DesktopVideoTrack` ให้ recreate `dxcam` อัตโนมัติ, ใช้ `raw.height, raw.width` แทนค่าแคช, และแนะนำเสียบ **HDMI Dummy Plug** (~100 บาท) ถ้าจะถอดจอจริง |
| 5 | **เปิดเครื่องใหม่ (Cold Boot) ก่อนล็อกอิน Windows** | `TouchDeskHostBoot` (`--boot`) กับ `TouchDeskService` แข่งกันสตาร์ท Spawn Worker 2 ตัวพร้อมกัน → เกิด **Kick-War เตะกันหลุดทุก 1 วินาที** หรือรันค้างใน Session 0 ที่คุมหน้าจอไม่ได้ | `[Fixable Bug]` | ใช้ `Global\` Named Mutex + ให้ `--boot` รอเช็ก `START_PENDING` แทนการ Spawn Worker ใน Session 0 |
| 6 | **เดินออกจาก Wi-Fi ไป 4G กลางเซสชัน** | มือถือใช้เวลาสลับเครือข่าย 5–12 วินาที แต่เว็บลองต่อใหม่ 3 ครั้งห่างกันแค่ 1.2 วินาที (หมดโควตาใน **3.7 วินาที**) แล้วค้างที่หน้า Error Modal ไม่ยอมต่อเองเมื่อ 4G มาแล้ว | `[Fixable Bug]` | ใช้ Exponential Backoff (เช่น 1s, 2s, 4s, 8s, 15s) + เพิ่ม `window.addEventListener('online')` |
| 7 | **พิมพ์ภาษาไทย / กด Backspace บนคีย์บอร์ด iPadOS Safari** | กด Backspace บน `<input>` ว่างๆ ลบตัวอักษรไม่ได้ และบางจังหวะ `compositionend` + `input` ยิงซ้ำทำให้ **ตัวอักษรภาษาไทยเบิ้ล** | `[Fixable Bug]` | ใช้ Zero-Width/Space Sentinel + ดัก `beforeinput` (`deleteContentBackward`) และกัน Duplicate ระหว่าง `compositionend`/`input` |
| 8 | **ใช้คีย์บอร์ดจริง (iPad Magic Keyboard / Bluetooth / คอม)** | `RemoteSession.tsx` ดักแค่ `keydown` ไม่ส่ง `keyup` และ Host เมิน `modifiers` → ปุ่มค้างลง (Stuck Key) และคีย์ลัด `Ctrl+C` พัง | `[Fixable Bug]` | เพิ่ม `keyup` listener + `e.preventDefault()` และให้ Host ประมวลผล `modifiers` |
| 9 | **แตะ 2 นิ้วในโหมด Direct Touch หรือโดน iOS `touchcancel`** | เมาส์ซ้ายฝั่ง Windows **ค้างกดลงตลอดเวลา** (ลากคลุมดำ/ลากหน้าต่างมั่ว) หรือยิง Phantom Click | `[Fixable Bug]` | แยก `onTouchCancel` ออกจาก `handleTouchEnd` และสั่ง `up` ทุกครั้งเมื่อเปลี่ยนโหมดหรือยกเลิกสัมผัส |
| 10 | **ดาวน์โหลดไฟล์ขนาดใหญ่ (>150–500 MB) บน iPadOS Safari** | สะสม Chunk ทั้งหมดใน RAM (`Uint8Array[]`) จน **แท็บ Safari เด้งปิด (Jetsam OOM)** และถ้าผู้ใช้กดยืนยัน Download ช้ากว่า 10 วิ Blob URL จะถูก `revokeObjectURL` ทิ้งก่อน | `[Hard Limitation]` (Safari RAM/Blob) + `[Fixable Bug]` (Revoke 10 วิเร็วเกินไป) | จำกัดขนาดเตือนบน Mobile / ยืดเวลา Revoke เป็น 5 นาที + แสดงปุ่มกดบันทึกซ้ำ |
| 11 | **เปิด Privacy Curtain ในโหมด GUI หรือกด `Ctrl+Alt+P` เพื่อปิด** | โหมด GUI สร้าง `tk.Tk()` ที่ 2 บน Background Thread (เสี่ยง Crash/Segfault) และ `Ctrl+Alt+P` กดปิดไม่ได้เมื่อโฟกัสหลุดไปแอปอื่น; `Ctrl+Alt+Del` ทะลุจอดำเสมอ | `[Fixable Bug]` (Tk thread / Global Hotkey) + `[Hard Limitation]` (`Winlogon` ทะลุ `WDA_EXCLUDEFROMCAPTURE`) | สร้าง Overlay ด้วย Win32 API ล้วน (`CreateWindowExW`) + `RegisterHotKey` แทน Tk thread ที่ 2 |
| 12 | **เปิด Wake-on-LAN เมื่อที่บ้านมีคอมเปิดอยู่เครื่องเดียว** | WoL ล้มเหลวเสมอ (`no_lan_peers`) เพราะไม่มี Host เครื่องที่ 2 ใน LAN เดียวกันช่วยยิง Magic Packet (และบน IPv6 / IPv4 CGNAT hash ไม่ตรงกัน) | `[Hard Limitation]` (ต้องมีอุปกรณ์ช่วยใน LAN เช่น Router/Pi/PC อีกเครื่อง) + `[Fixable Bug]` (IPv6 `/64` + Virtual NIC) | แจ้งสาเหตุ `no_lan_peers` ชัดเจนใน UI + แก้ bind physical NIC + ใช้ BIOS AC Power Recovery เป็นตัวสำรอง |
| 13 | **ผู้โจมตีรู้เลข 9 หลัก (Device ID) จากภายนอก** | ใครก็ได้เปิด `?role=host` **เตะเครื่องจริงออกและสวมรอย (Room Hijack)**, ยิง `/api/ice` ขโมย TURN Token ฟรี, และวน `clientDeviceId` ข้าม Rate Limiter เพื่อเดารหัสผ่านได้ไม่จำกัด | `[Fixable Bug]` | เพิ่ม Host Registration Secret / Ed25519 Keypair, ปิด `/api/ice` สาธารณะ, และทำ Rate Limit ระดับ Room + Worker IP Hash |
| 14 | **ส่ง `Ctrl+Alt+Del` จากหน้าเว็บ** | `SendSAS(False)` เงียบไม่เกิดอะไรขึ้นบน Windows ค่าเริ่มต้น (เพราะยังไม่ได้ตั้ง Registry `SoftwareSASGeneration`) | `[Fixable Bug]` | ให้ `install_service()` ตั้งค่า `HKLM\...\Policies\System\SoftwareSASGeneration = 1` |
| 15 | **โน้ตบุ๊กพับฝา หรือ Windows 11 Modern Standby (S0ix)** | `SetThreadExecutionState` ไม่สามารถกันเครื่องหลับเมื่อพับฝา (หาก OS ตั้ง Lid Close = Sleep) | `[Hard Limitation]` (OS Power Policy) | ตั้งค่า Windows Power Options (`Lid Close = Do Nothing`, `Standby AC = Never`) ก่อนออกต่างจังหวัด |

---

## 3. Verified Defect Ledger (บัญชีจุดบกพร่องที่ยืนยันแล้วด้วยหลักฐานจริง)

### P0 — Showstoppers (ใช้งานจริงไม่ได้ / พังถาวร / ช่องโหว่ความปลอดภัยขั้นวิกฤต)

| ID | หมวด | จุดที่พบ (`ไฟล์:บรรทัด`) | สาเหตุรากเหง้า (Root Cause) & หลักฐานการตรวจพบ | ประเภท |
| :--- | :--- | :--- | :--- | :--- |
| **P0-01** | Updater / Lifecycle | `host-agent/updater.py:135-149`, `159-186` | สคริปต์ `.bat` วาง `:retry_svc_copy` และ `%svctries%` ใน `if exist (...)` โดยไม่มี `EnableDelayedExpansion` — **Live Probe 1 ยืนยัน:** `cmd.exe` พังทันทีด้วย `10 was unexpected at this time.` (`BAT_EXIT=255`) ก่อนถึงคำสั่ง `sc start` และ `start ""` ทำให้เครื่องปลายทางดับถาวรหลังอัปเดต | `[Fixable Bug]` |
| **P0-02** | Security (Signaling) | `signaling-worker/src/index.js:420-466`, `585-592` | `?role=host` ไม่มีการยืนยันตัวตน ใครก็ได้เชื่อมเข้ามาเตะ Host จริงออก (`oldHost.close(1000)`), ดักรับ `auth_offer` (`passwordHash`, `clientDeviceId`), และสวมรอยเป็น Host (Active MitM) | `[Fixable Bug]` |
| **P0-03** | Security (Signaling) | `signaling-worker/src/index.js:20-24`, `92-149`, `684-693` | `GET /api/ice` เปิดสาธารณะ (`CORS: *`, ไม่มี Auth/Rate-Limit) ทำให้บุคคลภายนอกดึง 24-hour Cloudflare Calls TURN credentials ไปใช้งานฟรีจนโควตาหมดได้ | `[Fixable Bug]` |
| **P0-04** | Security (Auth) | `host-agent/app.py:1329`, `host-agent/security_manager.py:125-149`, `170-180` | Rate Limiter ผูกกับ `clientDeviceId` ที่ฝั่ง Client ส่งมาเอง — **Live Probe 4 ยืนยัน:** ยิงรหัสผิด 10 ครั้งโดยสลับ `clientDeviceId` ผลคือ `rate_limited_count: 0`, `tracked_keys: 10` (บายพาส 100% + Dict โตไม่จำกัด) | `[Fixable Bug]` |
| **P0-05** | Security (Host `SYSTEM`) | `host-agent/file_transfer.py:54-82`, `197`, `261-262`, `341` | `FileTransferSession` รันด้วยสิทธิ์ `LocalSystem` โดยไม่บังคับตรวจสอบ Path Containment — **Live Probe 5 ยืนยัน:** `_handle_list('C:\Windows\System32\drivers\etc')` คืนรายการไฟล์ 5 รายการโดยไม่บล็อก สามารถอ่าน/เขียนทับไฟล์ระบบได้ทั้งเครื่อง | `[Fixable Bug]` |
| **P0-06** | Security (Local LPE) | `host-agent/win_service.py:24-25`, `118-143`, `195-245`, `security_manager.py:260-270` | `C:\ProgramData\RustDeskWebTouch\` ใช้ ACL เริ่มต้น — **Live Probe 2 ยืนยัน:** `icacls` แสดง `BUILTIN\Users:(I)(OI)(CI)(RX)` และ `(WD,AD,WEA,WA)` ทำให้ผู้ใช้ทั่วไปอ่านรหัสผ่านใน `config.json`, ปลอม `ipc_approval.json`, หรือสลับ `TouchDesk-Host.exe` เพื่อยกระดับสิทธิ์เป็น `SYSTEM` ได้ | `[Fixable Bug]` |
| **P0-07** | Security (Supply Chain) | `host-agent/updater.py:34-59`, `116-127`, `187` | Auto-Updater ตรวจแค่ขนาดไฟล์ `>= 5 MB` ไม่ตรวจ SHA-256/Signature, ไม่มี `.bak` rollback และเขียน `.bat` ด้วย `mbcs` (`errors="replace"`) ที่ทำพาร์ธภาษาไทยเพี้ยนเป็น `?` | `[Fixable Bug]` |
| **P0-08** | Network / TURN | `signaling-worker/wrangler.toml:13-33`, `host-agent/app.py:1039-1086`, `1402`, `src/core/client.ts:922` | 1) Live Worker ยังไม่ตั้ง TURN (`turnConfigured: false`) 2) Host เมิน `forceRelay` 3) **Live Probe 3 ยืนยัน:** `aiortc.rtcicetransport.connection_kwargs` รับได้แค่ `turn_server` ตัวเดียว (UDP 3478) และตัด TCP/TLS (`turns:`) ทิ้งหมด ทำให้พังบน Firewall ที่บล็อก UDP | `[Fixable Bug]` + `[Hard Limitation]` |
| **P0-09** | Boot / Daemon Race | `host-agent/app.py:1238`, `2571`, `2667-2691`, `win_service.py:75`, `172-190` | `TouchDeskHostBoot` (`--boot`, Session 0) รันแข่งกับ `TouchDeskService` (ช่วง `START_PENDING`) โดยไม่มี `Global\` Mutex → เกิด 2 Worker เตะกันหลุดทุก 1 วิ (Kick-War) หรือค้างใน Session 0 | `[Fixable Bug]` |
| **P0-10** | Windows Capture Crash | `host-agent/app.py:754-788`, `820-838` | `dx_cam.grab()` ไม่ recreate เมื่อ `DXGI_ERROR_ACCESS_LOST` (หลัง `Win+L`/จอดับ), ไม่เช็ก `ok` ของ `switch_to_input_desktop`, และ `np.frombuffer(bgra).reshape((src_h, src_w, 4))` โยน `ValueError` ที่ไม่ได้จับเมื่อความละเอียดเปลี่ยน | `[Fixable Bug]` |
| **P0-11** | DataChannel Crash | `src/core/client.ts:1481-1496`, `RemoteSession.tsx:59-88`, `763-799` | ส่ง Base64 PNG Image ทั้งก้อน (1.5–10 MB) ผ่าน `dc` (`input` DataChannel) โดยไม่แบ่ง Chunk เกิน SCTP `maxMessageSize` (64–256 KB) ทำให้ `input` DataChannel ขาด เมาส์/คีย์บอร์ดพังทั้งเซสชัน | `[Fixable Bug]` |
| **P0-12** | Network Handoff | `src/components/RemoteSession.tsx:37-38`, `225-253`, `src/core/client.ts:653-655`, `850` | สลับ Wi-Fi <-> 4G ใช้เวลา 5–12 วิ แต่ Client ลองต่อใหม่ 3 ครั้งห่าง 1.2 วิ (หมดใน 3.7 วิ) และไม่มี `window.addEventListener('online')` จึงหลุดค้าง Error Modal เกือบทุกครั้ง | `[Fixable Bug]` |
| **P0-13** | iPadOS Video / WebCodecs | `src/core/client.ts:625-635`, `1188-1241`, `TouchSurface.tsx:432-446` | ไม่เช็ก `VideoDecoder.isConfigSupported()`, ไม่มี fallback กลับ `<video>` เมื่อ VideoToolbox error (วนขอ Keyframe ไม่รู้จบ), และ React inline `style={{ display }}` + `width/height` ขัดกับ DOM ที่ `client.ts` แก้ตรงทำให้จอกระพริบดำ | `[Fixable Bug]` |
| **P0-14** | iPadOS Keyboard / Touch | `src/components/NativeKeyboardBridge.tsx:41-85`, `TouchSurface.tsx:212-250`, `318-368`, `417` | 1) iPadOS Backspace บน `<input>` ว่างถูกเมิน + `compositionend`/`input` ยิงซ้ำเบิ้ลภาษาไทย 2) Direct Touch แตะ 2 นิ้วหรือ `touchcancel` ทำให้เมาส์ซ้ายค้างลงถาวรและยิง Phantom Click | `[Fixable Bug]` |
| **P0-15** | iPadOS Audio & Reconnect Race | `src/components/RemoteSession.tsx:473-496`, `src/core/client.ts:598-610`, `787-800`, `843-932` | 1) `pageshow` + `visibilitychange` ยิงซ้อนกันเตะการเชื่อมต่อที่กำลังทำอยู่ทิ้ง + stale `pc.onconnectionstatechange` ฆ่า Connection ใหม่ 2) `<audio>.play()` นอก User Gesture ถูก Safari บล็อกเงียบๆ (UI ขึ้นเปิดเสียงแต่ไม่มีเสียง) | `[Fixable Bug]` |
| **P0-16** | Host Crash / Memory Leak | `host-agent/privacy_curtain.py:79-95`, `107-184`, `host-agent/app.py:932-977`, `1620-1623` | 1) `PrivacyCurtainManager` สร้าง `tk.Tk()` ตัวที่ 2 บน Background Thread (ผิดกฎ Tcl/Tk -> Crash ในโหมด GUI) และบล็อก asyncio 3 วิ 2) `DirectAnnexBStreamer` ทิ้ง `self._codec = None` โดยไม่ `.close()` ทำ Native `libx264` RAM/Thread รั่วเมื่อ Bitrate แกว่ง | `[Fixable Bug]` |
| **P0-17** | iPadOS File Download OOM | `src/core/client.ts:148`, `1026-1038`, `1098-1100` | ดาวน์โหลดไฟล์เก็บ Chunk ทั้งหมดใน RAM (`Uint8Array[]`) ทำให้แท็บ Safari เด้งปิดเมื่อโหลดไฟล์ใหญ่ (>150–500 MB) และ `revokeObjectURL` ใน 10 วินาทีเร็วเกินไปสำหรับ Dialog ยืนยันของ iPadOS | `[Hard Limitation]` + `[Fixable Bug]` |
| **P0-18** | Version / Legacy Skew | `src/i18n/messages.ts:11,14`, `package.json:4`, `host-bridge/webrtc_agent.py:416-429` | หน้าเว็บยังชี้ลิงก์ดาวน์โหลด `v1.2.1` (ขณะที่ Host/Worker เป็น `v1.2.2`), `host-bridge/webrtc_agent.py` พัง 100% กับ SHA-256 auth แต่ยังถูกอ้างอิงใน `RUSTDESK_PARITY_MATRIX.md` | `[Fixable Bug]` |

---

### P1 — Fragile / Fails Under Real-World Load & Edge Cases

| ID | หมวด | จุดที่พบ (`ไฟล์:บรรทัด`) | สาเหตุรากเหง้า (Root Cause) | ประเภท |
| :--- | :--- | :--- | :--- | :--- |
| **P1-01** | Keyboard Input | `src/components/RemoteSession.tsx:551-582`, `host-agent/app.py:542-552` | คีย์บอร์ดจริง/Bluetooth ส่งแต่ `keydown` ไม่ส่ง `keyup`, ไม่มี `e.preventDefault()`, และ Host เมิน `modifiers` array | `[Fixable Bug]` |
| **P1-02** | Auth / Crypto | `src/core/client.ts:901-929`, `host-agent/security_manager.py:102-106`, `181-209` | Client เป็นคนเลือก `authNonce` เอง (Replay ได้ + SHA-256 รอบเดียว Crack ง่าย), `clientDeviceId` ปลอมข้าม Whitelist ได้, และเปิดรับ plaintext `legacy_password` | `[Fixable Bug]` |
| **P1-03** | Signaling Security | `signaling-worker/src/index.js:76-86`, `200-286`, `366-382`, `696-732` | `/api/presence/:id` เปิดให้สแกน ID/Hostname โดยไม่ Auth; `/api/wol/:id` ไม่ Auth และยอมรับ `broadcastIp` อะไรก็ได้จากภายนอก | `[Fixable Bug]` |
| **P1-04** | Signaling State | `src/core/client.ts:545-546`, `1419-1421`, `1465`, `RemoteSession.tsx:825-826` | 1) ล้าง `connectTimeoutId` ตั้งแต่ได้ `auth_answer` (ค้างถาวรถ้า ICE `checking` ไม่จบ) 2) `isConnected()` ใช้ `||` และไม่มี Pong Watchdog 3) ปุ่ม "Retry via Relay" โผล่แม้ไม่มี TURN | `[Fixable Bug]` |
| **P1-05** | Signaling / ICE Race | `host-agent/app.py:1263-1272`, `1365`, `1713-1722`, `2278-2284` | `_handle_signal` บล็อก WebSocket Loop 30 วิระหว่างรอ Approval, ทิ้ง Trickle ICE ของ Client ที่มาก่อน `self.peers` พร้อม, และหมดเวลา 30 วิส่ง `approval_rejected` แทน `approval_timeout` | `[Fixable Bug]` |
| **P1-06** | Multi-Client / Ghost | `host-agent/app.py:1287`, `1386-1389`, `signaling-worker/src/index.js:375`, `646-669` | เปิด iPad + iPhone พร้อมกันเกิด Ping-Pong เตะกันหลุด; Host เมิน `client_left` (ทิ้ง Zombie Track); Worker ขาด `webSocketError` และไม่เช็ก `lastSeenAt` ทำให้แจ้ง `hostOnline: true` ค้างหลังไฟดับ | `[Fixable Bug]` |
| **P1-07** | Windows Service / Disk | `host-agent/win_service.py:296-316`, `409-462`, `507-537` | 1) `CreateProcessAsUserW` ส่ง `str` แทน mutable `create_unicode_buffer` 2) `TerminateProcess` ทิ้งโฟลเดอร์ `_MEI*` (~100 MB/ครั้ง) เต็มไดรฟ์ `C:` + ไม่มี crash backoff 3) `uninstall_service()` ไม่ลบ `TouchDeskHostBoot` | `[Fixable Bug]` |
| **P1-08** | Handle / COM / Audio Leaks | `host-agent/app.py:576`, `592`, `754-818`, `audio_loopback.py:88-93`, `121-157`, `clipboard_win32.py:61-210` | 1) `mss` รั่ว GDI `HDC`/`HBITMAP` ข้าม `ThreadPoolExecutor` 2) `dxcam` สร้างบน asyncio thread แต่ grab บน pool thread 3) `WasapiLoopbackAudioTrack` รั่ว `pa` ตอน open พังและไม่ recover หลัง HDMI sleep 4) `clipboard_win32` ไม่เรียก `switch_to_input_desktop()` | `[Fixable Bug]` |
| **P1-09** | Remote Actions & UI | `host-agent/privacy_curtain.py:52`, `144`, `232-269`, `RemoteSession.tsx:641-651`, `708-728` | 1) `SendSAS` เงียบเพราะไม่ตั้ง `SoftwareSASGeneration` 2) `Ctrl+Alt+P` ไม่ใช่ Global Hotkey 3) Optimistic UI โกหกว่า Audio/Privacy/Lock สำเร็จทั้งที่ Host ล้มเหลว | `[Fixable Bug]` |
| **P1-10** | File Transfer / Storage | `src/core/client.ts:1053-1055`, `1651-1718`, `host-agent/file_transfer.py:294`, `372`, `src/utils/storage.ts:79-92`, `245-259`, `ConnectionHub.tsx:76-86` | 1) Client ขึ้นอัปโหลดเสร็จก่อน Host ตอบ `file_upload_complete` + I/O ไฟล์ทำ synchronous บน event loop 2) เก็บรหัสผ่าน/TURN เป็น Plaintext ใน `localStorage`/`sessionStorage` และไม่ลบ `?pw=` จาก URL | `[Fixable Bug]` |
| **P1-11** | WoL / Dual-Stack | `signaling-worker/src/index.js:44-52`, `218-271`, `host-agent/security_manager.py:356-456` | IPv6 RFC 4941 hash เต็ม IP ทำให้ 2 เครื่องในบ้านอยู่คนละห้อง WoL; IPv4 CGNAT รั่ว MAC ไปเครื่องคนอื่น; Virtual NIC (WSL2/Docker) แย่ง Broadcast IP | `[Fixable Bug]` + `[Hard Limitation]` |
| **P1-12** | iPadOS Auto-Pan & KB | `src/components/RemoteSession.tsx:55`, `273-293`, `VirtualKeyboardOverlay.tsx:27-44`, `TouchSurface.tsx:208` | Direct Touch เลื่อน Canvas กลางนิ้วขณะกดค้าง, Pinch-zoom หลอกให้ Auto-Pan ทำงาน, และปิด `VirtualKeyboardOverlay` ทิ้ง Modifier ค้างลง | `[Fixable Bug]` |
| **P1-13** | Host OTP & Sleep Bug | `host-agent/app.py:1777`, `2138-2162`, `2488-2495`, `2553` | 1) Polling `runtime_state.json` ชนจังหวะเขียนอาจหมุน OTP ทิ้งเอง 2) `silent=True` update check ยังเด้ง modal ขวาง tray 3) `quit_app()` เรียก `set_prevent_sleep(False)` ผิด Thread | `[Fixable Bug]` |

---

### P2 — Hardening, Hygiene & Technical Debt

| ID | จุดที่พบ (`ไฟล์:บรรทัด`) | รายละเอียด | ประเภท |
| :--- | :--- | :--- | :--- |
| **P2-01** | `host-agent/app.py:1927-1934`, `2437-2446`, `2674-2701` | รหัสผ่านถาวรโชว์ Plaintext บนหน้าต่างหลักและตั้งสั้นได้ 4 ตัวอักษร; crash log เขียน stack trace ดิบลง `ProgramData`; `win_service.py` คืนข้อความ error ดิบไม่ใช่ ISO 3 ส่วน | `[Fixable Bug]` |
| **P2-02** | `src/core/client.ts:1806-1835`, `990-1007`, `RemoteSession.tsx:559-565` | `cleanupWebRTC()` ไม่ล้าง `annexParts`/`chunkTs`; ยกเลิกดาวน์โหลดก่อน `file_download_start` ถูกปลุกกลับมาโหลดต่อ; `ws.onerror` กระพริบ Error Modal ระหว่าง Auto-Reconnect | `[Fixable Bug]` |
| **P2-03** | `host-agent/updater.py:199-203`, `app.py:2570`, `2642`, `.github/workflows/release-host.yml:35` | ใช้ `CREATE_NO_WINDOW \| DETACHED_PROCESS` พร้อมกัน (ไม่รองรับ); `CreateMutexW.restype` ไม่ตั้งเป็น `HANDLE`; CI ไม่ใช้ `.spec` file และ smoke-test hardcode เวอร์ชัน | `[Fixable Bug]` |
| **P2-04** | `src/core/protocol.ts:21-74`, `src/types/rustdesk.ts:18-34`, `host-bridge/`, `RUSTDESK_PARITY_MATRIX.md` | Dead code จากยุค `hbbs`/`hbbr` เก่า (`idServer`, `encodeVarint`, `host-bridge/`) และชื่อไฟล์/โปรโตคอลในเอกสารไม่ตรงกับโค้ดจริง | `[Fixable Bug]` |

---

## 4. Actionable Fix Plan (แผนการแก้ไขแบบแบ่ง Phase — คง UI Layout เดิมไว้ 100%)

> **สถานะปัจจุบัน:** หยุดรอการยืนยันจากผู้ใช้ก่อนเริ่มแก้ไขโค้ดใดๆ

### Phase A — Unattended Survival & Critical Security (แก้ P0 ที่ทำให้เครื่องดับหรือโดนเจาะก่อน)
1. **แก้ Auto-Updater (`host-agent/updater.py`):** ย้ายสคริปต์อัปเดตออกจาก `.bat` ที่มีบั๊ก `if exist (...)` ไปใช้ PowerShell/Helper ที่ wait `TouchDeskService` หยุดจริง, ทำ `.bak` rollback, ตรวจ **SHA-256 manifest** ก่อนทับไฟล์, และใช้ Temp Dir ที่มีสิทธิ์ Admin/SYSTEM เท่านั้น
2. **แก้ Boot Race & Windows Capture (`host-agent/win_service.py`, `app.py`):**
   - เพิ่ม `Global\TouchDeskHostWorker_v1` Mutex กัน Dual-Worker Kick-War
   - ให้ `--boot` รอเช็ก Service แทนการรัน Worker ใน Session 0 + ลบ `TouchDeskHostBoot` ใน `uninstall_service()` + ตั้ง Registry `SoftwareSASGeneration = 1`
   - แยก Capture Worker Thread เดียวที่มี `CoInitializeEx`, recreate `dxcam` เมื่อ `DXGI_ERROR_ACCESS_LOST`, ใช้ `raw.height/width` ใน `reshape`, ปิด `av.CodecContext.close()` ทุกครั้ง, และใช้ Graceful shutdown แทน `TerminateProcess` เพื่อไม่ให้ `_MEI*` เต็มไดรฟ์
3. **อุดช่องโหว่ P0 Security (`signaling-worker/src/index.js`, `host-agent/security_manager.py`, `file_transfer.py`, `win_service.py`):**
   - บังคับ Host Registration Token (สร้างครั้งแรกลง `config.json`) เพื่อยืนยันสิทธิ์ `?role=host` (กัน Room Hijack 100%)
   - ปิด `/api/ice` และ `/api/presence` สาธารณะ (ให้ฉีด ICE เฉพาะผ่าน Room ที่ยืนยันตัวแล้ว + Rate Limit)
   - เปลี่ยน Rate Limiter เป็นระดับ Room + Worker-injected `ipHash` (กันสลับ `clientDeviceId` บายพาส) + บังคับ Host-generated single-use `authNonce`
   - ล็อก `FileTransferSession` ให้อยู่ใน User Profile ที่อนุญาต (ห้ามแตะ `C:\Windows` / `C:\ProgramData\RustDeskWebTouch`) และล็อก NTFS ACL ของโฟลเดอร์ติดตั้ง/Config ด้วย `icacls` (`SYSTEM` + `Administrators`)

### Phase B — 4G/5G Cross-Network & Unattended Stability (แก้ให้เชื่อมจากต่างจังหวัดไม่หลุด)
1. **TURN TCP/TLS & `forceRelay` Parity (`host-agent/app.py`, `src/core/client.ts`):**
   - ให้ Host อ่าน `forceRelay` และเมื่อเปิดโหมด Relay/Retry ให้คัดเลือก `turns:` (`5349`/`443` TCP/TLS) ส่งให้ `aiortc` (ข้ามข้อจำกัด single-TURN ของ `aiortc`) และให้ Custom Host TURN มีลำดับความสำคัญเหนือ default
   - ซ่อนปุ่ม "Retry via Relay" เมื่อ `turnConfigured === false`, ย้าย `clearConnectTimer()` ไปที่ `dc.onopen`, และเพิ่ม Pending ICE Candidate Queue บน Host
2. **Wi-Fi <-> 4G Handoff & Watchdog (`src/components/RemoteSession.tsx`, `src/core/client.ts`, `host-agent/app.py`):**
   - เปลี่ยนเป็น Exponential Backoff (1s -> 2s -> 4s -> 8s -> 15s) + `window.addEventListener('online')`
   - แก้ `isConnected()` เป็น `&&` + เพิ่ม DataChannel Pong Watchdog (ตัดต่อใหม่ถ้าเงียบ > 6 วิ)
   - แยก `_handle_signal` (`auth_offer`) เป็น Background Task ไม่บล็อก WebSocket Loop 30 วิ

### Phase C — iPadOS Safari Runtime, Input & DataChannel Stress (ไม่แตะ Layout UI)
1. **Chunked Clipboard Image (`src/core/client.ts`, `host-agent/app.py`):** ส่งรูป Clipboard ผ่าน Chunked Protocol (`<= 32 KB`/chunk) หรือ `file` channel ไม่ให้เกิน SCTP limit และไม่ฆ่า `input` channel
2. **iPadOS Safari Video/Audio/IME/Touch (`src/core/client.ts`, `NativeKeyboardBridge.tsx`, `TouchSurface.tsx`, `RemoteSession.tsx`):**
   - เช็ก `VideoDecoder.isConfigSupported()`, จำกัด `decodeQueueSize`, และ Auto-Fallback กลับ `<video>` เมื่อ VideoToolbox error
   - แก้ Backspace บน iPadOS ด้วย Sentinel + `beforeinput`, กัน Thai duplicate จาก `compositionend`, เพิ่ม `keyup` + `modifiers` สำหรับคีย์บอร์ดจริง
   - แยก `onTouchCancel` + `window.blur`/`mouseup` เพื่อกันเมาส์ซ้ายค้างลง 100%, แก้ `pageshow` + `visibilitychange` double-fire และเช็ก `this.pc === pc`
   - ยืด Blob URL revoke จาก 10 วิเป็น 5 นาที + รอ `file_upload_complete` ก่อนแจ้งอัปโหลดเสร็จ
3. **Sync Version & Cleanup:** รวมเวอร์ชันทุกไฟล์ให้ตรงกัน, อัปเดต `HOST_DOWNLOAD_URL` เป็น `/releases/latest/download/TouchDesk-Host-Win64.exe` (ไม่ต้องแก้ URL ทุกครั้งที่ออกเวอร์ชันใหม่!), และลบ/เก็บกวาด `host-bridge/` เก่า

---

## 5. Checklist ก่อนเดินทางไปต่างจังหวัด (Hardware / OS Preparation)
- [ ] ตั้งค่า **BIOS AC Power Recovery = Power On** (ไฟดับแล้วไฟมา เครื่องเปิดเอง)
- [ ] ตั้งค่า **Windows Power Options:** `Sleep (AC) = Never`, `Lid Close = Do Nothing`
- [ ] เสียบ **HDMI / DisplayPort Dummy Plug** หากจะปิดหรือถอดจอมอนิเตอร์จริง (เพื่อให้ GPU/DXGI สร้างเฟรมภาพได้ตลอดเวลา)
- [ ] ติดตั้ง **TURN Server** (Cloudflare Calls หรือ Metered / VPS Coturn) หรือลง **Tailscale** เป็นช่องทางสำรองอีก 1 ชั้น
