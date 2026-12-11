import type {
  ConnectionParams,
  ConnectionPhase,
  KeyInputPacket,
  MouseInputPacket,
  QualityPreset,
  RemoteSessionStats,
} from '../types/rustdesk';
import {
  buildLoginPayload,
  buildRendezvousHandshake,
  encodeKeyPacket,
  encodeMousePacket,
  resolveWebSocketUrl,
} from './protocol';
import { DemoDesktopRenderer } from './demoDesktop';

export interface ClientCallbacks {
  onPhaseChange: (phase: ConnectionPhase, detail?: string) => void;
  onStatsUpdate: (stats: RemoteSessionStats) => void;
  onError: (message: string) => void;
}

/**
 * Universal RustDesk Web Client Engine
 * - Connects via WebSocket to RustDesk signaling/relay (`rs-ny.rustdesk.com` or custom server)
 * - Supports interactive Sandbox/Demo mode so touch controls & keyboards can be tested immediately
 * - Renders remote JPEG/WebP/Canvas frames smoothly at device DPR
 */
export class RustDeskWebClient {
  private ws: WebSocket | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private callbacks: ClientCallbacks;
  private demoRenderer: DemoDesktopRenderer | null = null;
  private demoRafId: number | null = null;
  private statsInterval: number | null = null;

  private remoteWidth = 1920;
  private remoteHeight = 1080;
  private frameCounter = 0;
  private lastPingAt = 0;
  private latencyMs = 18;
  private isDemo = false;
  private serverLabel = 'rs-ny.rustdesk.com';
  private closed = false;
  private decodingFrame = false;
  private pendingFrame: ArrayBuffer | null = null;
  private lastMoveSentAt = 0;

  constructor(callbacks: ClientCallbacks) {
    this.callbacks = callbacks;
  }

  public attachCanvas(canvas: HTMLCanvasElement | null) {
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d', { alpha: false }) : null;
    if (this.canvas) {
      this.canvas.width = this.remoteWidth;
      this.canvas.height = this.remoteHeight;
    }
  }

  public connect(params: ConnectionParams) {
    this.disconnect();
    this.closed = false;
    this.isDemo = Boolean(params.demoMode);
    this.serverLabel = params.server.wsGatewayUrl
      ? params.server.wsGatewayUrl.replace(/^wss?:\/\//, '')
      : `${params.server.idServer}:${params.server.idPort}`;

    if (this.isDemo) {
      this.startDemoSession();
      return;
    }

    const wsUrl = resolveWebSocketUrl(params.server.idServer, params.server.wsGatewayUrl);
    this.callbacks.onPhaseChange('resolving', `Connecting to ${wsUrl}`);

    try {
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const connectTimeout = window.setTimeout(() => {
        if (ws.readyState === WebSocket.CONNECTING) {
          ws.close();
          this.callbacks.onPhaseChange('error');
          this.callbacks.onError(
            `ไม่สามารถเชื่อมต่อ WebSocket ไปยัง ${wsUrl} ได้ (เซิร์ฟเวอร์ RustDesk สาธารณะบนพอร์ต 21115-21116 ใช้โปรโตคอล TCP/UDP โดยตรง — สำหรับใช้งานบน Browser กรุณาระบุ Custom WebSocket Gateway เช่น RustDesk Pro พอร์ต 21118 หรือใช้โหมด Interactive Sandbox เพื่อทดสอบระบบควบคุม)`
          );
        }
      }, 6500);

      ws.onopen = () => {
        window.clearTimeout(connectTimeout);
        this.callbacks.onPhaseChange('authenticating', `Handshaking with ${params.remoteId}...`);
        ws.send(
          buildRendezvousHandshake({
            remoteId: params.remoteId,
            idServer: params.server.idServer,
            idPort: params.server.idPort,
            relayServer: params.server.relayServer,
            relayPort: params.server.relayPort,
            publicKey: params.server.publicKey,
          })
        );
        ws.send(buildLoginPayload(params.remoteId, params.password));
        this.startStatsLoop();
      };

      ws.onmessage = (event) => {
        this.handleIncomingMessage(event.data);
      };

      ws.onerror = () => {
        window.clearTimeout(connectTimeout);
        if (this.closed) return;
        this.callbacks.onPhaseChange('error');
        this.callbacks.onError(
          `เชื่อมต่อ WebSocket (${wsUrl}) ไม่สำเร็จ — ตรวจสอบว่าเซิร์ฟเวอร์เปิดใช้งาน WebSocket (พอร์ต 21118/21119) หรือรองรับ WSS แล้ว`
        );
      };

      ws.onclose = (ev) => {
        window.clearTimeout(connectTimeout);
        if (this.closed) return;
        if (ev.code !== 1000) {
          this.callbacks.onPhaseChange('error');
          this.callbacks.onError(`การเชื่อมต่อถูกปิด (Code ${ev.code})`);
        }
      };
    } catch (err) {
      this.callbacks.onPhaseChange('error');
      this.callbacks.onError(err instanceof Error ? err.message : 'WebSocket initialization failed');
    }
  }

  private startDemoSession() {
    this.callbacks.onPhaseChange('resolving', 'Initializing local touch sandbox...');
    window.setTimeout(() => {
      if (this.closed) return;
      this.demoRenderer = new DemoDesktopRenderer();
      this.remoteWidth = this.demoRenderer.width;
      this.remoteHeight = this.demoRenderer.height;
      if (this.canvas) {
        this.canvas.width = this.remoteWidth;
        this.canvas.height = this.remoteHeight;
      }
      this.callbacks.onPhaseChange('connected');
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
    }, 350);
  }

  private async handleIncomingMessage(data: string | ArrayBuffer) {
    if (typeof data === 'string') {
      try {
        const msg = JSON.parse(data) as Record<string, unknown>;
        if (msg.type === 'login_response' || msg.type === 'peer_info') {
          if (typeof msg.width === 'number' && typeof msg.height === 'number') {
            this.remoteWidth = msg.width;
            this.remoteHeight = msg.height;
            if (this.canvas) {
              this.canvas.width = this.remoteWidth;
              this.canvas.height = this.remoteHeight;
            }
          }
          this.callbacks.onPhaseChange('connected');
        } else if (msg.type === 'pong' && this.lastPingAt > 0) {
          this.latencyMs = Math.max(1, Math.round(performance.now() - this.lastPingAt));
        } else if (msg.type === 'error' && typeof msg.message === 'string') {
          this.callbacks.onPhaseChange('error');
          this.callbacks.onError(msg.message);
        }
      } catch {
        // Ignore non-JSON text frames
      }
      return;
    }

    // Binary video frame (JPEG / WebP / PNG) — latest-frame-only drop queue + frame_ack
    if (data instanceof ArrayBuffer && this.ctx && this.canvas) {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send('{"type":"frame_ack"}');
      }
      this.pendingFrame = data;
      if (!this.decodingFrame) {
        void this.drainFrameQueue();
      }
    }
  }

