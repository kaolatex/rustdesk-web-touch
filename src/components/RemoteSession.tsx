import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ConnectionParams,
  ConnectionPhase,
  FitMode,
  KeyInputPacket,
  MouseInputPacket,
  MouseMode,
  RemoteSessionStats,
  ResolutionMode,
} from '../types/rustdesk';
import { RustDeskWebClient } from '../core/client';
import { TouchSurface, type TouchSurfaceHandle } from './TouchSurface';
import {
  NativeKeyboardBridge,
  type NativeKeyboardHandle,
} from './NativeKeyboardBridge';
import { VirtualKeyboardOverlay } from './VirtualKeyboardOverlay';
import { FloatingDock } from './FloatingDock';
import { TelemetryHud } from './TelemetryHud';
import { formatRemoteId } from '../utils/storage';
import { MESSAGES } from '../i18n/messages';

const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_BACKOFF_MS = 1200;

interface RemoteSessionProps {
  params: ConnectionParams;
  onDisconnect: () => void;
}

interface ViewportMetrics {
  height: number;
  offsetTop: number;
  keyboardInset: number;
}

function readViewportMetrics(): ViewportMetrics {
  const vv = window.visualViewport;
  const height = Math.round(vv?.height ?? window.innerHeight);
  const offsetTop = Math.round(vv?.offsetTop ?? 0);
  const keyboardInset = Math.max(0, Math.round(window.innerHeight - height));
  return { height, offsetTop, keyboardInset };
}

