import type { KeyInputPacket, MouseInputPacket } from '../types/rustdesk';
import { RUSTDESK_CONTROL_KEY_MAP } from '../utils/keymap';

/**
 * RustDesk WebSocket Envelope Protocol
 * Supports both:
 * 1. RustDesk Pro / self-hosted WebSocket endpoints (`wss://host:21118/ws/id` & `/ws/relay`)
 * 2. Custom Cloudflare Worker / WS-to-TCP bridge forwarding framed RustDesk protobuf messages.
 */

export const MOUSE_TYPE_MOVE = 0;
export const MOUSE_TYPE_DOWN = 1;
export const MOUSE_TYPE_UP = 2;
export const MOUSE_TYPE_WHEEL = 3;

export const MOUSE_BUTTON_LEFT = 1;
export const MOUSE_BUTTON_RIGHT = 2;
export const MOUSE_BUTTON_MIDDLE = 4;

/** Minimal protobuf varint encoder for RustDesk length-delimited frames */
export function encodeVarint(value: number): Uint8Array {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return new Uint8Array(bytes);
}

/** Build RustDesk Rendezvous PunchHoleRequest payload */
export function buildRendezvousHandshake(params: {
  remoteId: string;
  idServer: string;
  idPort: number;
  relayServer: string;
  relayPort: number;
  publicKey?: string;
}): string {
  return JSON.stringify({
    type: 'rendezvous_connect',
    version: '1.3.0',
    id: params.remoteId,
    nat_type: 'ASYMMETRIC',
    server: {
      id_server: params.idServer,
      id_port: params.idPort,
      relay_server: params.relayServer || params.idServer,
      relay_port: params.relayPort,
      key: params.publicKey || '',
    },
    client: {
      platform: 'web-touch',
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'web',
    },
  });
}

/** Build RustDesk LoginRequest payload */
export function buildLoginPayload(remoteId: string, password: string): string {
  return JSON.stringify({
    type: 'login_request',
    username: remoteId,
    password,
    my_id: `web-${Math.random().toString(36).slice(2, 10)}`,
    my_name: 'RustDesk Touch Web',
    option: {
      image_quality: 'balanced',
      keyboard_mode: 'map',
      supported_decoding: ['jpeg', 'webp', 'h264', 'vp9'],
    },
  });
}

/** Encode MouseInputPacket into RustDesk-compatible MouseEvent message */
export function encodeMousePacket(packet: MouseInputPacket): string {
  let typeCode = MOUSE_TYPE_MOVE;
  if (packet.type === 'down') typeCode = MOUSE_TYPE_DOWN;
  else if (packet.type === 'up') typeCode = MOUSE_TYPE_UP;
  else if (packet.type === 'wheel') typeCode = MOUSE_TYPE_WHEEL;

  let buttonMask = 0;
  if (packet.button === 'left') buttonMask = MOUSE_BUTTON_LEFT;
  else if (packet.button === 'right') buttonMask = MOUSE_BUTTON_RIGHT;
  else if (packet.button === 'middle') buttonMask = MOUSE_BUTTON_MIDDLE;

  // RustDesk mask packs (button << 3) | type
  const mask = (buttonMask << 3) | typeCode;

  return JSON.stringify({
    type: 'mouse_event',
    mask,
    x: Math.round(packet.x),
    y: Math.round(packet.y),
    delta_x: Math.round(packet.deltaX ?? 0),
    delta_y: Math.round(packet.deltaY ?? 0),
  });
}

/** Encode KeyInputPacket into RustDesk-compatible KeyEvent message */
export function encodeKeyPacket(packet: KeyInputPacket): string {
  if (packet.type === 'unicode' && packet.text) {
    return JSON.stringify({
      type: 'key_event',
      mode: 'unicode',
      unicode: packet.text,
      down: true,
    });
  }

  if (packet.type === 'combo' && packet.comboKeys) {
    return JSON.stringify({
      type: 'key_combo',
      keys: packet.comboKeys.map((k) => ({
        key: k,
        control_key: RUSTDESK_CONTROL_KEY_MAP[k] ?? null,
      })),
    });
  }

  const keyName = packet.key ?? '';
  const controlKey = RUSTDESK_CONTROL_KEY_MAP[keyName] ?? null;

  return JSON.stringify({
    type: 'key_event',
    down: packet.down ?? true,
    press: packet.down === undefined,
    key: keyName,
    code: packet.code ?? '',
    control_key: controlKey,
    modifiers: (packet.modifiers ?? []).map((m) => RUSTDESK_CONTROL_KEY_MAP[m] ?? m),
  });
}

/**
 * Resolve the WebSocket URL for connecting to a RustDesk server.
 * Priority:
 * 1. Explicit custom wsGatewayUrl (ws:// or wss://)
 * 2. Default RustDesk WebSocket port (21118) on idServer
 */
export function resolveWebSocketUrl(idServer: string, wsGatewayUrl?: string): string {
  const explicit = (wsGatewayUrl ?? '').trim();
  if (explicit) {
    if (explicit.startsWith('ws://') || explicit.startsWith('wss://')) {
      return explicit;
    }
    return `wss://${explicit}`;
  }

  const host = (idServer || 'rs-ny.rustdesk.com').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const protocol =
    typeof window !== 'undefined' && window.location.protocol === 'http:' ? 'ws' : 'wss';
  return `${protocol}://${host}:21118/ws/id`;
}
