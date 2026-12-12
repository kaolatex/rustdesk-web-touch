/**
 * Centralized ISO/IEC 25010 & ISO 9241-110 Compliant Microcopy Module
 * TouchDesk Web Client v1.2.0
 *
 * Standards enforced:
 * - Self-Descriptiveness: Consistent formal technical Thai/English vocabulary; verb-led action buttons.
 * - Error Tolerance: Strict 3-part error structure ([สิ่งที่เกิดขึ้น] [สาเหตุที่เป็นไปได้] [แนวทางแก้ไขทันที]).
 * - Consistency: Formal, concise, neutral register; zero informal particles and zero exclamation marks.
 */

export const APP_VERSION = '1.2.0' as const;

export const HOST_DOWNLOAD_URL =
  'https://github.com/kaolatex/rustdesk-web-touch/releases/download/v1.2.0/TouchDesk-Host-v1.2.0-Win64.exe' as const;

export const SANDBOX_PATH = '/sandbox' as const;

/**
 * Determines whether the current browser location explicitly requests isolated Sandbox Mode.
 * Allowed entry points ONLY: `/sandbox` path or `?mode=sandbox` query parameter.
 */
export function isSandboxLocation(
  loc: Pick<Location, 'pathname' | 'search'>
): boolean {
  const normalizedPath = loc.pathname.replace(/\/+$/, '').toLowerCase();
  if (normalizedPath === SANDBOX_PATH || normalizedPath.endsWith(SANDBOX_PATH)) {
    return true;
  }
  const params = new URLSearchParams(loc.search);
  return params.get('mode')?.toLowerCase() === 'sandbox';
}

/**
 * Constructs an ISO 9241-110 compliant 3-part error message:
 * [สิ่งที่เกิดขึ้น] [สาเหตุที่เป็นไปได้] [แนวทางแก้ไขทันที]
 */
export function formatIsoError(
  event: string,
  cause: string,
  action: string
): string {
  return `${event.trim()} ${cause.trim()} ${action.trim()}`;
}