  private async drainFrameQueue() {
    this.decodingFrame = true;
    try {
      while (this.pendingFrame && !this.closed && this.ctx && this.canvas) {
        const buf = this.pendingFrame;
        this.pendingFrame = null;
        try {
          const blob = new Blob([buf], { type: 'image/jpeg' });
          const bitmap = await createImageBitmap(blob);
          if (bitmap.width !== this.remoteWidth || bitmap.height !== this.remoteHeight) {
            this.remoteWidth = bitmap.width;
            this.remoteHeight = bitmap.height;
            this.canvas.width = bitmap.width;
            this.canvas.height = bitmap.height;
          }
          this.ctx.drawImage(bitmap, 0, 0);
          bitmap.close();
          this.frameCounter++;
        } catch {
          // Ignore undecodable binary frames
        }
      }
    } finally {
      this.decodingFrame = false;
    }
  }

  private startStatsLoop() {
    if (this.statsInterval) window.clearInterval(this.statsInterval);
    this.statsInterval = window.setInterval(() => {
      const fps = this.frameCounter;
      this.frameCounter = 0;

      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.lastPingAt = performance.now();
        this.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
      } else if (this.isDemo) {
        this.latencyMs = 4 + Math.floor(Math.random() * 4);
      }

      this.callbacks.onStatsUpdate({
        remoteWidth: this.remoteWidth,
        remoteHeight: this.remoteHeight,
        fps,
        latencyMs: this.latencyMs,
        codec: this.isDemo ? 'Canvas2D Sandbox' : 'WebSocket Stream',
        serverLabel: this.isDemo ? 'Local Touch Sandbox' : this.serverLabel,
        isDemo: this.isDemo,
      });
    }, 1000);
  }

  public sendMouse(packet: MouseInputPacket) {
    if (this.isDemo && this.demoRenderer) {
      this.demoRenderer.handleMouse(packet);
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Coalesce high-frequency 120Hz touchmove packets to ~60Hz so upstream never queues
      if (packet.type === 'move') {
        const now = performance.now();
        if (now - this.lastMoveSentAt < 16) return;
        this.lastMoveSentAt = now;
      }
      this.ws.send(encodeMousePacket(packet));
    }
  }

  public sendKey(packet: KeyInputPacket) {
    if (this.isDemo && this.demoRenderer) {
      this.demoRenderer.handleKey(packet);
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(encodeKeyPacket(packet));
    }
  }

  public setQuality(preset: QualityPreset) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'set_quality', quality: preset }));
    }
  }

  public getRemoteDimensions() {
    return { width: this.remoteWidth, height: this.remoteHeight };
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
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client disconnect');
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.demoRenderer = null;
  }
}
