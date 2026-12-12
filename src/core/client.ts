import type {
  ConnectionParams,
  ConnectionPhase,
  KeyInputPacket,
  MouseInputPacket,
  QualityPreset,
  RemoteSessionStats,
  ResolutionMode,
} from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';
import { encodeKeyPacket, encodeMousePacket } from './protocol';
import { DemoDesktopRenderer } from './demoDesktop';

const DEFAULT_SIGNAL_BASE = 'wss://rustdesk-touch-signal.kaov8v5.workers.dev';

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

export interface ClientCallbacks {
  onPhaseChange: (phase: ConnectionPhase, detail?: string) => void;
  onStatsUpdate: (stats: RemoteSessionStats) => void;
  onError: (message: string) => void;
  onClipboardData?: (text: string) => void;
  onUnexpectedDisconnect?: () => void;
}

/**
 * Universal WebRTC P2P RustDesk Touch Client
 * - Uses Cloudflare Workers Durable Objects for 1-second SDP/ICE signaling (no Tunnel needed)
 * - Streams 60 FPS desktop video directly P2P UDP into <video> (hardware decoded on iPadOS Safari)
 * - Sends Mouse, Scroll & Dual Keyboard inputs over WebRTC DataChannel (~1-15ms RTT)
 */
export class RustDeskWebClient {
  private signalWs: WebSocket | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private dcFast: RTCDataChannel | null = null;
  private dcVideo: RTCDataChannel | null = null;
  private videoDecoder: VideoDecoder | null = null;
  private configuredCodec = '';
  private configuredW = 0;
  private configuredH = 0;
  private chunkTs = 0;
  private activeWebCodecs = false;
  private annexParts: Uint8Array[] = [];
  private annexIsKey = false;
  private annexW = 0;
  private annexH = 0;

  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private video: HTMLVideoElement | null = null;

  private callbacks: ClientCallbacks;
  private demoRenderer: DemoDesktopRenderer | null = null;
  private demoRafId: number | null = null;
  private statsInterval: number | null = null;
  private connectTimeoutId: number | null = null;

  private remoteWidth = 1280;
  private remoteHeight = 720;
  private displayIndex = 0;
  private displayCount = 1;
  private decoderMode: string = MESSAGES.telemetry.decoderWebRtcVideo;
  private hostVersion: string | undefined = undefined;
  private frameCounter = 0;
  private lastVideoFrames = 0;
  private lastPingAt = 0;
  private latencyMs = 0;
  private hasKernelRtt = false;
  private routeLabel: string = MESSAGES.telemetry.routeNatP2p;
  private isDemo = false;
  private closed = false;
  private disconnectNotified = false;
  private lastMoveSentAt = 0;

  constructor(callbacks: ClientCallbacks) {
    this.callbacks = callbacks;
  }

