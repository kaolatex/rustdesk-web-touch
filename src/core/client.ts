import type {
  ClipboardPayload,
  ConnectionParams,
  ConnectionPhase,
  FileListResult,
  FileTransferProgress,
  KeyInputPacket,
  MouseInputPacket,
  QualityPreset,
  RemoteFileEntry,
  RemoteFileRoot,
  RemoteSessionStats,
  RemoteSystemAction,
  ResolutionMode,
} from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';
import { getOrCreateClientDeviceId } from '../utils/storage';
import { encodeKeyPacket, encodeMousePacket } from './protocol';
import { DemoDesktopRenderer } from './demoDesktop';

const DEFAULT_SIGNAL_BASE = 'wss://rustdesk-touch-signal.kaov8v5.workers.dev';

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const FILE_CHUNK_SIZE = 32768;
const FILE_BACKPRESSURE_HIGH = 262144;
const MOBILE_MAX_DOWNLOAD_BYTES = 250 * 1024 * 1024;
const BLOB_REVOKE_DELAY_MS = 300_000;

const CLIPBOARD_IMG_CHUNK_SIZE = 24576;
const CLIPBOARD_IMG_BACKPRESSURE_HIGH = 131072;
const CLIPBOARD_IMG_MAX_BASE64_LEN = 8_000_000;

const PONG_WATCHDOG_TIMEOUT_MS = 7000;
const KEYFRAME_REQ_COOLDOWN_MS = 400;

function isMobileOrIosBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIosIpad =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return isIosIpad || /Android|Mobile|Tablet/i.test(ua);
}

export interface ControlStateUpdate {
  privacyCurtain?: boolean;
  hostInputLocked?: boolean;
  audioEnabled?: boolean;
  audioAvailable?: boolean;
  qualityPreset?: QualityPreset;
  source?: 'audio' | 'privacy_curtain' | 'host_input_lock' | 'sync';
  ok?: boolean;
}

export interface ClientCallbacks {
  onPhaseChange: (phase: ConnectionPhase, detail?: string) => void;
  onStatsUpdate: (stats: RemoteSessionStats) => void;
  onError: (message: string) => void;
  onClipboardData?: (payload: ClipboardPayload) => void;
  onUnexpectedDisconnect?: () => void;
  onHostMetadata?: (meta: { macAddresses?: string[] }) => void;
  onControlStateChange?: (state: ControlStateUpdate) => void;
  onVideoModeChange?: (mode: 'canvas' | 'video') => void;
  onFileList?: (res: FileListResult) => void;
  onFileProgress?: (prog: FileTransferProgress) => void;
  onFileError?: (msg: string) => void;
}

function generateRandomHex(byteCount: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(byteCount);
    crypto.getRandomValues(bytes);
    return Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  let out = '';
  for (let i = 0; i < byteCount; i++) {
    out += Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0');
  }
  return out;
}

async function computeSha256Hex(input: string): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle?.digest) {
    return null;
  }
  try {
    const encoded = new TextEncoder().encode(input);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

function extractSdpFingerprint(sdp: string): string | undefined {
  const match = sdp.match(/a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)/i);
  return match?.[1]?.toUpperCase();
}

function hasTurnIceServer(servers: RTCIceServer[]): boolean {
  for (const s of servers) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    for (const u of urls) {
      if (typeof u === 'string' && /^turns?:/i.test(u.trim())) {
        return true;
      }
    }
  }
  return false;
}

function toHttpSignalBase(signalBase?: string): string {
  const raw = (signalBase || DEFAULT_SIGNAL_BASE).replace(/\/+$/, '');
  const stripped = raw.replace(/\/ws\/room\/.*$/, '');
  if (stripped.startsWith('wss://')) return `https://${stripped.slice(6)}`;
  if (stripped.startsWith('ws://')) return `http://${stripped.slice(5)}`;
  if (stripped.startsWith('https://') || stripped.startsWith('http://')) return stripped;
  return `https://${stripped}`;
}