export const MESSAGES = {
  brand: {
    title: 'TouchDesk',
    subtitle: 'ไคลเอนต์ควบคุมระยะไกลสำหรับหน้าจอสัมผัส',
    versionBadge: `v${APP_VERSION}`,
    protocolBadge: 'WebRTC P2P',
  },

  hub: {
    remoteIdLabel: 'รหัสประจำเครื่อง (Remote ID)',
    remoteIdPlaceholder: '127 118 110',
    passwordLabel: 'รหัสผ่านสำหรับเชื่อมต่อ',
    passwordPlaceholder: 'ระบุรหัสผ่านของเครื่องปลายทาง',
    showPassword: 'แสดงรหัสผ่าน',
    hidePassword: 'ซ่อนรหัสผ่าน',
    rememberDevice: 'บันทึกรายการอุปกรณ์และรหัสผ่านสำหรับการเชื่อมต่อครั้งถัดไป',
    connectButton: 'เชื่อมต่อระยะไกล',
    serverSettingsButton: 'ตั้งค่าเซิร์ฟเวอร์',
    saveServerSettingsButton: 'บันทึกการตั้งค่า',
    hideServerSettingsButton: 'ซ่อนการตั้งค่า',
    resetServerSettingsButton: 'คืนค่าเริ่มต้นเซิร์ฟเวอร์',
    serverGatewayLabel: 'ที่อยู่เซิร์ฟเวอร์สัญญาณ (Signaling WebSocket URL)',
    serverGatewayPlaceholder: 'wss://rustdesk-touch-signal.kaov8v5.workers.dev',
    serverSavedNotice: 'บันทึกการตั้งค่าเซิร์ฟเวอร์เรียบร้อยแล้ว',
    savedHostsTitle: 'อุปกรณ์ที่บันทึกไว้',
    deleteHostButton: 'ลบอุปกรณ์นี้',
    quickConnectLabel: (hostLabel: string): string =>
      `เชื่อมต่อระยะไกลไปยัง ${hostLabel}`,
    hostInstallTitle: 'การติดตั้งโปรแกรมฝั่งเครื่องคอมพิวเตอร์ (Windows)',
    hostInstallSubtitle:
      'ดำเนินการตามขั้นตอนต่อไปนี้เพื่อเตรียมเครื่องปลายทางให้พร้อมรับการเชื่อมต่อ',
    hostInstallSteps: [
      '1. ดาวน์โหลดไฟล์ TouchDesk-Host-v1.2.0-Win64.exe ลงบนเครื่อง Windows ปลายทาง',
      '2. เปิดโปรแกรม TouchDesk Host เพื่อสร้างรหัสประจำเครื่องและรหัสผ่านสำหรับเชื่อมต่อ',
      '3. นำรหัสประจำเครื่องและรหัสผ่านมากรอกในแบบฟอร์มด้านบนแล้วเลือก เชื่อมต่อระยะไกล',
    ] as readonly string[],
    downloadHostButton: 'ดาวน์โหลด TouchDesk Host v1.2.0',
    footerP2p: 'WebRTC P2P UDP ความหน่วงต่ำ',
    footerPlatform: 'รองรับ iPadOS และอุปกรณ์หน้าจอสัมผัส',
    footerSandboxLink: 'เครื่องมือนักพัฒนา: โหมดจำลองการควบคุม',
  },

  session: {
    phases: {
      idle: 'เตรียมความพร้อมการเชื่อมต่อ',
      resolving: 'กำลังค้นหาเครื่องปลายทาง',
      authenticating: 'กำลังยืนยันตัวตนและจับคู่เส้นทาง P2P',
      connecting: 'กำลังเชื่อมต่อระยะไกล',
      connected: 'เชื่อมต่อแล้ว',
      reconnecting: 'กำลังกู้คืนเซสชันอัตโนมัติ',
      error: 'เกิดข้อผิดพลาดในการเชื่อมต่อ',
    },
    details: {
      resolvingHost: (id: string): string =>
        `กำลังค้นหาเครื่องปลายทางหมายเลข ${id} ผ่านเซิร์ฟเวอร์สัญญาณ`,
      authenticatingPassword: 'กำลังตรวจสอบรหัสผ่านกับเครื่องปลายทาง',
      negotiatingP2p: 'กำลังจับคู่เส้นทางเชื่อมต่อ P2P UDP',
      reconnectingAttempt: (attempt: number, maxAttempts: number): string =>
        `กำลังพยายามกู้คืนเซสชันอัตโนมัติ (ครั้งที่ ${attempt} จาก ${maxAttempts})`,
      launchingSandbox: 'กำลังเตรียมสภาพแวดล้อมจำลองการควบคุมระยะไกล',
    },
    modal: {
      connectingTitle: 'กำลังเชื่อมต่อระยะไกล',
      authenticatingTitle: 'กำลังยืนยันตัวตนและจับคู่เส้นทาง P2P',
      reconnectingTitle: 'กำลังกู้คืนเซสชันอัตโนมัติ',
      errorTitle: 'เกิดข้อผิดพลาดในการเชื่อมต่อ',
    },
    actions: {
      reconnect: 'เชื่อมต่อใหม่อีกครั้ง',
      returnHome: 'กลับสู่หน้าหลัก',
      disconnect: 'ตัดการเชื่อมต่อ',
    },
    topbar: {
      collapse: 'พับแถบสถานะ',
      expand: 'ขยายแถบสถานะ',
      sandboxBadge: 'โหมดจำลอง',
      wakeLockActive: 'ระบบป้องกันหน้าจอดับทำงานอยู่',
    },
    modes: {
      trackpadActive: 'สลับเป็นโหมดแทร็กแพดเสมือนแล้ว',
      directTouchActive: 'สลับเป็นโหมดสัมผัสโดยตรงแล้ว',
      fitContain: 'ปรับอัตราส่วนหน้าจอ: พอดีหน้าจอ',
      fitCover: 'ปรับอัตราส่วนหน้าจอ: เต็มพื้นที่หน้าจอ',
      fitNative: 'ปรับอัตราส่วนหน้าจอ: ขนาดจริง 1:1',
      resolutionAuto: 'ความละเอียดภาพ: อัตโนมัติ',
      resolutionFixed: (mode: string): string => `ความละเอียดภาพ: ${mode}`,
      displaySwitched: (index: number, count: number): string =>
        `สลับไปยังจอภาพที่ ${index + 1} จาก ${count} จอแล้ว`,
    },
  },

  dock: {
    dragHandle: 'ลากเพื่อย้ายตำแหน่งแถบเครื่องมือ',
    switchToDirectTouch: 'สลับเป็นโหมดสัมผัสโดยตรง',
    switchToTrackpad: 'สลับเป็นโหมดแทร็กแพด',
    trackpadShort: 'แทร็กแพด',
    directTouchShort: 'สัมผัสตรง',
    leftClick: 'คลิกซ้าย',
    rightClick: 'คลิกขวา',
    openNativeKeyboard: 'เปิดแป้นพิมพ์ระบบ',
    closeNativeKeyboard: 'ปิดแป้นพิมพ์ระบบ',
    openVirtualKeyboard: 'เปิดแป้นพิมพ์ลัด',
    closeVirtualKeyboard: 'ปิดแป้นพิมพ์ลัด',
    adjustResolution: 'ปรับความละเอียดภาพ',
    resolutionAutoShort: 'อัตโนมัติ',
    cycleFitMode: 'สลับอัตราส่วนหน้าจอ',
    fitContainShort: 'พอดีจอ',
    fitCoverShort: 'เต็มจอ',
    fitNativeShort: '1:1',
    switchDisplay: 'สลับจอภาพ',
    displayShort: (index: number): string => `จอ ${index + 1}`,
    syncClipboard: 'ซิงก์คลิปบอร์ด',
    clipboardSend: 'ส่งคลิปบอร์ดไปยังปลายทาง',
    clipboardReceive: 'ดึงคลิปบอร์ดจากปลายทาง',
    showTelemetry: 'แสดงข้อมูลประสิทธิภาพ',
    hideTelemetry: 'ซ่อนข้อมูลประสิทธิภาพ',
    showGestureGuide: 'แสดงคู่มือท่าทางสัมผัส',
    hideGestureGuide: 'ซ่อนคู่มือท่าทางสัมผัส',
    collapseDock: 'พับแถบเครื่องมือ',
    expandDock: 'ขยายแถบเครื่องมือ',
    disconnect: 'ตัดการเชื่อมต่อ',
  },

  telemetry: {
    title: 'ข้อมูลประสิทธิภาพแบบเรียลไทม์',
    rtt: 'ความหน่วง (RTT)',
    fps: 'เฟรมเรต',
    resolution: 'ความละเอียด',
    route: 'เส้นทางเชื่อมต่อ',
    decoder: 'ตัวถอดรหัสภาพ',
    display: 'จอภาพ',
    closeButton: 'ซ่อนข้อมูลประสิทธิภาพ',
    displayValue: (index: number, count: number): string =>
      `จอที่ ${index + 1} / ${count}`,
    decoderWebCodecsHw: 'WebCodecs H.264 (เร่งด้วยฮาร์ดแวร์)',
    decoderWebRtcVideo: 'WebRTC Video',
    decoderSandbox: 'Canvas จำลองการควบคุม',
    routeLanP2p: 'LAN P2P',
    routeNatP2p: 'NAT P2P',
    routeIpv6P2p: 'IPv6 P2P',
    routeRelay: 'Relay',
    routeSandbox: 'โหมดจำลองภายในเครื่อง',
  },

  gestures: {
    guideTitle: 'คู่มือท่าทางสัมผัส (โหมดแทร็กแพด)',
    closeGuide: 'ปิดคู่มือท่าทางสัมผัส',
    items: {
      oneFingerMove: {
        gesture: 'ลาก 1 นิ้ว',
        action: 'เลื่อนตำแหน่งตัวชี้เมาส์',
      },
      oneFingerTap: {
        gesture: 'แตะ 1 นิ้ว',
        action: 'คลิกซ้าย',
      },
      twoFingerTap: {
        gesture: 'แตะ 2 นิ้ว',
        action: 'คลิกขวา',
      },
      twoFingerScroll: {
        gesture: 'ลาก 2 นิ้วขึ้นหรือลง',
        action: 'เลื่อนหน้าจอแนวตั้ง',
      },
      doubleTapDrag: {
        gesture: 'แตะ 2 ครั้งแล้วลาก',
        action: 'คลิกซ้ายค้างเพื่อเลือกข้อความหรือย้ายหน้าต่าง',
      },
    },
    toasts: {
      leftClick: 'คลิกซ้าย',
      rightClick: 'คลิกขวา',
      dragLockActive: 'เปิดโหมดคลิกค้างเพื่อลาก',
      shortcutSent: (label: string): string => `ส่งคีย์ลัด ${label} แล้ว`,
    },
  },

  keyboard: {
    tabShortcutsFn: 'ปุ่มลัดและปุ่มฟังก์ชัน',
    tabFullWindows: 'แป้นพิมพ์ Windows เต็มรูปแบบ',
    toggleFnRow: 'แถวปุ่ม F1–F12',
    compactView: 'ย่อขนาดแป้นพิมพ์',
    expandView: 'ขยายแป้นพิมพ์เต็มรูปแบบ',
    closeVirtualKeyboard: 'ปิดแป้นพิมพ์เสมือน',
    sendShortcutTooltip: (label: string, description?: string): string =>
      description
        ? `ส่งคีย์ลัด ${label} (${description})`
        : `ส่งคีย์ลัด ${label}`,
    nativeBridgeAriaLabel: 'ช่องรับข้อความสำหรับแป้นพิมพ์ระบบไปยังเครื่องปลายทาง',
  },

  clipboard: {
    menuTitle: 'ซิงก์คลิปบอร์ด',
    sendButton: 'ส่งข้อความไปยังเครื่องปลายทาง',
    pullButton: 'ดึงข้อความจากเครื่องปลายทาง',
    sentToHost: 'ส่งข้อความคลิปบอร์ดไปยังเครื่องปลายทางแล้ว',
    copiedFromHost: 'คัดลอกข้อความจากเครื่องปลายทางแล้ว',
    remoteEmpty: 'คลิปบอร์ดของเครื่องปลายทางว่างเปล่า',
    fallbackSendPrompt:
      'ระบุหรือวางข้อความที่ต้องการส่งไปยังคลิปบอร์ดของเครื่องปลายทาง',
    fallbackReceivePrompt:
      'ข้อความจากคลิปบอร์ดของเครื่องปลายทาง (เลือกทั้งหมดแล้วคัดลอก)',
  },

  sandbox: {
    alias: 'โหมดจำลองการควบคุม TouchDesk',
    taskbarLabel: 'โหมดจำลองการควบคุม',
    documentTitle: 'เอกสารทดสอบ — โหมดจำลองการควบคุม TouchDesk',
    inspectorTitle: 'บันทึกเหตุการณ์อินพุต',
    sessionReadyLog:
      'พร้อมทดสอบการควบคุมระยะไกล (1920×1080 ที่ 60 เฟรมต่อวินาที)',
    securityTitle: 'หน้าจอความปลอดภัยของระบบ (Ctrl + Alt + Del)',
    securitySubtitle:
      'คลิกตำแหน่งใดก็ได้หรือกดปุ่ม Esc เพื่อกลับสู่เดสก์ท็อปจำลอง',
    instructions: [
      'โหมดจำลองการควบคุมระยะไกล TouchDesk v1.2.0',
      '--------------------------------------------------',
      'ใช้สำหรับตรวจสอบท่าทางสัมผัสและแป้นพิมพ์ก่อนเชื่อมต่อจริง:',
      '• ลาก 1 นิ้ว: เลื่อนตำแหน่งตัวชี้เมาส์ในโหมดแทร็กแพด',
      '• แตะ 1 นิ้ว: คลิกซ้าย  |  แตะ 2 นิ้ว: คลิกขวา',
      '• ลาก 2 นิ้วขึ้นหรือลง: เลื่อนเนื้อหาภายในหน้าต่าง',
      '• แตะ 2 ครั้งแล้วลาก: คลิกซ้ายค้างเพื่อเลือกข้อความหรือย้ายหน้าต่าง',
      '• เลือก เปิดแป้นพิมพ์ระบบ เพื่อทดสอบการพิมพ์ภาษาไทยและภาษาอังกฤษ',
      '',
      'พื้นที่ทดสอบการพิมพ์ข้อความ: ',
    ] as readonly string[],
  },

  errors: {
    invalidId: formatIsoError(
      'ไม่สามารถเริ่มการเชื่อมต่อได้เนื่องจากรหัสประจำเครื่องไม่ถูกต้อง',
      'ยังไม่ได้กรอกรหัสประจำเครื่องหรือรูปแบบตัวเลขไม่ครบถ้วน',
      'กรุณากรอกรหัสประจำเครื่อง 9 หลักที่แสดงบนโปรแกรม TouchDesk Host แล้วลองใหม่อีกครั้ง'
    ),
    hostOffline: (id: string): string =>
      formatIsoError(
        `ไม่พบเครื่องปลายทางหมายเลข ${id} ในระบบ`,
        'โปรแกรม TouchDesk Host บนเครื่องปลายทางอาจยังไม่เปิดทำงานหรือไม่ได้เชื่อมต่ออินเทอร์เน็ต',
        'กรุณาเปิดโปรแกรม TouchDesk Host บนเครื่องเป้าหมายและตรวจสอบให้สถานะแสดงว่า พร้อมรับการเชื่อมต่อ ก่อนลองใหม่อีกครั้ง'
      ),
    wrongPassword: formatIsoError(
      'การยืนยันตัวตนกับเครื่องปลายทางไม่สำเร็จ',
      'รหัสผ่านสำหรับเชื่อมต่ออาจไม่ตรงกับค่าปัจจุบันบนเครื่องปลายทาง',
      'กรุณาตรวจสอบรหัสผ่านบนหน้าต่าง TouchDesk Host ของเครื่องเป้าหมายแล้วกรอกใหม่อีกครั้ง'
    ),
    timeout: (id: string): string =>
      formatIsoError(
        `ไม่สามารถเชื่อมต่อกับเครื่องปลายทางหมายเลข ${id} ได้ภายในเวลาที่กำหนด`,
        'เครือข่ายอาจมีการจำกัดพอร์ต UDP หรือเครื่องปลายทางตอบสนองล่าช้า',
        'กรุณาตรวจสอบการเชื่อมต่ออินเทอร์เน็ตของทั้งสองฝั่งแล้วเลือก เชื่อมต่อใหม่อีกครั้ง'
      ),
    signalingUnreachable: formatIsoError(
      'ไม่สามารถติดต่อเซิร์ฟเวอร์สัญญาณได้',
      'อุปกรณ์อาจขาดการเชื่อมต่ออินเทอร์เน็ตหรือที่อยู่เซิร์ฟเวอร์สัญญาณไม่ถูกต้อง',
      'กรุณาตรวจสอบสัญญาณอินเทอร์เน็ตและตรวจสอบการตั้งค่าเซิร์ฟเวอร์ก่อนลองใหม่อีกครั้ง'
    ),
    webrtcInitFailed: formatIsoError(
      'ไม่สามารถเริ่มต้นช่องทางการเชื่อมต่อ WebRTC ได้',
      'เบราว์เซอร์อาจไม่รองรับหรือมีการจำกัดสิทธิ์การสื่อสารแบบ P2P',
      'กรุณารีเฟรชหน้าเว็บหรืออัปเดตเบราว์เซอร์เป็นเวอร์ชันล่าสุดแล้วเชื่อมต่อใหม่อีกครั้ง'
    ),
    p2pDisconnected: formatIsoError(
      'การเชื่อมต่อระยะไกลแบบ P2P สิ้นสุดลงโดยไม่คาดคิด',
      'สัญญาณเครือข่ายอาจสลับเปลี่ยนหรือขาดหายชั่วคราว',
      'กรุณาตรวจสอบการเชื่อมต่ออินเทอร์เน็ตแล้วเลือก เชื่อมต่อใหม่อีกครั้ง'
    ),
    clipboardUnavailable: formatIsoError(
      'ไม่สามารถเข้าถึงคลิปบอร์ดของเบราว์เซอร์ได้โดยอัตโนมัติ',
      'เบราว์เซอร์อาจจำกัดสิทธิ์การอ่านคลิปบอร์ดเพื่อความปลอดภัย',
      'กรุณาวางข้อความลงในกล่องข้อความสำรองที่ระบบแสดงให้แทน'
    ),
    clipboardWriteFailed: formatIsoError(
      'ไม่สามารถบันทึกข้อความลงคลิปบอร์ดของอุปกรณ์ได้โดยอัตโนมัติ',
      'เบราว์เซอร์อาจไม่อนุญาตให้เขียนข้อมูลลงคลิปบอร์ดนอกการโต้ตอบโดยตรง',
      'กรุณาคัดลอกข้อความจากกล่องข้อความสำรองที่ระบบแสดงให้แทน'
    ),
    genericAuthFailed: formatIsoError(
      'ไม่สามารถยืนยันตัวตนกับเครื่องปลายทางได้',
      'ข้อมูลการเชื่อมต่ออาจไม่ถูกต้องหรือเซสชันหมดอายุระหว่างการยืนยันตัวตน',
      'กรุณาตรวจสอบรหัสประจำเครื่องและรหัสผ่านแล้วเลือก เชื่อมต่อใหม่อีกครั้ง'
    ),
  },
} as const;

export type MessagesSchema = typeof MESSAGES;