export const RemoteSession: React.FC<RemoteSessionProps> = ({
  params,
  onDisconnect,
}) => {
  const clientRef = useRef<RustDeskWebClient | null>(null);
  const surfaceRef = useRef<TouchSurfaceHandle | null>(null);
  const nativeKbRef = useRef<NativeKeyboardHandle | null>(null);

  const manualDisconnectRef = useRef(false);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);

  const [phase, setPhase] = useState<ConnectionPhase>('resolving');
  const [statusDetail, setStatusDetail] = useState<string>(
    MESSAGES.session.phases.resolving
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [mouseMode, setMouseMode] = useState<MouseMode>('trackpad');
  const [fitMode, setFitMode] = useState<FitMode>('contain');
  const [resolutionMode, setResolutionMode] = useState<ResolutionMode>('auto');
  const [nativeKbActive, setNativeKbActive] = useState(false);
  const [virtualKbOpen, setVirtualKbOpen] = useState(false);
  const [topbarCollapsed, setTopbarCollapsed] = useState(false);
  const [telemetryOpen, setTelemetryOpen] = useState(false);

  const [viewport, setViewport] = useState<ViewportMetrics>(() => readViewportMetrics());
  const cursorNormYRef = useRef(0.5);
  const [cursorNormY, setCursorNormY] = useState(0.5);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  const [stats, setStats] = useState<RemoteSessionStats>({
    remoteWidth: 1920,
    remoteHeight: 1080,
    fps: 0,
    latencyMs: 0,
    codec: MESSAGES.brand.protocolBadge,
    serverLabel: params.demoMode
      ? MESSAGES.telemetry.routeSandbox
      : MESSAGES.telemetry.routeNatP2p,
    isDemo: Boolean(params.demoMode),
    displayIndex: 0,
    displayCount: 1,
    decoderMode: params.demoMode
      ? MESSAGES.telemetry.decoderSandbox
      : MESSAGES.telemetry.decoderWebRtcVideo,
  });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 1600);
  }, []);

  const acquireWakeLock = useCallback(async () => {
    if (manualDisconnectRef.current) return;
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> };
    };
    if (!nav.wakeLock) return;
    try {
      if (wakeLockRef.current && !wakeLockRef.current.released) return;
      wakeLockRef.current = await nav.wakeLock.request('screen');
    } catch {
      // Ignore Wake Lock rejections (unsupported browser or Low Power Mode)
    }
  }, []);

  const releaseWakeLock = useCallback(() => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel && !sentinel.released) {
      sentinel.release().catch(() => {
        // Ignore release errors
      });
    }
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const scheduleSilentReconnect = useCallback(
    (immediate = false) => {
      if (manualDisconnectRef.current || params.demoMode) return;

      if (reconnectAttemptRef.current >= MAX_RECONNECT_ATTEMPTS) {
        clearReconnectTimer();
        setPhase('error');
        setErrorMsg(MESSAGES.errors.p2pDisconnected);
        return;
      }

      reconnectAttemptRef.current += 1;
      const attempt = reconnectAttemptRef.current;
      setErrorMsg(null);
      setPhase('reconnecting');
      setStatusDetail(
        MESSAGES.session.details.reconnectingAttempt(attempt, MAX_RECONNECT_ATTEMPTS)
      );

      clearReconnectTimer();
      const delay = immediate ? 0 : RECONNECT_BACKOFF_MS;
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (manualDisconnectRef.current) return;
        clientRef.current?.connect(params);
      }, delay);
    },
    [clearReconnectTimer, params]
  );

  // Track iOS / iPadOS visualViewport height & offsetTop for keyboard layout & dock clamping
  useEffect(() => {
    const updateViewport = () => {
      setViewport(readViewportMetrics());
    };
    updateViewport();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', updateViewport);
    vv?.addEventListener('scroll', updateViewport);
    window.addEventListener('resize', updateViewport);
    return () => {
      vv?.removeEventListener('resize', updateViewport);
      vv?.removeEventListener('scroll', updateViewport);
      window.removeEventListener('resize', updateViewport);
    };
  }, []);

  // Sync latest cursor Y when keyboard transitions to active
  const keyboardActive = nativeKbActive || viewport.keyboardInset > 80 || virtualKbOpen;
  useEffect(() => {
    if (keyboardActive) {
      setCursorNormY(cursorNormYRef.current);
    }
  }, [keyboardActive]);

  const handleCursorMove = useCallback((_normX: number, normY: number) => {
    cursorNormYRef.current = normY;
    setCursorNormY((prev) => (Math.abs(prev - normY) > 0.015 ? normY : prev));
  }, []);

  const autoPanY =
    keyboardActive && cursorNormY > 0.5
      ? Math.round(
          Math.min(
            viewport.height * 0.42,
            (cursorNormY - 0.42) * viewport.height * 0.85
          )
        )
      : 0;

  // Screen Wake Lock lifecycle
  useEffect(() => {
    if (phase === 'connected') {
      void acquireWakeLock();
    } else if (phase === 'error') {
      releaseWakeLock();
    }
  }, [phase, acquireWakeLock, releaseWakeLock]);

  // Connect WebRTC P2P / Sandbox Client
  useEffect(() => {
    manualDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;

    const client = new RustDeskWebClient({
      onPhaseChange: (nextPhase, detail) => {
        if (nextPhase === 'connected') {
          reconnectAttemptRef.current = 0;
          clearReconnectTimer();
          setErrorMsg(null);
          setPhase('connected');
          if (detail) setStatusDetail(detail);
          return;
        }
        // Keep non-blocking reconnecting indicator while silent retries are underway
        if (
          reconnectAttemptRef.current > 0 &&
          (nextPhase === 'resolving' || nextPhase === 'authenticating')
        ) {
          setPhase('reconnecting');
          setStatusDetail(
            MESSAGES.session.details.reconnectingAttempt(
              reconnectAttemptRef.current,
              MAX_RECONNECT_ATTEMPTS
            )
          );
          return;
        }
        setPhase(nextPhase);
        if (detail) setStatusDetail(detail);
      },
      onStatsUpdate: (nextStats) => {
        setStats(nextStats);
      },
      onError: (msg) => {
        // Retry silently if we are in an auto-reconnect cycle and error is not wrong password
        if (
          !manualDisconnectRef.current &&
          !params.demoMode &&
          reconnectAttemptRef.current > 0 &&
          reconnectAttemptRef.current < MAX_RECONNECT_ATTEMPTS &&
          msg !== MESSAGES.errors.wrongPassword
        ) {
          scheduleSilentReconnect(false);
          return;
        }
        clearReconnectTimer();
        setPhase('error');
        setErrorMsg(msg);
      },
      onUnexpectedDisconnect: () => {
        if (manualDisconnectRef.current || params.demoMode) return;
        scheduleSilentReconnect(false);
      },
      onClipboardData: (text) => {
        if (!text) {
          showToast(MESSAGES.clipboard.remoteEmpty);
          return;
        }
        if (navigator.clipboard?.writeText) {
          navigator.clipboard
            .writeText(text)
            .then(() => {
              showToast(MESSAGES.clipboard.copiedFromHost);
            })
            .catch(() => {
              window.prompt(MESSAGES.clipboard.fallbackReceivePrompt, text);
            });
        } else {
          window.prompt(MESSAGES.clipboard.fallbackReceivePrompt, text);
        }
      },
    });

    clientRef.current = client;
    client.attachMedia(
      surfaceRef.current?.getCanvas() ?? null,
      surfaceRef.current?.getVideo() ?? null
    );
    client.connect(params);

    return () => {
      clearReconnectTimer();
      releaseWakeLock();
      client.disconnect();
      clientRef.current = null;
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, [params, clearReconnectTimer, releaseWakeLock, scheduleSilentReconnect, showToast]);

  // Silent Auto-Reconnect & Keyframe Refresh on iOS/Browser Tab Return
  useEffect(() => {
    const handleReturnToForeground = () => {
      if (document.visibilityState === 'hidden') return;
      if (manualDisconnectRef.current) return;

      const client = clientRef.current;
      if (!client) return;

      if (client.isConnected()) {
        void acquireWakeLock();
        client.requestKeyframe();
      } else if (!params.demoMode) {
        reconnectAttemptRef.current = 0;
        scheduleSilentReconnect(true);
      }
    };

    document.addEventListener('visibilitychange', handleReturnToForeground);
    window.addEventListener('pageshow', handleReturnToForeground);
    return () => {
      document.removeEventListener('visibilitychange', handleReturnToForeground);
      window.removeEventListener('pageshow', handleReturnToForeground);
    };
  }, [params.demoMode, acquireWakeLock, scheduleSilentReconnect]);

  const handleManualDisconnect = useCallback(() => {
    manualDisconnectRef.current = true;
    clearReconnectTimer();
    releaseWakeLock();
    clientRef.current?.disconnect();
    onDisconnect();
  }, [clearReconnectTimer, releaseWakeLock, onDisconnect]);

  const handleRetryConnect = useCallback(() => {
    manualDisconnectRef.current = false;
    reconnectAttemptRef.current = 0;
    clearReconnectTimer();
    setErrorMsg(null);
    setPhase('resolving');
    setStatusDetail(MESSAGES.session.details.resolvingHost(params.remoteId));
    clientRef.current?.connect(params);
  }, [clearReconnectTimer, params]);

  const handleMousePacket = useCallback((packet: MouseInputPacket) => {
    clientRef.current?.sendMouse(packet);
  }, []);

  const handleKeyPacket = useCallback((packet: KeyInputPacket) => {
    clientRef.current?.sendKey(packet);
  }, []);

  // Forward physical desktop/Bluetooth keyboard events when native hidden input isn't focused
  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (phase !== 'connected') return;
      if (nativeKbRef.current?.isFocused()) return;

      const keyMap: Record<string, string> = {
        Enter: 'Return',
        ArrowUp: 'UpArrow',
        ArrowDown: 'DownArrow',
        ArrowLeft: 'LeftArrow',
        ArrowRight: 'RightArrow',
        ' ': 'Space',
      };
      const mapped = keyMap[e.key] ?? e.key;
      clientRef.current?.sendKey({
        type: 'key',
        key: mapped,
        code: e.code,
        down: true,
        modifiers: [
          ...(e.ctrlKey ? (['Control'] as const) : []),
          ...(e.altKey ? (['Alt'] as const) : []),
          ...(e.shiftKey ? (['Shift'] as const) : []),
          ...(e.metaKey ? (['Meta'] as const) : []),
        ],
      });
    };

    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [phase]);

  const handleToggleMouseMode = () => {
    setMouseMode((prev) => {
      const next = prev === 'trackpad' ? 'direct' : 'trackpad';
      showToast(
        next === 'trackpad'
          ? MESSAGES.session.modes.trackpadActive
          : MESSAGES.session.modes.directTouchActive
      );
      return next;
    });
  };

  const handleToggleNativeKeyboard = () => {
    if (nativeKbRef.current?.isFocused()) {
      nativeKbRef.current.blur();
    } else {
      nativeKbRef.current?.focus();
    }
  };

  const handleCycleFitMode = () => {
    setFitMode((prev) => {
      const next: FitMode =
        prev === 'contain' ? 'cover' : prev === 'cover' ? 'native' : 'contain';
      showToast(
        next === 'contain'
          ? MESSAGES.session.modes.fitContain
          : next === 'cover'
          ? MESSAGES.session.modes.fitCover
          : MESSAGES.session.modes.fitNative
      );
      return next;
    });
  };

  const handleCycleResolution = () => {
    const order: ResolutionMode[] = ['auto', '1080p', '720p', '540p'];
    setResolutionMode((prev) => {
      const next = order[(order.indexOf(prev) + 1) % order.length];
      clientRef.current?.setResolution(next);
      showToast(
        next === 'auto'
          ? MESSAGES.session.modes.resolutionAuto
          : MESSAGES.session.modes.resolutionFixed(next)
      );
      return next;
    });
  };

  const handleSwitchDisplay = () => {
    const count = stats.displayCount ?? 1;
    if (count <= 1) return;
    const nextIdx = ((stats.displayIndex ?? 0) + 1) % count;
    clientRef.current?.switchDisplay(nextIdx);
    showToast(MESSAGES.session.modes.displaySwitched(nextIdx, count));
  };

  const handleSendClipboard = async () => {
    try {
      if (navigator.clipboard?.readText) {
        const text = await navigator.clipboard.readText();
        if (text) {
          clientRef.current?.sendClipboardToHost(text);
          showToast(MESSAGES.clipboard.sentToHost);
          return;
        }
      }
    } catch {
      // Fallback to prompt on restricted iOS Safari clipboard read
    }
    const manualText = window.prompt(MESSAGES.clipboard.fallbackSendPrompt);
    if (manualText) {
      clientRef.current?.sendClipboardToHost(manualText);
      showToast(MESSAGES.clipboard.sentToHost);
    }
  };

  const handleReceiveClipboard = () => {
    clientRef.current?.requestHostClipboard();
  };

  const isSessionInteractive = phase === 'connected' || phase === 'reconnecting';
  const showBlockingModal =
    phase === 'resolving' || phase === 'authenticating' || phase === 'error';

  return (
    <div
      className="session-root"
      style={{
        height: `${viewport.height}px`,
        top: `${viewport.offsetTop}px`,
      }}
    >
      {/* Collapsible Minimal Status Pill (tap to collapse/expand without stealing keyboard focus) */}
      <button
        type="button"
        className={`session-topbar ${topbarCollapsed ? 'collapsed' : ''}`}
        title={
          topbarCollapsed ? MESSAGES.session.topbar.expand : MESSAGES.session.topbar.collapse
        }
        onTouchStart={(e) => e.stopPropagation()}
        onMouseDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
        }}
        onPointerDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
        }}
        onClick={() => setTopbarCollapsed((v) => !v)}
      >
        <span
          className={`live-dot ${phase === 'reconnecting' ? 'reconnecting' : ''}`}
        />
        {topbarCollapsed ? (
          <span>{stats.latencyMs}ms</span>
        ) : (
          <>
            <span>
              {params.demoMode
                ? MESSAGES.session.topbar.sandboxBadge
                : params.alias || formatRemoteId(params.remoteId)}
            </span>
            <span style={{ opacity: 0.45 }}>•</span>
            <span>
              {stats.remoteWidth}×{stats.remoteHeight}
            </span>
            <span style={{ opacity: 0.45 }}>•</span>
            <span>{stats.fps} fps</span>
            <span style={{ opacity: 0.45 }}>•</span>
            <span>{stats.latencyMs} ms</span>
            {!params.demoMode && (
              <>
                <span style={{ opacity: 0.45 }}>•</span>
                <span>{stats.serverLabel}</span>
              </>
            )}
          </>
        )}
      </button>

      {/* Non-blocking Silent Auto-Reconnect Banner */}
      {phase === 'reconnecting' && (
        <div className="reconnecting-banner" role="status">
          <span className="reconnecting-dot" />
          <span>{statusDetail || MESSAGES.session.phases.reconnecting}</span>
        </div>
      )}

      {/* Real-Time Telemetry HUD */}
      {isSessionInteractive && (
        <TelemetryHud
          visible={telemetryOpen}
          stats={stats}
          onClose={() => setTelemetryOpen(false)}
        />
      )}

      {/* Gesture Toast */}
      {toast && <div className="gesture-toast">{toast}</div>}

      {/* Dual Mouse / Touch Surface + Remote WebRTC Video / Sandbox Canvas */}
      <TouchSurface
        ref={surfaceRef}
        isDemo={Boolean(params.demoMode)}
        mouseMode={mouseMode}
        fitMode={fitMode}
        remoteWidth={stats.remoteWidth}
        remoteHeight={stats.remoteHeight}
        panOffsetY={autoPanY}
        onCursorMove={handleCursorMove}
        onMousePacket={handleMousePacket}
        onGestureToast={showToast}
      />

      {/* Hidden Native iPadOS / Android Keyboard Bridge, Virtual Keyboard & Floating Dock */}
      {isSessionInteractive && (
        <>
          <NativeKeyboardBridge
            ref={nativeKbRef}
            onKeyPacket={handleKeyPacket}
            onFocusChange={setNativeKbActive}
          />

          <VirtualKeyboardOverlay
            visible={virtualKbOpen}
            onClose={() => setVirtualKbOpen(false)}
            onKeyPacket={handleKeyPacket}
            onGestureToast={showToast}
          />

          <FloatingDock
            mouseMode={mouseMode}
            fitMode={fitMode}
            resolutionMode={resolutionMode}
            nativeKeyboardActive={nativeKbActive}
            virtualKeyboardOpen={virtualKbOpen}
            telemetryOpen={telemetryOpen}
            viewportHeight={viewport.height}
            viewportOffsetTop={viewport.offsetTop}
            displayIndex={stats.displayIndex}
            displayCount={stats.displayCount}
            onToggleMouseMode={handleToggleMouseMode}
            onLeftClick={() => surfaceRef.current?.clickAtCursor('left')}
            onRightClick={() => surfaceRef.current?.clickAtCursor('right')}
            onToggleNativeKeyboard={handleToggleNativeKeyboard}
            onToggleVirtualKeyboard={() => setVirtualKbOpen((v) => !v)}
            onCycleFitMode={handleCycleFitMode}
            onCycleResolution={handleCycleResolution}
            onToggleTelemetry={() => setTelemetryOpen((v) => !v)}
            onSwitchDisplay={handleSwitchDisplay}
            onSendClipboard={handleSendClipboard}
            onReceiveClipboard={handleReceiveClipboard}
            onPreserveKeyboard={() => nativeKbRef.current?.focus()}
            onDisconnect={handleManualDisconnect}
          />
        </>
      )}

      {/* Connecting / Error Overlay */}
      {showBlockingModal && (
        <div className="session-overlay">
          <div className="session-modal">
            <h3>
              {phase === 'error'
                ? MESSAGES.session.modal.errorTitle
                : phase === 'authenticating'
                ? MESSAGES.session.modal.authenticatingTitle
                : MESSAGES.session.modal.connectingTitle}
            </h3>
            <p>{phase === 'error' ? errorMsg : statusDetail}</p>
            <div className="modal-actions">
              {phase === 'error' && (
                <button
                  type="button"
                  className="btn-connect"
                  onClick={handleRetryConnect}
                >
                  {MESSAGES.session.actions.reconnect}
                </button>
              )}
              <button
                type="button"
                className="btn-quiet"
                onClick={handleManualDisconnect}
              >
                {MESSAGES.session.actions.returnHome}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