export async function triggerWakeOnLan(
  signalBase: string | undefined,
  remoteId: string,
  macAddresses?: string[]
): Promise<{ ok: boolean; relayedPeers: number; macCount: number }> {
  const cleanId = remoteId.replace(/\s+/g, '').trim();
  const httpBase = toHttpSignalBase(signalBase);
  try {
    const resp = await fetch(`${httpBase}/api/wol/${encodeURIComponent(cleanId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(
        macAddresses && macAddresses.length > 0 ? { macAddresses } : {}
      ),
    });
    if (!resp.ok) {
      return { ok: false, relayedPeers: 0, macCount: macAddresses?.length ?? 0 };
    }
    const data = (await resp.json()) as {
      ok?: boolean;
      relayedPeers?: number;
      macCount?: number;
    };
    return {
      ok: Boolean(data.ok),
      relayedPeers: Number(data.relayedPeers ?? 0),
      macCount: Number(data.macCount ?? macAddresses?.length ?? 0),
    };
  } catch {
    return { ok: false, relayedPeers: 0, macCount: macAddresses?.length ?? 0 };
  }
}

interface DownloadBufferState {
  transferId: string;
  name: string;
  size: number;
  transferred: number;
  chunks: Uint8Array[];
  cancelled: boolean;
  lastEmitAt: number;
}

interface UploadTransferState {
  name: string;
  size: number;
  transferred: number;
  cancelled: boolean;
  failed: boolean;
  awaitingAck: boolean;
  resolveAck?: () => void;
}

interface IncomingClipboardImageState {
  totalChunks: number;
  totalLength: number;
  chunks: string[];
  received: number;
  startedAt: number;
}

/**
 * Universal WebRTC P2P RustDesk Touch Client (v1.2.3 Hardened Runtime Engine)
 * - Uses Cloudflare Workers Durable Objects for 1-second SDP/ICE signaling + dynamic TURN credentials
 * - Streams 0ms WebCodecs H.264 Annex-B (with automatic <video> fallback) + WASAPI Opus system audio
 * - Sends Mouse, Scroll, Dual Keyboard, Chunked Rich Clipboard, File Transfer & Security Controls over DataChannels
 */
export class RustDeskWebClient {
  private signalWs: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private dcFast: RTCDataChannel | null = null;
  private dcVideo: RTCDataChannel | null = null;
  private dcFile: RTCDataChannel | null = null;
  private videoDecoder: VideoDecoder | null = null;
  private configuredCodec = '';
  private configuredW = 0;
  private configuredH = 0;
  private chunkTs = 0;
  private activeWebCodecs = false;
  private webCodecsFallbackTriggered = false;
  private videoDecoderErrors = 0;
  private lastKeyframeReqAt = 0;
  private webCodecsConfigChecked = new Map<string, boolean>();
  private annexParts: Uint8Array[] = [];
  private annexIsKey = false;
  private annexW = 0;
  private annexH = 0;

  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private video: HTMLVideoElement | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private audioStream: MediaStream | null = null;

  private callbacks: ClientCallbacks;
  private demoRenderer: DemoDesktopRenderer | null = null;
  private demoRafId: number | null = null;
  private statsInterval: number | null = null;
  private connectTimeoutId: number | null = null;
  private approvalCountdownId: number | null = null;
  private offerStartDelayId: number | null = null;

  private receivedAuthNonce: string | null = null;
  private authNonceRetried = false;
  private authChallengePromise: Promise<string | null> | null = null;
  private resolveAuthChallenge: ((nonce: string | null) => void) | null = null;

  private remoteWidth = 1280;
  private remoteHeight = 720;
  private displayIndex = 0;
  private displayCount = 1;
  private decoderMode: string = MESSAGES.telemetry.decoderWebRtcVideo;
  private hostVersion: string | undefined = undefined;
  private qualityPreset: QualityPreset = 'balanced';
  private audioEnabled = false;
  private audioAvailable = false;
  private e2eFingerprint: string | undefined = undefined;
  private turnConfigured = false;
  private isRelay = false;
  private dynamicIceServers: RTCIceServer[] = [];

  private lastConnectParams: ConnectionParams | null = null;
  private forceRelayMode = false;
  private relayRetried = false;
  private hasConnectedOnce = false;

  private frameCounter = 0;
  private lastVideoFrames = 0;
  private lastPingAt = 0;
  private lastPongAt = 0;
  private latencyMs = 0;
  private hasKernelRtt = false;
  private routeLabel: string = MESSAGES.telemetry.routeNatP2p;
  private isDemo = false;
  private closed = false;
  private disconnectNotified = false;
  private lastMoveSentAt = 0;

  private activeUploads = new Map<string, UploadTransferState>();
  private activeDownloads = new Map<string, DownloadBufferState>();
  private cancelledDownloads = new Set<string>();
  private incomingClipboardImages = new Map<string, IncomingClipboardImageState>();
  private uploadQueue: Promise<void> = Promise.resolve();

  constructor(callbacks: ClientCallbacks) {
    this.callbacks = callbacks;
  }

  public attachMedia(canvas: HTMLCanvasElement | null, video: HTMLVideoElement | null) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d', { alpha: false }) : null;
    this.video = video;
    if (this.canvas) {
      if (this.canvas.width !== this.remoteWidth) this.canvas.width = this.remoteWidth;
      if (this.canvas.height !== this.remoteHeight) this.canvas.height = this.remoteHeight;
    }
  }

  public attachAudio(audio: HTMLAudioElement | null) {
    this.audioEl = audio;
    if (this.audioEl && this.audioStream) {
      this.audioEl.srcObject = this.audioStream;
      this.audioEl.muted = !this.audioEnabled;
    }
  }

  public connect(params: ConnectionParams) {
    this.relayRetried = false;
    this.connectInternal(params, false);
  }

  public retryViaRelay(params: ConnectionParams) {
    this.relayRetried = true;
    this.connectInternal(params, true);
  }

  private buildIceServers(params: ConnectionParams, extra?: RTCIceServer[]): RTCIceServer[] {
    const merged: RTCIceServer[] = [...DEFAULT_ICE_SERVERS];
    if (Array.isArray(extra)) {
      for (const s of extra) {
        if (s && s.urls) merged.push(s);
      }
    }
    const turnUrl = params.server.turnUrl?.trim();
    if (turnUrl) {
      const customTurn: RTCIceServer = { urls: turnUrl };
      if (params.server.turnUsername?.trim()) {
        customTurn.username = params.server.turnUsername.trim();
      }
      if (params.server.turnCredential) {
        customTurn.credential = params.server.turnCredential;
      }
      merged.push(customTurn);
    }
    this.turnConfigured = hasTurnIceServer(merged);
    return merged;
  }

  private resetConnectTimer(timeoutMs: number, cleanId: string) {
    if (this.connectTimeoutId !== null) {
      window.clearTimeout(this.connectTimeoutId);
    }
    this.connectTimeoutId = window.setTimeout(() => {
      this.connectTimeoutId = null;
      if (!this.closed && !(this.pc?.connectionState === 'connected' && this.dc?.readyState === 'open')) {
        this.clearApprovalCountdown();
        this.callbacks.onPhaseChange('error');
        this.callbacks.onError(MESSAGES.errors.timeout(cleanId));
        this.cleanupWebRTC();
      }
    }, timeoutMs);
  }

  private clearConnectTimer() {
    if (this.connectTimeoutId !== null) {
      window.clearTimeout(this.connectTimeoutId);
      this.connectTimeoutId = null;
    }
  }

  private connectInternal(
    params: ConnectionParams,
    forceRelay: boolean,
    preserveNonceRetry = false
  ) {
    this.disconnect();
    if (!preserveNonceRetry) this.authNonceRetried = false;
    this.closed = false;
    this.disconnectNotified = false;
    this.lastConnectParams = params;
    this.forceRelayMode = forceRelay;
    this.hasConnectedOnce = false;
    this.isDemo = Boolean(params.demoMode);
    this.displayIndex = 0;
    this.displayCount = 1;
    this.hostVersion = undefined;
    this.qualityPreset = 'balanced';
    this.audioEnabled = false;
    this.audioAvailable = false;
    this.e2eFingerprint = undefined;
    this.dynamicIceServers = [];
    this.isRelay = forceRelay;
    this.turnConfigured = Boolean(params.server.turnUrl?.trim());
    this.receivedAuthNonce = null;
    this.authChallengePromise = new Promise<string | null>((resolve) => {
      this.resolveAuthChallenge = resolve;
    });
    this.routeLabel = this.isDemo
      ? MESSAGES.telemetry.routeSandbox
      : forceRelay
      ? MESSAGES.telemetry.routeTurnRelay
      : MESSAGES.telemetry.routeNatP2p;
    this.decoderMode = this.isDemo
      ? MESSAGES.telemetry.decoderSandbox
      : MESSAGES.telemetry.decoderWebRtcVideo;
    this.callbacks.onVideoModeChange?.(this.isDemo ? 'canvas' : 'video');

    if (this.isDemo) {
      this.startDemoSession();
      return;
    }

    const cleanId = params.remoteId.replace(/\s+/g, '').trim();
    const signalBase = (params.server.wsGatewayUrl || DEFAULT_SIGNAL_BASE).replace(/\/+$/, '');
    const wsUrl = signalBase.includes('/ws/room/')
      ? signalBase
      : `${signalBase}/ws/room/${encodeURIComponent(cleanId)}?role=client`;

    this.callbacks.onPhaseChange(
      'resolving',
      forceRelay
        ? MESSAGES.session.details.retryingRelay
        : MESSAGES.session.details.resolvingHost(cleanId)
    );

    const ws = new WebSocket(wsUrl);
    this.signalWs = ws;

    this.resetConnectTimer(15000, cleanId);

    let offerStarted = false;
    const launchOffer = async () => {
      if (offerStarted || this.closed || this.signalWs !== ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      offerStarted = true;
      if (this.offerStartDelayId !== null) {
        window.clearTimeout(this.offerStartDelayId);
        this.offerStartDelayId = null;
      }
      try {
        await this.startWebRTCOffer(ws, cleanId, params, forceRelay);
      } catch {
        if (this.closed || this.signalWs !== ws) return;
        this.clearConnectTimer();
        this.callbacks.onPhaseChange('error');
        this.callbacks.onError(MESSAGES.errors.webrtcInitFailed);
      }
    };

    ws.onopen = () => {
      if (this.closed || this.signalWs !== ws) return;
      try {
        ws.send(JSON.stringify({ type: 'request_challenge' }));
      } catch {
        // Host will still issue a challenge on client_joined
      }
      // Wait briefly for signaling worker's immediate room_status (carries dynamic TURN iceServers)
      this.offerStartDelayId = window.setTimeout(() => {
        this.offerStartDelayId = null;
        void launchOffer();
      }, 350);
    };

    ws.onmessage = async (ev) => {
      if (this.closed || this.signalWs !== ws) return;
      if (typeof ev.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'auth_challenge') {
        const nonce = typeof msg.authNonce === 'string' ? msg.authNonce.trim() : '';
        if (nonce) {
          this.receivedAuthNonce = nonce;
          this.resolveAuthChallenge?.(nonce);
          this.resolveAuthChallenge = null;
        }
        return;
      }

      if (msg.type === 'room_status') {
        if (Array.isArray(msg.iceServers)) {
          this.dynamicIceServers = msg.iceServers as RTCIceServer[];
          this.turnConfigured = hasTurnIceServer(
            this.buildIceServers(params, this.dynamicIceServers)
          );
        }
        if (msg.hostOnline === false) {
          this.clearConnectTimer();
          if (this.offerStartDelayId !== null) {
            window.clearTimeout(this.offerStartDelayId);
            this.offerStartDelayId = null;
          }
          this.callbacks.onPhaseChange('error');
          this.callbacks.onError(MESSAGES.errors.hostOffline(cleanId));
          ws.close();
          return;
        }
        void launchOffer();
        return;
      }

      if (msg.type === 'ice_servers' && Array.isArray(msg.iceServers)) {
        this.dynamicIceServers = msg.iceServers as RTCIceServer[];
        this.turnConfigured = hasTurnIceServer(
          this.buildIceServers(params, this.dynamicIceServers)
        );
        return;
      }

      if (msg.type === 'waiting_approval') {
        const rawTimeout =
          typeof msg.timeoutSec === 'number'
            ? msg.timeoutSec
            : typeof msg.timeout === 'number'
            ? msg.timeout
            : 30;
        const timeoutSec = Math.max(5, Math.min(120, Math.round(rawTimeout)));
        this.resetConnectTimer((timeoutSec + 5) * 1000, cleanId);
        this.startApprovalCountdown(timeoutSec);
        return;
      }

      if (msg.type === 'error') {
        this.clearConnectTimer();
        this.clearApprovalCountdown();
        this.callbacks.onPhaseChange('error');
        const code = String(msg.code ?? '').toLowerCase();
        const rawErr = String(msg.message ?? '');
        if (code === 'rate_limited' || /rate.?limit|lockout|ระงับชั่วคราว/i.test(rawErr)) {
          this.callbacks.onError(MESSAGES.errors.rateLimited);
        } else if (code === 'whitelist_blocked' || /whitelist|อนุญาต/i.test(rawErr)) {
          this.callbacks.onError(MESSAGES.errors.whitelistBlocked);
        } else if (
          code === 'rejected' ||
          code === 'approval_rejected' ||
          /reject|ปฏิเสธ/i.test(rawErr)
        ) {
          this.callbacks.onError(MESSAGES.errors.approvalRejected);
        } else if (code === 'approval_timeout' || /approval.?timeout|หมดเวลารอ/i.test(rawErr)) {
          this.callbacks.onError(MESSAGES.errors.approvalTimeout);
        } else if (code === 'auth_nonce_invalid') {
          if (!this.authNonceRetried && this.lastConnectParams) {
            this.authNonceRetried = true;
            this.connectInternal(this.lastConnectParams, forceRelay, true);
            return;
          }
          this.callbacks.onError(MESSAGES.errors.genericAuthFailed);
        } else if (code === 'wrong_password' || /password|รหัสผ่าน/i.test(rawErr)) {
          this.callbacks.onError(MESSAGES.errors.wrongPassword);
        } else if (code === 'host_offline' || /offline|not found|ไม่ออนไลน์|ไม่พบ/i.test(rawErr)) {
          this.callbacks.onError(MESSAGES.errors.hostOffline(cleanId));
        } else {
          this.callbacks.onError(MESSAGES.errors.genericAuthFailed);
        }
        this.cleanupWebRTC();
        return;
      }

      if (msg.type === 'auth_answer' && this.pc && typeof msg.sdp === 'string') {
        const currentPc = this.pc;
        this.clearApprovalCountdown();
        if (typeof msg.width === 'number' && typeof msg.height === 'number') {
          this.remoteWidth = msg.width;
          this.remoteHeight = msg.height;
          if (this.canvas) {
            if (this.canvas.width !== msg.width) this.canvas.width = msg.width;
            if (this.canvas.height !== msg.height) this.canvas.height = msg.height;
          }
        }
        if (typeof msg.displayCount === 'number' && msg.displayCount > 0) {
          this.displayCount = msg.displayCount;
        }
        if (typeof msg.displayIndex === 'number' && msg.displayIndex >= 0) {
          this.displayIndex = msg.displayIndex;
        }
        if (typeof msg.hostVersion === 'string') {
          this.hostVersion = msg.hostVersion;
        } else if (typeof msg.version === 'string') {
          this.hostVersion = msg.version;
        }
        if (typeof msg.audioAvailable === 'boolean') {
          this.audioAvailable = msg.audioAvailable;
        }
        if (
          msg.quality === 'high' ||
          msg.quality === 'balanced' ||
          msg.quality === 'low' ||
          msg.quality === 'auto'
        ) {
          this.qualityPreset = msg.quality;
        }
        if (Array.isArray(msg.macAddresses)) {
          const macs = msg.macAddresses
            .filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
          if (macs.length > 0) {
            this.callbacks.onHostMetadata?.({ macAddresses: macs });
          }
        }
        if (typeof msg.e2eFingerprint === 'string' && msg.e2eFingerprint.trim()) {
          this.e2eFingerprint = msg.e2eFingerprint.trim().toUpperCase();
        } else {
          this.e2eFingerprint = extractSdpFingerprint(msg.sdp);
        }

        this.callbacks.onControlStateChange?.({
          audioAvailable: this.audioAvailable,
          audioEnabled: this.audioEnabled,
          qualityPreset: this.qualityPreset,
          source: 'sync',
        });

        this.activeWebCodecs = Boolean(msg.webcodecs) && !this.webCodecsFallbackTriggered;
        this.decoderMode = this.activeWebCodecs
          ? MESSAGES.telemetry.decoderWebCodecsHw
          : MESSAGES.telemetry.decoderWebRtcVideo;
        this.callbacks.onVideoModeChange?.(this.activeWebCodecs ? 'canvas' : 'video');
        this.callbacks.onPhaseChange(
          'authenticating',
          forceRelay
            ? MESSAGES.session.details.retryingRelay
            : MESSAGES.session.details.negotiatingP2p
        );
        this.emitStats(0);
        // Keep connect timer active for ICE/DTLS establishment (cleared only on dc.onopen or connected)
        this.resetConnectTimer(15000, cleanId);
        // Prioritize IPv4 private LAN host candidates (192.168.x.x / 10.x.x.x) over IPv6/srflx
        // so Safari/Chrome on the same Wi-Fi picks 2-4ms L2 IPv4 LAN instead of slow IPv6/NAT routing.
        const prioritizedSdp = msg.sdp
          .split('\r\n')
          .map((line) => {
            if (!line.startsWith('a=candidate:')) return line;
            const parts = line.split(' ');
            // Format: a=candidate:<foundation> <comp> <proto> <priority> <ip> <port> typ <type> ...
            if (parts.length >= 8 && parts[7] === 'host') {
              const ip = parts[4];
              const isIPv6 = ip.includes(':');
              if (isIPv6) {
                parts[3] = '1900000000';
                return parts.join(' ');
              }
            }
            return line;
          })
          .join('\r\n');

        await currentPc.setRemoteDescription({ type: 'answer', sdp: prioritizedSdp });
        if (this.closed || this.pc !== currentPc) return;
        return;
      }

      if (msg.type === 'ice' && this.pc && msg.candidate) {
        const currentPc = this.pc;
        try {
          await currentPc.addIceCandidate(msg.candidate as RTCIceCandidateInit);
        } catch {
          // Ignore late ICE candidates
        }
      }
    };

    ws.onerror = () => {
      if (this.closed || this.signalWs !== ws) return;
      this.clearConnectTimer();
      this.clearApprovalCountdown();
      this.callbacks.onPhaseChange('error');
      this.callbacks.onError(MESSAGES.errors.signalingUnreachable);
    };
  }

  private startApprovalCountdown(initialSeconds: number) {
    this.clearApprovalCountdown();
    let remaining = initialSeconds;
    this.callbacks.onPhaseChange(
      'waiting_approval',
      MESSAGES.session.details.waitingApproval(remaining)
    );
    this.approvalCountdownId = window.setInterval(() => {
      if (this.closed) {
        this.clearApprovalCountdown();
        return;
      }
      remaining = Math.max(0, remaining - 1);
      this.callbacks.onPhaseChange(
        'waiting_approval',
        MESSAGES.session.details.waitingApproval(remaining)
      );
      if (remaining === 0) {
        this.clearApprovalCountdown();
      }
    }, 1000);
  }

  private clearApprovalCountdown() {
    if (this.approvalCountdownId !== null) {
      window.clearInterval(this.approvalCountdownId);
      this.approvalCountdownId = null;
    }
  }

  private async startWebRTCOffer(
    ws: WebSocket,
    cleanId: string,
    params: ConnectionParams,
    forceRelay: boolean
  ) {
    const iceServers = this.buildIceServers(params, this.dynamicIceServers);
    const rtcConfig: RTCConfiguration = {
      iceServers,
      iceTransportPolicy: forceRelay ? 'relay' : 'all',
    };
    const pc = new RTCPeerConnection(rtcConfig);
    this.pc = pc;

    // Request receiving 60 FPS desktop video track & WASAPI loopback system audio track from host
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });

    // Reliable DataChannel for clicks, keyboard, shortcuts, quality, audio & security controls
    const dc = pc.createDataChannel('input', { ordered: true });
    this.dc = dc;

    // Unordered, 0-retransmit UDP-speed DataChannel for mouse moves & ping (zero HoL blocking!)
    const dcFast = pc.createDataChannel('fast', { ordered: false, maxRetransmits: 0 });
    this.dcFast = dcFast;

    // 0ms WebCodecs H.264 Annex-B binary DataChannel (bypasses 150-300ms browser <video> jitter buffer!)
    const canUseWebCodecs = typeof VideoDecoder !== 'undefined';
    if (canUseWebCodecs) {
      const dcVideo = pc.createDataChannel('video', { ordered: true });
      dcVideo.binaryType = 'arraybuffer';
      dcVideo.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          this.handleAnnexBFrame(ev.data);
        }
      };
      this.dcVideo = dcVideo;
    }

    // Reliable Ordered DataChannel for Bidirectional File Transfer Manager
    const dcFile = pc.createDataChannel('file', { ordered: true });
    dcFile.binaryType = 'arraybuffer';
    dcFile.onmessage = (ev) => {
      this.handleFileChannelMessage(ev);
    };
    this.dcFile = dcFile;

    dc.onopen = () => {
      if (this.closed || this.pc !== pc) return;
      this.clearConnectTimer();
      this.hasConnectedOnce = true;
      this.disconnectNotified = false;
      this.lastPongAt = performance.now();
      this.clearApprovalCountdown();
      this.callbacks.onPhaseChange('connected');
      this.emitStats(0);
      this.startStatsLoop();
      // Close signaling socket once P2P DataChannel is live
      if (this.signalWs && this.signalWs.readyState === WebSocket.OPEN) {
        this.signalWs.close(1000, 'P2P established');
      }
    };

    const handleDcMessage = (ev: MessageEvent) => {
      if (this.closed || this.pc !== pc) return;
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as Record<string, unknown>;
        if (msg.type === 'pong') {
          this.lastPongAt = performance.now();
          if (this.lastPingAt > 0 && !this.hasKernelRtt) {
            this.latencyMs = Math.max(0, Math.round(performance.now() - this.lastPingAt));
          }
        } else if (
          msg.type === 'resolution_changed' &&
          typeof msg.width === 'number' &&
          typeof msg.height === 'number'
        ) {
          this.remoteWidth = msg.width;
          this.remoteHeight = msg.height;
          this.emitStats(this.frameCounter);
        } else if (msg.type === 'display_changed') {
          if (typeof msg.index === 'number' && msg.index >= 0) {
            this.displayIndex = msg.index;
          } else if (typeof msg.displayIndex === 'number' && msg.displayIndex >= 0) {
            this.displayIndex = msg.displayIndex;
          }
          if (typeof msg.count === 'number' && msg.count > 0) {
            this.displayCount = msg.count;
          } else if (typeof msg.displayCount === 'number' && msg.displayCount > 0) {
            this.displayCount = msg.displayCount;
          }
          if (typeof msg.width === 'number' && typeof msg.height === 'number') {
            this.remoteWidth = msg.width;
            this.remoteHeight = msg.height;
          }
          this.emitStats(this.frameCounter);
        } else if (msg.type === 'clipboard_img_start') {
          const transferId = String(msg.transferId ?? '').trim();
          const totalChunks = Number(msg.totalChunks ?? 0);
          const totalLength = Number(msg.totalLength ?? 0);
          if (
            transferId &&
            Number.isInteger(totalChunks) &&
            totalChunks > 0 &&
            totalChunks <= 512 &&
            totalLength > 0 &&
            totalLength <= CLIPBOARD_IMG_MAX_BASE64_LEN
          ) {
            const now = Date.now();
            for (const [id, entry] of this.incomingClipboardImages.entries()) {
              if (now - entry.startedAt > 30_000) {
                this.incomingClipboardImages.delete(id);
              }
            }
            if (this.incomingClipboardImages.size >= 4) {
              const oldestKey = this.incomingClipboardImages.keys().next().value;
              if (oldestKey) this.incomingClipboardImages.delete(oldestKey);
            }
            this.incomingClipboardImages.set(transferId, {
              totalChunks,
              totalLength,
              chunks: new Array<string>(totalChunks),
              received: 0,
              startedAt: now,
            });
          }
        } else if (msg.type === 'clipboard_img_chunk') {
          const transferId = String(msg.transferId ?? '').trim();
          const index = Number(msg.index);
          const chunk = typeof msg.chunk === 'string' ? msg.chunk : '';
          const entry = transferId ? this.incomingClipboardImages.get(transferId) : undefined;
          if (
            entry &&
            Number.isInteger(index) &&
            index >= 0 &&
            index < entry.totalChunks &&
            chunk.length > 0
          ) {
            if (entry.chunks[index] === undefined) {
              entry.received += 1;
            }
            entry.chunks[index] = chunk;
          }
        } else if (msg.type === 'clipboard_img_end') {
          const transferId = String(msg.transferId ?? '').trim();
          const entry = transferId ? this.incomingClipboardImages.get(transferId) : undefined;
          if (transferId) {
            this.incomingClipboardImages.delete(transferId);
          }
          if (entry && entry.received === entry.totalChunks) {
            const imageBase64 = entry.chunks.join('');
            if (
              imageBase64.length > 0 &&
              imageBase64.length <= CLIPBOARD_IMG_MAX_BASE64_LEN
            ) {
              this.callbacks.onClipboardData?.({
                kind: 'image',
                imageBase64,
              });
            }
          }
        } else if (msg.type === 'clipboard_data') {
          const kind = String(msg.kind ?? '').toLowerCase();
          if (
            (kind === 'image' || typeof msg.imageBase64 === 'string') &&
            typeof msg.imageBase64 === 'string' &&
            msg.imageBase64.length > 0
          ) {
            this.callbacks.onClipboardData?.({
              kind: 'image',
              imageBase64: msg.imageBase64,
            });
          } else if (typeof msg.text === 'string' && msg.text.length > 0) {
            this.callbacks.onClipboardData?.({
              kind: 'text',
              text: msg.text,
            });
          } else {
            this.callbacks.onClipboardData?.({ kind: 'empty' });
          }
        } else if (msg.type === 'quality_changed') {
          const preset = msg.preset ?? msg.quality;
          if (
            preset === 'auto' ||
            preset === 'high' ||
            preset === 'balanced' ||
            preset === 'low'
          ) {
            this.qualityPreset = preset;
            this.callbacks.onControlStateChange?.({ qualityPreset: preset, source: 'sync' });
            this.emitStats(this.frameCounter);
          }
        } else if (msg.type === 'audio_state' || msg.type === 'audio_changed') {
          if (typeof msg.available === 'boolean') {
            this.audioAvailable = msg.available;
          }
          if (msg.ok === false) {
            this.audioEnabled = false;
            if (this.audioEl) this.audioEl.muted = true;
            this.callbacks.onControlStateChange?.({
              audioAvailable: this.audioAvailable,
              audioEnabled: false,
              source: 'audio',
              ok: false,
            });
          } else {
            if (typeof msg.enabled === 'boolean') {
              this.audioEnabled = msg.enabled;
              if (this.audioEl) {
                this.audioEl.muted = !this.audioEnabled;
                if (this.audioEnabled && this.audioEl.srcObject) {
                  this.audioEl.play().catch(() => {
                    // Safari autoplay restriction handled when user toggles audio
                  });
                }
              }
            }
            this.callbacks.onControlStateChange?.({
              audioAvailable: this.audioAvailable,
              audioEnabled: this.audioEnabled,
              source: 'audio',
              ok: true,
            });
          }
          this.emitStats(this.frameCounter);
        } else if (
          msg.type === 'privacy_curtain_state' ||
          msg.type === 'privacy_curtain_changed' ||
          msg.type === 'privacy_state'
        ) {
          if (msg.ok === false) {
            this.callbacks.onControlStateChange?.({
              privacyCurtain: false,
              source: 'privacy_curtain',
              ok: false,
            });
          } else if (typeof msg.enabled === 'boolean') {
            this.callbacks.onControlStateChange?.({
              privacyCurtain: msg.enabled,
              source: 'privacy_curtain',
              ok: true,
            });
          }
        } else if (
          msg.type === 'host_input_lock_state' ||
          msg.type === 'host_input_lock_changed'
        ) {
          if (msg.ok === false) {
            this.callbacks.onControlStateChange?.({
              hostInputLocked: false,
              source: 'host_input_lock',
              ok: false,
            });
          } else if (typeof msg.locked === 'boolean' || typeof msg.enabled === 'boolean') {
            this.callbacks.onControlStateChange?.({
              hostInputLocked: Boolean(msg.locked ?? msg.enabled),
              source: 'host_input_lock',
              ok: true,
            });
          }
        } else if (msg.type === 'control_state') {
          const update: ControlStateUpdate = { source: 'sync' };
          if (typeof msg.privacyCurtain === 'boolean') {
            update.privacyCurtain = msg.privacyCurtain;
          }
          if (typeof msg.hostInputLocked === 'boolean') {
            update.hostInputLocked = msg.hostInputLocked;
          }
          if (typeof msg.audioAvailable === 'boolean') {
            this.audioAvailable = msg.audioAvailable;
            update.audioAvailable = msg.audioAvailable;
          }
          if (typeof msg.audioEnabled === 'boolean') {
            this.audioEnabled = msg.audioEnabled;
            update.audioEnabled = msg.audioEnabled;
          }
          if (
            msg.qualityPreset === 'auto' ||
            msg.qualityPreset === 'high' ||
            msg.qualityPreset === 'balanced' ||
            msg.qualityPreset === 'low'
          ) {
            this.qualityPreset = msg.qualityPreset;
            update.qualityPreset = msg.qualityPreset;
          }
          this.callbacks.onControlStateChange?.(update);
          this.emitStats(this.frameCounter);
        }
      } catch {
        // Ignore malformed control packets
      }
    };

    dc.onmessage = handleDcMessage;
    dcFast.onmessage = handleDcMessage;

    pc.ontrack = (event) => {
      if (this.closed || this.pc !== pc) return;
      if (event.track.kind === 'audio') {
        // Dedicated system audio pipeline — NEVER touches this.video!
        const audioStream = event.streams[0] || new MediaStream([event.track]);
        this.audioStream = audioStream;
        this.audioAvailable = true;
        if (this.audioEl) {
          this.audioEl.srcObject = audioStream;
          this.audioEl.muted = !this.audioEnabled;
          if (this.audioEnabled) {
            this.audioEl.play().catch(() => {
              // Safari autoplay restriction handled when user toggles audio
            });
          }
        }
        this.callbacks.onControlStateChange?.({
          audioAvailable: true,
          audioEnabled: this.audioEnabled,
          source: 'sync',
        });
        this.emitStats(this.frameCounter);
        return;
      }

      if (event.track.kind === 'video') {
        // Disable browser's hidden 100-200ms WebRTC video jitter/playout buffer for ~0ms display!
        const receiver = event.receiver as RTCRtpReceiver & {
          playoutDelayHint?: number;
          jitterBufferTarget?: number;
        };
        try {
          if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0;
          if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
        } catch {
          // Ignore unsupported browser hints
        }

        const stream = event.streams[0] || new MediaStream([event.track]);
        if (this.video) {
          this.video.srcObject = stream;
          this.video.play().catch(() => {
            // Autoplay muted retry handled by browser
          });
        }
      }
    };

    pc.onicecandidate = (event) => {
      if (this.closed || this.pc !== pc) return;
      if (event.candidate && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'ice',
            candidate: event.candidate.toJSON(),
          })
        );
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.closed || this.pc !== pc) return;
      if (pc.connectionState === 'connected') {
        this.clearConnectTimer();
        this.hasConnectedOnce = true;
        this.disconnectNotified = false;
        this.callbacks.onPhaseChange('connected');
        this.startStatsLoop();
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        // Automatic Direct P2P -> Forced TURN Relay failover on initial symmetric-NAT failure
        if (
          pc.connectionState === 'failed' &&
          !this.hasConnectedOnce &&
          !this.forceRelayMode &&
          !this.relayRetried &&
          this.turnConfigured &&
          this.lastConnectParams
        ) {
          const retryParams = this.lastConnectParams;
          this.relayRetried = true;
          this.callbacks.onPhaseChange('authenticating', MESSAGES.session.details.retryingRelay);
          this.connectInternal(retryParams, true);
          return;
        }

        if (this.disconnectNotified) return;
        this.disconnectNotified = true;
        if (this.callbacks.onUnexpectedDisconnect) {
          this.callbacks.onUnexpectedDisconnect();
        } else {
          this.callbacks.onPhaseChange('error');
          this.callbacks.onError(MESSAGES.errors.p2pDisconnected);
        }
      }
    };

    const offer = await pc.createOffer();
    if (this.closed || this.pc !== pc) return;

    // Raise SDP bandwidth ceiling to 8 Mbps for razor-sharp 1080p desktop text
    const highBitrateSdp = (offer.sdp ?? '').replace(
      /(m=video[^\r\n]+\r\n)/,
      '$1b=AS:8000\r\n'
    );
    await pc.setLocalDescription({ type: 'offer', sdp: highBitrateSdp });
    if (this.closed || this.pc !== pc) return;

    // Wait for Host-issued auth_challenge nonce (up to 2000ms) IN PARALLEL with ICE gathering (1200ms)
    const challengeWait = this.receivedAuthNonce
      ? Promise.resolve(this.receivedAuthNonce)
      : Promise.race<string | null>([
          this.authChallengePromise ?? Promise.resolve(null),
          new Promise<null>((resolve) => {
            window.setTimeout(() => {
              if (!this.receivedAuthNonce && ws.readyState === WebSocket.OPEN) {
                try {
                  ws.send(JSON.stringify({ type: 'request_challenge' }));
                } catch {
                  // ignore
                }
              }
            }, 800);
            window.setTimeout(() => resolve(null), 5000);
          }),
        ]);

    const iceWait = new Promise<void>((resolve) => {
      if (pc.iceGatheringState === 'complete') {
        resolve();
        return;
      }
      const timer = window.setTimeout(resolve, 1200);
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') {
          window.clearTimeout(timer);
          resolve();
        }
      };
    });

    const [hostNonce] = await Promise.all([challengeWait, iceWait]);
    if (this.closed || this.pc !== pc) return;

    const authNonce = hostNonce || this.receivedAuthNonce || '';
    const cleanPw = params.password.trim();
    let passwordHash: string | null = null;
    let passwordUpperHash: string | null = null;
    if (cleanPw) {
      if (!authNonce) {
        this.clearConnectTimer();
        this.callbacks.onPhaseChange('error');
        this.callbacks.onError(MESSAGES.errors.genericAuthFailed);
        this.cleanupWebRTC();
        return;
      }
      passwordHash = await computeSha256Hex(`${cleanId}:${authNonce}:${cleanPw}`);
      passwordUpperHash = await computeSha256Hex(
        `${cleanId}:${authNonce}:${cleanPw.toUpperCase()}`
      );
      if (this.closed || this.pc !== pc) return;
      if (!passwordHash) {
        this.clearConnectTimer();
        this.callbacks.onPhaseChange('error');
        this.callbacks.onError(MESSAGES.errors.genericAuthFailed);
        this.cleanupWebRTC();
        return;
      }
    }

    if (ws.readyState !== WebSocket.OPEN) return;

    this.callbacks.onPhaseChange(
      'authenticating',
      forceRelay
        ? MESSAGES.session.details.retryingRelay
        : MESSAGES.session.details.authenticatingPassword
    );

    const offerPayload: Record<string, unknown> = {
      type: 'auth_offer',
      authNonce,
      requestApproval: !cleanPw,
      clientDeviceId: getOrCreateClientDeviceId(),
      clientName: navigator.platform || 'Web Client',
      webcodecs: canUseWebCodecs,
      audio: true,
      forceRelay,
      sdp: pc.localDescription?.sdp ?? offer.sdp,
    };
    if (passwordHash) {
      offerPayload.passwordHash = passwordHash;
    }
    if (passwordUpperHash) {
      offerPayload.passwordUpperHash = passwordUpperHash;
    }

    ws.send(JSON.stringify(offerPayload));
  }

  private handleFileChannelMessage(ev: MessageEvent) {
    if (typeof ev.data === 'string') {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'file_list') {
        const rawRoots = Array.isArray(msg.roots) ? msg.roots : [];
        const roots: RemoteFileRoot[] = rawRoots
          .filter(
            (r): r is Record<string, unknown> =>
              Boolean(r) && typeof r === 'object'
          )
          .map((r) => ({
            label: String(r.label ?? r.name ?? r.path ?? ''),
            path: String(r.path ?? ''),
          }))
          .filter((r) => r.path.length > 0);

        const rawEntries = Array.isArray(msg.entries) ? msg.entries : [];
        const entries: RemoteFileEntry[] = rawEntries
          .filter(
            (e): e is Record<string, unknown> =>
              Boolean(e) && typeof e === 'object'
          )
          .map((e) => ({
            name: String(e.name ?? ''),
            path: String(e.path ?? ''),
            isDir: Boolean(e.isDir ?? e.is_dir),
            size: Number(e.size ?? 0),
            modifiedAt:
              typeof e.modifiedAt === 'number'
                ? e.modifiedAt
                : typeof e.modified_at === 'number'
                ? e.modified_at
                : undefined,
          }))
          .filter((e) => e.name.length > 0);

        this.callbacks.onFileList?.({
          path: String(msg.path ?? ''),
          parentPath:
            typeof msg.parentPath === 'string'
              ? msg.parentPath
              : typeof msg.parent === 'string'
              ? msg.parent
              : undefined,
          roots,
          entries,
        });
        return;
      }

      if (msg.type === 'file_download_start') {
        const transferId = String(msg.transferId ?? '').trim();
        if (!transferId) return;

        // Prevent resurrecting a download cancelled before file_download_start arrived
        if (this.cancelledDownloads.has(transferId)) {
          if (this.dcFile && this.dcFile.readyState === 'open') {
            this.dcFile.send(JSON.stringify({ type: 'file_cancel', transferId }));
          }
          return;
        }

        const existing = this.activeDownloads.get(transferId);
        const name = String(msg.name ?? existing?.name ?? 'download');
        const size = Number(msg.size ?? existing?.size ?? 0);

        // Mobile / iOS Safari Jetsam OOM guard (> 250 MB)
        if (isMobileOrIosBrowser() && size > MOBILE_MAX_DOWNLOAD_BYTES) {
          this.markDownloadCancelled(transferId);
          this.activeDownloads.delete(transferId);
          if (this.dcFile && this.dcFile.readyState === 'open') {
            this.dcFile.send(JSON.stringify({ type: 'file_cancel', transferId }));
          }
          this.callbacks.onFileProgress?.({
            transferId,
            direction: 'download',
            name,
            size,
            transferred: 0,
            status: 'error',
          });
          this.callbacks.onFileError?.(MESSAGES.errors.fileTooLargeMobile);
          return;
        }

        const state: DownloadBufferState = existing ?? {
          transferId,
          name,
          size,
          transferred: 0,
          chunks: [],
          cancelled: false,
          lastEmitAt: 0,
        };
        state.name = name;
        state.size = size;
        this.activeDownloads.set(transferId, state);
        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'download',
          name: state.name,
          size: state.size,
          transferred: state.transferred,
          status: 'active',
        });
        return;
      }

      if (msg.type === 'file_download_end') {
        const transferId = String(msg.transferId ?? '').trim();
        const dl = this.activeDownloads.get(transferId);
        if (!dl) return;
        this.activeDownloads.delete(transferId);
        if (dl.cancelled || this.cancelledDownloads.has(transferId)) return;

        try {
          const blob = new Blob(dl.chunks as BlobPart[], {
            type: 'application/octet-stream',
          });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = dl.name || 'download';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          window.setTimeout(() => URL.revokeObjectURL(url), BLOB_REVOKE_DELAY_MS);
        } catch {
          this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
        }

        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'download',
          name: dl.name,
          size: dl.size || dl.transferred,
          transferred: dl.size || dl.transferred,
          status: 'done',
        });
        return;
      }

      if (msg.type === 'file_upload_complete') {
        const transferId = String(msg.transferId ?? '').trim();
        const ul = transferId ? this.activeUploads.get(transferId) : undefined;
        if (ul) {
          this.activeUploads.delete(transferId);
          if (msg.ok === false) {
            ul.failed = true;
            this.callbacks.onFileProgress?.({
              transferId,
              direction: 'upload',
              name: ul.name,
              size: ul.size,
              transferred: ul.transferred,
              status: 'error',
            });
            this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
          } else {
            this.callbacks.onFileProgress?.({
              transferId,
              direction: 'upload',
              name: ul.name,
              size: ul.size,
              transferred: ul.size,
              status: 'done',
            });
          }
          ul.resolveAck?.();
        }
        return;
      }

      if (msg.type === 'file_error') {
        const transferId = typeof msg.transferId === 'string' ? msg.transferId : '';
        if (transferId) {
          const dl = this.activeDownloads.get(transferId);
          if (dl) {
            this.activeDownloads.delete(transferId);
            this.callbacks.onFileProgress?.({
              transferId,
              direction: 'download',
              name: dl.name,
              size: dl.size,
              transferred: dl.transferred,
              status: 'error',
            });
          }
          const ul = this.activeUploads.get(transferId);
          if (ul) {
            // Mark failed (NOT cancelled) so upload loop preserves status: 'error'
            ul.failed = true;
            this.activeUploads.delete(transferId);
            this.callbacks.onFileProgress?.({
              transferId,
              direction: 'upload',
              name: ul.name,
              size: ul.size,
              transferred: ul.transferred,
              status: 'error',
            });
            ul.resolveAck?.();
          }
        }
        this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
      }
      return;
    }

    if (ev.data instanceof ArrayBuffer) {
      if (ev.data.byteLength <= 8) return;
      const header = new Uint8Array(ev.data, 0, 8);
      const transferId = new TextDecoder().decode(header).replace(/\0+$/g, '').trim();
      const dl = this.activeDownloads.get(transferId);
      if (!dl || dl.cancelled || this.cancelledDownloads.has(transferId)) return;

      const chunk = new Uint8Array(ev.data.slice(8));
      dl.transferred += chunk.byteLength;

      if (isMobileOrIosBrowser() && dl.transferred > MOBILE_MAX_DOWNLOAD_BYTES) {
        dl.cancelled = true;
        this.markDownloadCancelled(transferId);
        this.activeDownloads.delete(transferId);
        if (this.dcFile && this.dcFile.readyState === 'open') {
          this.dcFile.send(JSON.stringify({ type: 'file_cancel', transferId }));
        }
        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'download',
          name: dl.name,
          size: dl.size,
          transferred: dl.transferred,
          status: 'error',
        });
        this.callbacks.onFileError?.(MESSAGES.errors.fileTooLargeMobile);
        return;
      }

      dl.chunks.push(chunk);

      const now = performance.now();
      if (now - dl.lastEmitAt >= 60 || (dl.size > 0 && dl.transferred >= dl.size)) {
        dl.lastEmitAt = now;
        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'download',
          name: dl.name,
          size: dl.size,
          transferred: dl.transferred,
          status: 'active',
        });
      }
    }
  }

  private extractAvcCodec(nalu: Uint8Array): string {
    for (let i = 0; i + 7 < Math.min(nalu.length, 64); i++) {
      if (nalu[i] === 0 && nalu[i + 1] === 0) {
        let spsOffset = -1;
        if (nalu[i + 2] === 1 && (nalu[i + 3] & 0x1f) === 7) spsOffset = i + 4;
        else if (nalu[i + 2] === 0 && nalu[i + 3] === 1 && (nalu[i + 4] & 0x1f) === 7)
          spsOffset = i + 5;
        if (spsOffset > 0 && spsOffset + 2 < nalu.length) {
          const hex = Array.from(nalu.subarray(spsOffset, spsOffset + 3))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
          return `avc1.${hex}`;
        }
      }
    }
    return 'avc1.42c028';
  }

  private requestKeyframeThrottled(): void {
    const now = performance.now();
    if (now - this.lastKeyframeReqAt < KEYFRAME_REQ_COOLDOWN_MS) return;
    this.lastKeyframeReqAt = now;
    this.requestKeyframe();
  }

  private fallbackToVideoElement(): void {
    this.activeWebCodecs = false;
    this.webCodecsFallbackTriggered = true;
    this.configuredCodec = '';
    this.configuredW = 0;
    this.configuredH = 0;
    this.annexParts.length = 0;
    if (this.videoDecoder) {
      try {
        if (this.videoDecoder.state !== 'closed') {
          this.videoDecoder.close();
        }
      } catch {
        // ignore
      }
      this.videoDecoder = null;
    }
    this.decoderMode = MESSAGES.telemetry.decoderWebRtcVideo;
    this.callbacks.onVideoModeChange?.('video');
    if (this.video && this.video.srcObject) {
      this.video.play().catch(() => {
        // Autoplay muted retry handled by browser
      });
    }
    this.emitStats(this.frameCounter);
  }

  private handleAnnexBFrame(buf: ArrayBuffer) {
    if (buf.byteLength <= 5 || this.closed || !this.activeWebCodecs || this.webCodecsFallbackTriggered) {
      return;
    }
    const view = new Uint8Array(buf);
    const flags = view[0];
    const isKeyFrag = (flags & 1) !== 0;
    const isStart = (flags & 2) !== 0;
    const isEnd = (flags & 4) !== 0;
    const fragW = (view[1] << 8) | view[2];
    const fragH = (view[3] << 8) | view[4];
    const part = view.subarray(5);

    let isKey = isKeyFrag;
    let w = fragW;
    let h = fragH;
    let payload: Uint8Array;

    if (isStart && isEnd) {
      // Single-packet frame (99% of delta frames) — zero copy!
      this.annexParts.length = 0;
      payload = part;
    } else {
      if (isStart) {
        this.annexParts = [part.slice()];
        this.annexIsKey = isKeyFrag;
        this.annexW = fragW;
        this.annexH = fragH;
      } else if (this.annexParts.length > 0) {
        this.annexParts.push(part.slice());
      }
      if (!isEnd || this.annexParts.length === 0) return;

      const totalLen = this.annexParts.reduce((s, p) => s + p.byteLength, 0);
      payload = new Uint8Array(totalLen);
      let off = 0;
      for (const p of this.annexParts) {
        payload.set(p, off);
        off += p.byteLength;
      }
      this.annexParts.length = 0;
      isKey = this.annexIsKey;
      w = this.annexW;
      h = this.annexH;
    }

    if (w > 0 && h > 0 && (w !== this.remoteWidth || h !== this.remoteHeight)) {
      this.remoteWidth = w;
      this.remoteHeight = h;
      if (this.canvas) {
        if (this.canvas.width !== w) this.canvas.width = w;
        if (this.canvas.height !== h) this.canvas.height = h;
      }
    }

    if (isKey) {
      const codec = this.extractAvcCodec(payload);
      if (this.webCodecsConfigChecked.get(codec) === false) {
        this.fallbackToVideoElement();
        return;
      }

      if (
        !this.webCodecsConfigChecked.has(codec) &&
        typeof VideoDecoder !== 'undefined' &&
        typeof VideoDecoder.isConfigSupported === 'function'
      ) {
        void VideoDecoder.isConfigSupported({
          codec,
          optimizeForLatency: true,
          hardwareAcceleration: 'prefer-hardware',
        })
          .then((res) => {
            if (res.supported) {
              this.webCodecsConfigChecked.set(codec, true);
              return;
            }
            return VideoDecoder.isConfigSupported({
              codec,
              optimizeForLatency: true,
            }).then((res2) => {
              this.webCodecsConfigChecked.set(codec, Boolean(res2.supported));
              if (!res2.supported && this.activeWebCodecs && !this.closed) {
                this.fallbackToVideoElement();
              }
            });
          })
          .catch(() => {
            // Runtime error counter handles fallback if decode fails
          });
      }

      if (
        !this.videoDecoder ||
        this.videoDecoder.state === 'closed' ||
        codec !== this.configuredCodec ||
        w !== this.configuredW ||
        h !== this.configuredH
      ) {
        try {
          if (this.videoDecoder && this.videoDecoder.state !== 'closed') {
            this.videoDecoder.close();
          }
        } catch {
          // ignore
        }
        this.videoDecoder = new VideoDecoder({
          output: (frame) => {
            this.videoDecoderErrors = 0;
            if (this.ctx && this.canvas) {
              if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
                this.canvas.width = frame.displayWidth;
                this.canvas.height = frame.displayHeight;
                this.remoteWidth = frame.displayWidth;
                this.remoteHeight = frame.displayHeight;
              }
              this.ctx.drawImage(frame, 0, 0);
              this.frameCounter++;
            }
            frame.close();
          },
          error: () => {
            this.videoDecoderErrors += 1;
            this.configuredCodec = '';
            if (this.videoDecoderErrors >= 2) {
              this.fallbackToVideoElement();
              return;
            }
            this.requestKeyframeThrottled();
          },
        });
        try {
          this.videoDecoder.configure({
            codec,
            optimizeForLatency: true,
            hardwareAcceleration: 'prefer-hardware',
          });
        } catch {
          try {
            this.videoDecoder.configure({
              codec,
              optimizeForLatency: true,
            });
          } catch {
            this.videoDecoderErrors += 1;
            if (this.videoDecoderErrors >= 2) {
              this.fallbackToVideoElement();
            } else {
              this.requestKeyframeThrottled();
            }
            return;
          }
        }
        this.decoderMode = MESSAGES.telemetry.decoderWebCodecsHw;
        this.configuredCodec = codec;
        this.configuredW = w;
        this.configuredH = h;
      }
    }

    if (!this.videoDecoder || this.videoDecoder.state !== 'configured') {
      if (!isKey) {
        this.requestKeyframeThrottled();
      }
      return;
    }

    // Prevent decoder queue backlog under network jitter / slow mobile decode
    if (!isKey && this.videoDecoder.decodeQueueSize > 4) {
      this.requestKeyframeThrottled();
      return;
    }

    try {
      this.videoDecoder.decode(
        new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp: this.chunkTs++ * 33333,
          data: payload,
        })
      );
    } catch {
      this.videoDecoderErrors += 1;
      if (this.videoDecoderErrors >= 2) {
        this.fallbackToVideoElement();
      } else {
        this.requestKeyframeThrottled();
      }
    }
  }

  private startDemoSession() {
    this.callbacks.onPhaseChange('resolving', MESSAGES.session.details.launchingSandbox);
    window.setTimeout(() => {
      if (this.closed) return;
      this.demoRenderer = new DemoDesktopRenderer();
      this.remoteWidth = this.demoRenderer.width;
      this.remoteHeight = this.demoRenderer.height;
      this.displayIndex = 0;
      this.displayCount = 1;
      this.decoderMode = MESSAGES.telemetry.decoderSandbox;
      this.routeLabel = MESSAGES.telemetry.routeSandbox;
      if (this.canvas) {
        this.canvas.width = this.remoteWidth;
        this.canvas.height = this.remoteHeight;
      }
      this.callbacks.onPhaseChange('connected');
      this.emitStats(60);
      this.startStatsLoop();

      const loop = () => {
        if (this.closed || !this.demoRenderer) return;
        if (this.ctx) {
          this.demoRenderer.render(this.ctx);
          this.frameCounter++;
        }
        this.demoRafId = window.requestAnimationFrame(loop);
      };
      this.demoRafId = window.requestAnimationFrame(loop);
    }, 250);
  }

  private emitStats(fps: number) {
    this.callbacks.onStatsUpdate({
      remoteWidth: this.remoteWidth,
      remoteHeight: this.remoteHeight,
      fps,
      latencyMs: this.latencyMs,
      codec: this.isDemo ? MESSAGES.telemetry.decoderSandbox : MESSAGES.brand.protocolBadge,
      serverLabel: this.isDemo ? MESSAGES.telemetry.routeSandbox : this.routeLabel,
      isDemo: this.isDemo,
      displayIndex: this.displayIndex,
      displayCount: this.displayCount,
      decoderMode: this.decoderMode,
      hostVersion: this.hostVersion,
      qualityPreset: this.qualityPreset,
      audioEnabled: this.audioEnabled,
      audioAvailable: this.audioAvailable,
      e2eFingerprint: this.e2eFingerprint,
      turnConfigured: this.turnConfigured,
      isRelay: this.isRelay,
    });
  }

  private startStatsLoop() {
    if (this.statsInterval) window.clearInterval(this.statsInterval);
    this.statsInterval = window.setInterval(() => {
      let fps = this.frameCounter;
      this.frameCounter = 0;

      if (!this.isDemo && !this.activeWebCodecs && this.video) {
        if (this.video.videoWidth > 0 && this.video.videoHeight > 0) {
          this.remoteWidth = this.video.videoWidth;
          this.remoteHeight = this.video.videoHeight;
        }
        const q = this.video.getVideoPlaybackQuality?.();
        if (q) {
          fps = Math.max(0, q.totalVideoFrames - this.lastVideoFrames);
          this.lastVideoFrames = q.totalVideoFrames;
        }
      }

      const pingChannel =
        this.dcFast && this.dcFast.readyState === 'open'
          ? this.dcFast
          : this.dc && this.dc.readyState === 'open'
          ? this.dc
          : null;

      if (!this.isDemo && this.pc) {
        // Read kernel-level WebRTC ICE RTT & selected route from the ACTIVE nominated pair only
        void this.pc.getStats().then((report) => {
          const remoteCandidates = new Map<
            string,
            { address?: string; candidateType?: string }
          >();
          const localCandidates = new Map<
            string,
            { address?: string; candidateType?: string }
          >();
          let selectedPairId: string | null = null;
          report.forEach((stat) => {
            if (stat.type === 'remote-candidate') {
              remoteCandidates.set(stat.id, {
                address: stat.address || stat.ip,
                candidateType: stat.candidateType,
              });
            } else if (stat.type === 'local-candidate') {
              localCandidates.set(stat.id, {
                address: stat.address || stat.ip,
                candidateType: stat.candidateType,
              });
            } else if (stat.type === 'transport' && stat.selectedCandidatePairId) {
              selectedPairId = stat.selectedCandidatePairId;
            }
          });

          let activePair: {
            currentRoundTripTime?: number;
            remoteCandidateId?: string;
            localCandidateId?: string;
          } | null = null;

          if (selectedPairId) {
            const p = report.get(selectedPairId);
            if (p && p.type === 'candidate-pair') activePair = p;
          }
          if (!activePair) {
            report.forEach((stat) => {
              if (stat.type === 'candidate-pair' && stat.nominated) {
                activePair = stat;
              }
            });
          }

          if (activePair) {
            if (typeof activePair.currentRoundTripTime === 'number') {
              this.hasKernelRtt = true;
              this.latencyMs = Math.max(0, Math.round(activePair.currentRoundTripTime * 1000));
            }
            const rc = activePair.remoteCandidateId
              ? remoteCandidates.get(activePair.remoteCandidateId)
              : undefined;
            const lc = activePair.localCandidateId
              ? localCandidates.get(activePair.localCandidateId)
              : undefined;
            if (rc?.candidateType === 'relay' || lc?.candidateType === 'relay') {
              this.isRelay = true;
              this.routeLabel = MESSAGES.telemetry.routeTurnRelay;
            } else if (rc?.address) {
              this.isRelay = false;
              if (rc.address.includes(':')) this.routeLabel = MESSAGES.telemetry.routeIpv6P2p;
              else if (
                rc.address.startsWith('192.168.') ||
                rc.address.startsWith('10.') ||
                rc.address.startsWith('172.')
              )
                this.routeLabel = MESSAGES.telemetry.routeLanP2p;
              else this.routeLabel = MESSAGES.telemetry.routeNatP2p;
            }
          }
        });
      }

      if (!this.isDemo && !this.closed && this.hasConnectedOnce && this.lastPongAt > 0) {
        if (
          document.visibilityState !== 'hidden' &&
          performance.now() - this.lastPongAt > PONG_WATCHDOG_TIMEOUT_MS
        ) {
          if (!this.disconnectNotified) {
            this.disconnectNotified = true;
            if (this.statsInterval !== null) {
              window.clearInterval(this.statsInterval);
              this.statsInterval = null;
            }
            this.cleanupWebRTC();
            if (this.callbacks.onUnexpectedDisconnect) {
              this.callbacks.onUnexpectedDisconnect();
            } else {
              this.callbacks.onPhaseChange('error');
              this.callbacks.onError(MESSAGES.errors.p2pDisconnected);
            }
          }
          return;
        }
      }

      if (pingChannel) {
        this.lastPingAt = performance.now();
        pingChannel.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      } else if (this.isDemo) {
        this.latencyMs = 0;
      }

      this.emitStats(fps);
    }, 1000);
  }

  public sendMouse(packet: MouseInputPacket) {
    if (this.isDemo && this.demoRenderer) {
      this.demoRenderer.handleMouse(packet);
      return;
    }
    if (packet.type === 'move') {
      const now = performance.now();
      if (now - this.lastMoveSentAt < 10) return;
      this.lastMoveSentAt = now;
      const fastCh =
        this.dcFast && this.dcFast.readyState === 'open'
          ? this.dcFast
          : this.dc && this.dc.readyState === 'open'
          ? this.dc
          : null;
      if (fastCh) fastCh.send(encodeMousePacket(packet));
      return;
    }
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(encodeMousePacket(packet));
    }
  }

  public sendKey(packet: KeyInputPacket) {
    if (this.isDemo && this.demoRenderer) {
      this.demoRenderer.handleKey(packet);
      return;
    }
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(encodeKeyPacket(packet));
    }
  }

  public isConnected(): boolean {
    if (this.isDemo) return !this.closed;
    return (
      !this.closed &&
      this.pc?.connectionState === 'connected' &&
      this.dc?.readyState === 'open'
    );
  }

  public resumeOnForeground(): void {
    if (this.closed) return;
    if (this.lastPongAt > 0) {
      // Give active foreground session a brief grace window for fresh pong after tab resume
      this.lastPongAt = Math.max(this.lastPongAt, performance.now() - 3000);
    }
    if (this.audioEl && this.audioStream) {
      this.audioEl.srcObject = this.audioStream;
      this.audioEl.muted = !this.audioEnabled;
      if (this.audioEnabled) {
        this.audioEl.play().catch(() => {
          // Safari autoplay restriction handled when user toggles audio
        });
      }
    }
    this.requestKeyframe();
  }

  public requestKeyframe(): void {
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'request_keyframe' }));
    }
  }

  public switchDisplay(index?: number): void {
    if (this.isDemo) return;
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'switch_display', index: index ?? 0 }));
    }
  }

  public sendClipboardToHost(text: string): void {
    if (this.isDemo && this.demoRenderer) {
      this.demoRenderer.setClipboard(text);
      return;
    }
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'clipboard_set', text }));
    }
  }

  public async sendClipboardImageToHost(imageBase64: string): Promise<boolean> {
    if (this.isDemo) return false;
    const dc = this.dc;
    if (!dc || dc.readyState !== 'open') return false;

    const totalLength = imageBase64.length;
    if (totalLength === 0) return false;
    if (totalLength > CLIPBOARD_IMG_MAX_BASE64_LEN) {
      this.callbacks.onFileError?.(MESSAGES.errors.clipboardImageTooLarge);
      return false;
    }

    const transferId = generateRandomHex(4);
    const totalChunks = Math.ceil(totalLength / CLIPBOARD_IMG_CHUNK_SIZE);

    try {
      dc.send(
        JSON.stringify({
          type: 'clipboard_img_start',
          transferId,
          totalChunks,
          totalLength,
        })
      );

      for (let index = 0; index < totalChunks; index++) {
        if (this.closed || this.dc !== dc || dc.readyState !== 'open') {
          return false;
        }
        while (
          !this.closed &&
          this.dc === dc &&
          dc.readyState === 'open' &&
          dc.bufferedAmount > CLIPBOARD_IMG_BACKPRESSURE_HIGH
        ) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 12));
        }
        if (this.closed || this.dc !== dc || dc.readyState !== 'open') {
          return false;
        }

        const start = index * CLIPBOARD_IMG_CHUNK_SIZE;
        const chunk = imageBase64.slice(start, start + CLIPBOARD_IMG_CHUNK_SIZE);
        dc.send(
          JSON.stringify({
            type: 'clipboard_img_chunk',
            transferId,
            index,
            chunk,
          })
        );
      }

      if (this.closed || this.dc !== dc || dc.readyState !== 'open') {
        return false;
      }
      dc.send(JSON.stringify({ type: 'clipboard_img_end', transferId }));
      return true;
    } catch {
      return false;
    }
  }

  public requestHostClipboard(): void {
    if (this.isDemo && this.demoRenderer) {
      const text = this.demoRenderer.getClipboard();
      this.callbacks.onClipboardData?.(
        text ? { kind: 'text', text } : { kind: 'empty' }
      );
      return;
    }
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'clipboard_get' }));
    }
  }

  public setResolution(mode: ResolutionMode) {
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'set_resolution', mode }));
    }
  }

  public setQuality(preset: QualityPreset) {
    this.qualityPreset = preset;
    if (!this.isDemo && this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'set_quality', preset }));
    }
    this.callbacks.onControlStateChange?.({ qualityPreset: preset });
    this.emitStats(this.frameCounter);
  }

  public async setAudioEnabled(enabled: boolean): Promise<boolean> {
    if (this.isDemo) {
      this.audioEnabled = false;
      return false;
    }

    if (!enabled) {
      if (this.dc && this.dc.readyState === 'open') {
        this.dc.send(JSON.stringify({ type: 'set_audio', enabled: false }));
      }
      this.audioEnabled = false;
      if (this.audioEl) {
        this.audioEl.muted = true;
      }
      this.emitStats(this.frameCounter);
      return false;
    }

    // Synchronously unlock WebKit/iPadOS audio gesture BEFORE any await
    let playPromise: Promise<void> | null = null;
    const hadSrcObject = Boolean(this.audioEl?.srcObject);
    if (this.audioEl) {
      this.audioEl.muted = false;
      playPromise = this.audioEl.play();
      playPromise.catch(() => {
        // Handled below if srcObject was already attached
      });
    }

    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'set_audio', enabled: true }));
    } else {
      if (this.audioEl) this.audioEl.muted = true;
      this.audioEnabled = false;
      this.callbacks.onControlStateChange?.({
        audioEnabled: false,
        source: 'audio',
        ok: false,
      });
      return false;
    }

    if (playPromise && hadSrcObject) {
      try {
        await playPromise;
      } catch {
        if (this.audioEl) this.audioEl.muted = true;
        this.audioEnabled = false;
        if (this.dc && this.dc.readyState === 'open') {
          this.dc.send(JSON.stringify({ type: 'set_audio', enabled: false }));
        }
        this.callbacks.onControlStateChange?.({
          audioEnabled: false,
          source: 'audio',
          ok: false,
        });
        this.emitStats(this.frameCounter);
        return false;
      }
    }

    // Wait for Host audio_state confirmation to finalize state and toast
    return true;
  }

  public setPrivacyCurtain(enabled: boolean): void {
    if (this.isDemo) return;
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'set_privacy_curtain', enabled }));
    }
  }

  public setHostInputLock(locked: boolean): void {
    if (this.isDemo) return;
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'set_host_input_lock', locked }));
    }
  }

  public sendRemoteAction(action: RemoteSystemAction): void {
    if (this.isDemo && this.demoRenderer) {
      if (action === 'cad') {
        this.demoRenderer.handleKey({
          type: 'combo',
          comboKeys: ['Control', 'Alt', 'Delete'],
        });
      }
      return;
    }
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify({ type: 'remote_action', action }));
    }
  }

  public requestFileList(path = ''): void {
    if (this.isDemo) return;
    if (this.dcFile && this.dcFile.readyState === 'open') {
      this.dcFile.send(JSON.stringify({ type: 'file_list', path }));
    } else {
      this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
    }
  }

  private markDownloadCancelled(transferId: string): void {
    this.cancelledDownloads.add(transferId);
    window.setTimeout(() => {
      this.cancelledDownloads.delete(transferId);
    }, 30_000);
  }

  public uploadFile(file: File, dirPath: string): Promise<void> {
    const task = this.uploadQueue.then(
      () => this.uploadFileInternal(file, dirPath),
      () => this.uploadFileInternal(file, dirPath)
    );
    this.uploadQueue = task.catch(() => {});
    return task;
  }

  private async uploadFileInternal(file: File, dirPath: string): Promise<void> {
    if (this.isDemo || this.closed) return;
    if (!this.dcFile || this.dcFile.readyState !== 'open') {
      this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
      return;
    }

    const transferId = generateRandomHex(4); // 8 ASCII hex chars
    const idBytes = new TextEncoder().encode(transferId);
    const uploadState: UploadTransferState = {
      name: file.name,
      size: file.size,
      transferred: 0,
      cancelled: false,
      failed: false,
      awaitingAck: false,
    };
    this.activeUploads.set(transferId, uploadState);

    this.dcFile.send(
      JSON.stringify({
        type: 'file_upload_start',
        transferId,
        dirPath,
        path: dirPath,
        name: file.name,
        size: file.size,
      })
    );

    this.callbacks.onFileProgress?.({
      transferId,
      direction: 'upload',
      name: file.name,
      size: file.size,
      transferred: 0,
      status: 'active',
    });

    let offset = 0;
    let lastEmitAt = 0;

    try {
      while (offset < file.size) {
        if (
          uploadState.failed ||
          uploadState.cancelled ||
          this.closed ||
          !this.dcFile ||
          this.dcFile.readyState !== 'open'
        ) {
          break;
        }

        while (
          this.dcFile &&
          this.dcFile.readyState === 'open' &&
          this.dcFile.bufferedAmount > FILE_BACKPRESSURE_HIGH &&
          !uploadState.failed &&
          !uploadState.cancelled &&
          !this.closed
        ) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 15));
        }

        if (
          uploadState.failed ||
          uploadState.cancelled ||
          this.closed ||
          !this.dcFile ||
          this.dcFile.readyState !== 'open'
        ) {
          break;
        }

        const end = Math.min(file.size, offset + FILE_CHUNK_SIZE);
        const sliceBuf = await file.slice(offset, end).arrayBuffer();
        if (
          uploadState.failed ||
          uploadState.cancelled ||
          this.closed ||
          !this.dcFile ||
          this.dcFile.readyState !== 'open'
        ) {
          break;
        }

        const packet = new Uint8Array(8 + sliceBuf.byteLength);
        packet.set(idBytes.subarray(0, 8), 0);
        packet.set(new Uint8Array(sliceBuf), 8);

        this.dcFile.send(packet.buffer);
        offset = end;
        uploadState.transferred = offset;

        const now = performance.now();
        if (now - lastEmitAt >= 60 || offset >= file.size) {
          lastEmitAt = now;
          const displayTransferred =
            file.size > 0
              ? Math.min(offset, Math.max(0, Math.min(file.size - 1, Math.floor(file.size * 0.99))))
              : 0;
          this.callbacks.onFileProgress?.({
            transferId,
            direction: 'upload',
            name: file.name,
            size: file.size,
            transferred: displayTransferred,
            status: 'active',
          });
        }
      }

      if (uploadState.failed) {
        // Error state already emitted by file_error handler — do not overwrite with cancelled
        this.activeUploads.delete(transferId);
      } else if (uploadState.cancelled) {
        this.activeUploads.delete(transferId);
        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'upload',
          name: file.name,
          size: file.size,
          transferred: offset,
          status: 'cancelled',
        });
      } else if (this.dcFile && this.dcFile.readyState === 'open' && !this.closed) {
        uploadState.awaitingAck = true;
        const ackPromise = new Promise<void>((resolve) => {
          uploadState.resolveAck = resolve;
        });

        this.dcFile.send(
          JSON.stringify({
            type: 'file_upload_end',
            transferId,
            name: file.name,
            size: file.size,
          })
        );

        // Hold at 99% uploading until Host confirms file_upload_complete (ok: true)
        const pendingTransferred =
          file.size > 0
            ? Math.max(0, Math.min(file.size - 1, Math.floor(file.size * 0.99)))
            : 0;
        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'upload',
          name: file.name,
          size: file.size,
          transferred: pendingTransferred,
          status: 'active',
        });

        let ackTimerId: number | null = null;
        await Promise.race([
          ackPromise,
          new Promise<void>((resolve) => {
            ackTimerId = window.setTimeout(resolve, 30_000);
          }),
        ]);
        if (ackTimerId !== null) {
          window.clearTimeout(ackTimerId);
        }

        // If still in activeUploads after ackPromise/timeout, Host never acknowledged
        if (this.activeUploads.has(transferId)) {
          this.activeUploads.delete(transferId);
          if (!uploadState.failed && !uploadState.cancelled && !this.closed) {
            this.callbacks.onFileProgress?.({
              transferId,
              direction: 'upload',
              name: file.name,
              size: file.size,
              transferred: pendingTransferred,
              status: 'error',
            });
            this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
          }
        }
      } else {
        this.activeUploads.delete(transferId);
        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'upload',
          name: file.name,
          size: file.size,
          transferred: offset,
          status: 'error',
        });
        this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
      }
    } catch {
      this.activeUploads.delete(transferId);
      if (!uploadState.failed) {
        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'upload',
          name: file.name,
          size: file.size,
          transferred: offset,
          status: 'error',
        });
        this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
      }
    }
  }

  public downloadFile(remotePath: string, fileName?: string): void {
    if (this.isDemo) return;
    if (!this.dcFile || this.dcFile.readyState !== 'open') {
      this.callbacks.onFileError?.(MESSAGES.errors.fileTransferFailed);
      return;
    }

    const transferId = generateRandomHex(4); // 8 ASCII hex chars
    const fallbackName = remotePath.split(/[\\/]/).filter(Boolean).pop() || 'download';
    const name = fileName || fallbackName;
    this.activeDownloads.set(transferId, {
      transferId,
      name,
      size: 0,
      transferred: 0,
      chunks: [],
      cancelled: false,
      lastEmitAt: 0,
    });

    this.callbacks.onFileProgress?.({
      transferId,
      direction: 'download',
      name,
      size: 0,
      transferred: 0,
      status: 'active',
    });

    this.dcFile.send(
      JSON.stringify({
        type: 'file_download_request',
        transferId,
        path: remotePath,
      })
    );
  }

  public cancelFileTransfer(transferId: string): void {
    this.markDownloadCancelled(transferId);
    const ul = this.activeUploads.get(transferId);
    if (ul) {
      ul.cancelled = true;
      if (ul.awaitingAck) {
        this.activeUploads.delete(transferId);
        this.callbacks.onFileProgress?.({
          transferId,
          direction: 'upload',
          name: ul.name,
          size: ul.size,
          transferred: ul.transferred,
          status: 'cancelled',
        });
        ul.resolveAck?.();
      }
    }
    const dl = this.activeDownloads.get(transferId);
    if (dl) {
      dl.cancelled = true;
      this.activeDownloads.delete(transferId);
      this.callbacks.onFileProgress?.({
        transferId,
        direction: 'download',
        name: dl.name,
        size: dl.size,
        transferred: dl.transferred,
        status: 'cancelled',
      });
    }
    if (this.dcFile && this.dcFile.readyState === 'open') {
      this.dcFile.send(JSON.stringify({ type: 'file_cancel', transferId }));
    }
  }

  private cleanupWebRTC() {
    this.clearConnectTimer();
    if (this.offerStartDelayId !== null) {
      window.clearTimeout(this.offerStartDelayId);
      this.offerStartDelayId = null;
    }
    this.clearApprovalCountdown();
    this.resolveAuthChallenge?.(null);
    this.resolveAuthChallenge = null;
    this.authChallengePromise = null;
    this.receivedAuthNonce = null;
    this.hasKernelRtt = false;
    this.activeWebCodecs = false;
    this.webCodecsFallbackTriggered = false;
    this.videoDecoderErrors = 0;
    this.lastKeyframeReqAt = 0;
    this.configuredCodec = '';
    this.configuredW = 0;
    this.configuredH = 0;
    this.chunkTs = 0;
    this.annexParts.length = 0;
    this.annexIsKey = false;
    this.annexW = 0;
    this.annexH = 0;
    this.lastPongAt = 0;
    this.audioStream = null;
    this.audioEnabled = false;
    this.audioAvailable = false;
    for (const ul of this.activeUploads.values()) {
      ul.cancelled = true;
      ul.resolveAck?.();
    }
    this.activeUploads.clear();
    this.activeDownloads.clear();
    this.cancelledDownloads.clear();
    this.incomingClipboardImages.clear();

    if (this.videoDecoder) {
      try {
        if (this.videoDecoder.state !== 'closed') this.videoDecoder.close();
      } catch {
        // ignore
      }
      this.videoDecoder = null;
    }
    if (this.dcFile) {
      try {
        this.dcFile.close();
      } catch {
        // ignore
      }
      this.dcFile = null;
    }
    if (this.dcVideo) {
      try {
        this.dcVideo.close();
      } catch {
        // ignore
      }
      this.dcVideo = null;
    }
    if (this.dcFast) {
      try {
        this.dcFast.close();
      } catch {
        // ignore
      }
      this.dcFast = null;
    }
    if (this.dc) {
      try {
        this.dc.close();
      } catch {
        // ignore
      }
      this.dc = null;
    }
    if (this.pc) {
      try {
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }
    if (this.signalWs) {
      try {
        this.signalWs.close(1000, 'Client disconnect');
      } catch {
        // ignore
      }
      this.signalWs = null;
    }
    if (this.video) {
      this.video.srcObject = null;
    }
    if (this.audioEl) {
      this.audioEl.srcObject = null;
      this.audioEl.muted = true;
    }
  }

  public disconnect() {
    this.closed = true;
    if (this.demoRafId !== null) {
      window.cancelAnimationFrame(this.demoRafId);
      this.demoRafId = null;
    }
    if (this.statsInterval !== null) {
      window.clearInterval(this.statsInterval);
      this.statsInterval = null;
    }
    this.cleanupWebRTC();
    this.demoRenderer = null;
  }
}
