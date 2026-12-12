export type MouseMode = 'trackpad' | 'direct';

export type FitMode = 'contain' | 'cover' | 'native';

export type ResolutionMode = 'auto' | '1080p' | '720p' | '540p';

export type QualityPreset = 'auto' | 'high' | 'balanced' | 'low';

export type ConnectionPhase =
  | 'idle'
  | 'resolving'
  | 'authenticating'
  | 'waiting_approval'
  | 'connected'
  | 'reconnecting'
  | 'error';

export interface ServerConfig {
  /** Rendezvous / ID server host, defaults to rs-ny.rustdesk.com */
  idServer: string;
  /** Rendezvous TCP/UDP port (21116) / NAT test (21115) */
  idPort: number;
  /** Relay server host (defaults to idServer if empty) */
  relayServer: string;
  /** Relay port (default 21117) */
  relayPort: number;
  /** Optional public key for custom hbbs/hbbr */
  publicKey: string;
  /**
   * Optional WebSocket Gateway URL (e.g. wss://your-rustdesk-server:21118/ws/id
   * or a Cloudflare Worker WS-TCP relay). When blank, defaults to
   * wss://{idServer}:21118/ws/id.
   */
  wsGatewayUrl: string;
  /** Optional custom TURN server URL (e.g. turn:turn.example.com:3478) */
  turnUrl?: string;
  /** Optional custom TURN username */
  turnUsername?: string;
  /** Optional custom TURN credential */
  turnCredential?: string;
}

export interface ConnectionParams {
  remoteId: string;
  password: string;
  alias?: string;
  rememberPassword?: boolean;
  server: ServerConfig;
  /** Optional local sandbox mode for testing gestures & keyboard without a live host */
  demoMode?: boolean;
}

export interface SavedHost {
  id: string;
  remoteId: string;
  alias: string;
  password?: string;
  rememberPassword: boolean;
  server: ServerConfig;
  lastConnectedAt: number;
  /** Cached host MAC addresses for Wake-on-LAN */
  macAddresses?: string[];
}

export interface MouseInputPacket {
  type: 'move' | 'down' | 'up' | 'wheel';
  /** Normalized or pixel coordinates on remote screen */
  x: number;
  y: number;
  button?: 'left' | 'right' | 'middle';
  deltaX?: number;
  deltaY?: number;
}

export interface KeyInputPacket {
  type: 'key' | 'unicode' | 'combo';
  /** RustDesk / Windows key name or code */
  key?: string;
  code?: string;
  down?: boolean;
  /** For unicode / Thai / IME text input */
  text?: string;
  /** Active modifiers or combo keys */
  modifiers?: ModifierKey[];
  comboKeys?: string[];
}

export type ModifierKey = 'Control' | 'Alt' | 'Shift' | 'Meta';

export interface RemoteSessionStats {
  remoteWidth: number;
  remoteHeight: number;
  fps: number;
  latencyMs: number;
  codec: string;
  serverLabel: string;
  isDemo: boolean;
  displayIndex?: number;
  displayCount?: number;
  decoderMode?: string;
  hostVersion?: string;
  qualityPreset?: QualityPreset;
  audioEnabled?: boolean;
  audioAvailable?: boolean;
  e2eFingerprint?: string;
  turnConfigured?: boolean;
  isRelay?: boolean;
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modifiedAt?: number;
}

export interface RemoteFileRoot {
  label: string;
  path: string;
}

export interface FileListResult {
  path: string;
  parentPath?: string;
  roots: RemoteFileRoot[];
  entries: RemoteFileEntry[];
}

export interface FileTransferProgress {
  transferId: string;
  direction: 'upload' | 'download';
  name: string;
  size: number;
  transferred: number;
  status: 'active' | 'done' | 'error' | 'cancelled';
}

export type RemoteSystemAction = 'cad' | 'lock' | 'sleep' | 'restart';

export interface ClipboardPayload {
  kind: 'text' | 'image' | 'empty';
  text?: string;
  imageBase64?: string;
}

export interface KeyDefinition {
  label: string;
  subLabel?: string;
  code: string;
  rustdeskKey: string;
  width?: number;
  isModifier?: ModifierKey;
  accent?: boolean;
}

export interface ShortcutPreset {
  id: string;
  label: string;
  keys: string[];
  description: string;
}