  public attachMedia(canvas: HTMLCanvasElement | null, video: HTMLVideoElement | null) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d', { alpha: false }) : null;
    this.video = video;
    if (this.canvas) {
      this.canvas.width = this.remoteWidth;
      this.canvas.height = this.remoteHeight;
    }
  }

  public connect(params: ConnectionParams) {
    this.disconnect();
    this.closed = false;
    this.disconnectNotified = false;
    this.isDemo = Boolean(params.demoMode);
    this.displayIndex = 0;
    this.displayCount = 1;
    this.hostVersion = undefined;
    this.routeLabel = this.isDemo
      ? MESSAGES.telemetry.routeSandbox
      : MESSAGES.telemetry.routeNatP2p;
    this.decoderMode = this.isDemo
      ? MESSAGES.telemetry.decoderSandbox
      : MESSAGES.telemetry.decoderWebRtcVideo;

    if (this.isDemo) {
      this.startDemoSession();
      return;
    }

    const cleanId = params.remoteId.replace(/\s+/g, '').trim();
    const signalBase = (params.server.wsGatewayUrl || DEFAULT_SIGNAL_BASE).replace(/\/+$/, '');
    const wsUrl = signalBase.includes('/ws/room/')
      ? signalBase
      : `${signalBase}/ws/room/${encodeURIComponent(cleanId)}?role=client`;

    this.callbacks.onPhaseChange('resolving', MESSAGES.session.details.resolvingHost(cleanId));

    const ws = new WebSocket(wsUrl);
    this.signalWs = ws;

    this.connectTimeoutId = window.setTimeout(() => {
      this.connectTimeoutId = null;
      if (!this.closed && this.pc?.connectionState !== 'connected') {
        this.callbacks.onPhaseChange('error');
        this.callbacks.onError(MESSAGES.errors.timeout(cleanId));
        this.cleanupWebRTC();
      }
    }, 15000);

    const clearConnectTimer = () => {
      if (this.connectTimeoutId !== null) {
        window.clearTimeout(this.connectTimeoutId);
        this.connectTimeoutId = null;
      }
    };

    ws.onopen = async () => {
      try {
        await this.startWebRTCOffer(ws, params.password);
      } catch {
        clearConnectTimer();
        this.callbacks.onPhaseChange('error');
        this.callbacks.onError(MESSAGES.errors.webrtcInitFailed);
      }
    };

    ws.onmessage = async (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'room_status') {
        if (msg.hostOnline === false) {
          clearConnectTimer();
          this.callbacks.onPhaseChange('error');
          this.callbacks.onError(MESSAGES.errors.hostOffline(cleanId));
          ws.close();
        }
        return;
      }

      if (msg.type === 'error') {
        clearConnectTimer();
        this.callbacks.onPhaseChange('error');
        const rawErr = String(msg.message ?? '');
        if (/password|pass|รหัสผ่าน|auth/i.test(rawErr)) {
          this.callbacks.onError(MESSAGES.errors.wrongPassword);
        } else if (/offline|not found|ไม่ออนไลน์|ไม่พบ/i.test(rawErr)) {
          this.callbacks.onError(MESSAGES.errors.hostOffline(cleanId));
        } else {
          this.callbacks.onError(MESSAGES.errors.genericAuthFailed);
        }
        this.cleanupWebRTC();
        return;
      }

      if (msg.type === 'auth_answer' && this.pc && typeof msg.sdp === 'string') {
        if (typeof msg.width === 'number' && typeof msg.height === 'number') {
          this.remoteWidth = msg.width;
          this.remoteHeight = msg.height;
          if (this.canvas) {
            this.canvas.width = msg.width;
            this.canvas.height = msg.height;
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
        this.activeWebCodecs = Boolean(msg.webcodecs);
        this.decoderMode = this.activeWebCodecs
          ? MESSAGES.telemetry.decoderWebCodecsHw
          : MESSAGES.telemetry.decoderWebRtcVideo;
        if (this.activeWebCodecs) {
          if (this.canvas) this.canvas.style.display = 'block';
          if (this.video) this.video.style.display = 'none';
        } else {
          if (this.canvas) this.canvas.style.display = 'none';
          if (this.video) this.video.style.display = 'block';
        }
        this.callbacks.onPhaseChange('authenticating', MESSAGES.session.details.negotiatingP2p);
        this.emitStats(0);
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

        await this.pc.setRemoteDescription({ type: 'answer', sdp: prioritizedSdp });
        clearConnectTimer();
        return;
      }

      if (msg.type === 'ice' && this.pc && msg.candidate) {
        try {
          await this.pc.addIceCandidate(msg.candidate as RTCIceCandidateInit);
        } catch {
          // Ignore late ICE candidates
        }
      }
    };

    ws.onerror = () => {
      clearConnectTimer();
      if (this.closed) return;
      this.callbacks.onPhaseChange('error');
      this.callbacks.onError(MESSAGES.errors.signalingUnreachable);
    };
  }

  private async startWebRTCOffer(ws: WebSocket, password: string) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    this.pc = pc;

    // Request receiving 60 FPS desktop video track from host
    pc.addTransceiver('video', { direction: 'recvonly' });

    // Reliable DataChannel for clicks, keyboard, shortcuts, and live resolution switch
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

    dc.onopen = () => {
      this.disconnectNotified = false;
      this.callbacks.onPhaseChange('connected');
      this.emitStats(0);
      this.startStatsLoop();
      // Close signaling socket once P2P DataChannel is live
      if (this.signalWs && this.signalWs.readyState === WebSocket.OPEN) {
        this.signalWs.close(1000, 'P2P established');
      }
    };

    const handleDcMessage = (ev: MessageEvent) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as Record<string, unknown>;
        if (msg.type === 'pong' && this.lastPingAt > 0 && !this.hasKernelRtt) {
          this.latencyMs = Math.max(0, Math.round(performance.now() - this.lastPingAt));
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
        } else if (msg.type === 'clipboard_data') {
          this.callbacks.onClipboardData?.(String(msg.text ?? ''));
        }
      } catch {
        // Ignore malformed control packets
      }
    };

    dc.onmessage = handleDcMessage;
    dcFast.onmessage = handleDcMessage;

    pc.ontrack = (event) => {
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
    };

    pc.onicecandidate = (event) => {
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
      if (this.closed) return;
      if (pc.connectionState === 'connected') {
        this.disconnectNotified = false;
        this.callbacks.onPhaseChange('connected');
        this.startStatsLoop();
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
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
    // Raise SDP bandwidth ceiling to 8 Mbps for razor-sharp 1080p desktop text
    const highBitrateSdp = (offer.sdp ?? '').replace(
      /(m=video[^\r\n]+\r\n)/,
      '$1b=AS:8000\r\n'
    );
    await pc.setLocalDescription({ type: 'offer', sdp: highBitrateSdp });

    // Wait briefly for initial STUN ICE candidates before sending auth_offer
    await new Promise<void>((resolve) => {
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

    this.callbacks.onPhaseChange('authenticating', MESSAGES.session.details.authenticatingPassword);
    ws.send(
      JSON.stringify({
        type: 'auth_offer',
        password,
        webcodecs: canUseWebCodecs,
        sdp: pc.localDescription?.sdp ?? offer.sdp,
      })
    );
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

  private handleAnnexBFrame(buf: ArrayBuffer) {
    if (buf.byteLength <= 5 || this.closed) return;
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
        this.canvas.width = w;
        this.canvas.height = h;
      }
    }

    if (isKey) {
      const codec = this.extractAvcCodec(payload);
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
            this.configuredCodec = '';
            if (this.dc && this.dc.readyState === 'open') {
              this.dc.send('{"type":"request_keyframe"}');
            }
          },
        });
        try {
          this.videoDecoder.configure({
            codec,
            optimizeForLatency: true,
            hardwareAcceleration: 'prefer-hardware',
          });
        } catch {
          this.videoDecoder.configure({
            codec,
            optimizeForLatency: true,
          });
        }
        this.decoderMode = MESSAGES.telemetry.decoderWebCodecsHw;
        this.configuredCodec = codec;
        this.configuredW = w;
        this.configuredH = h;
      }
    }

    if (!this.videoDecoder || this.videoDecoder.state !== 'configured') {
      if (!isKey && this.dc && this.dc.readyState === 'open') {
        this.dc.send('{"type":"request_keyframe"}');
      }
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
      if (this.dc && this.dc.readyState === 'open') {
        this.dc.send('{"type":"request_keyframe"}');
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
          const candidates = new Map<string, { address?: string; candidateType?: string }>();
          let selectedPairId: string | null = null;
          report.forEach((stat) => {
            if (stat.type === 'remote-candidate') {
              candidates.set(stat.id, {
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
              ? candidates.get(activePair.remoteCandidateId)
              : undefined;
            if (rc?.address) {
              if (rc.candidateType === 'relay') this.routeLabel = MESSAGES.telemetry.routeRelay;
              else if (rc.address.includes(':')) this.routeLabel = MESSAGES.telemetry.routeIpv6P2p;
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
    return !this.closed && (this.pc?.connectionState === 'connected' || this.dc?.readyState === 'open');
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

  public requestHostClipboard(): void {
    if (this.isDemo && this.demoRenderer) {
      this.callbacks.onClipboardData?.(this.demoRenderer.getClipboard());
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

  public setQuality(_preset: QualityPreset) {
    // WebRTC adapts bitrate automatically via RTCP REMB/TWCC
  }

  private cleanupWebRTC() {
    if (this.connectTimeoutId !== null) {
      window.clearTimeout(this.connectTimeoutId);
      this.connectTimeoutId = null;
    }
    this.hasKernelRtt = false;
    this.activeWebCodecs = false;
    this.configuredCodec = '';
    if (this.videoDecoder) {
      try {
        if (this.videoDecoder.state !== 'closed') this.videoDecoder.close();
      } catch {
        // ignore
      }
      this.videoDecoder = null;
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
