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
import { formatRemoteId } from '../utils/storage';

interface RemoteSessionProps {
  params: ConnectionParams;
  onDisconnect: () => void;
  onSwitchToDemo: () => void;
}

export const RemoteSession: React.FC<RemoteSessionProps> = ({
  params,
  onDisconnect,
  onSwitchToDemo,
}) => {
  const clientRef = useRef<RustDeskWebClient | null>(null);
  const surfaceRef = useRef<TouchSurfaceHandle | null>(null);
  const nativeKbRef = useRef<NativeKeyboardHandle | null>(null);

  const [phase, setPhase] = useState<ConnectionPhase>('resolving');
  const [statusDetail, setStatusDetail] = useState<string>('Connecting...');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [mouseMode, setMouseMode] = useState<MouseMode>('trackpad');
  const [fitMode, setFitMode] = useState<FitMode>('contain');
  const [resolutionMode, setResolutionMode] = useState<ResolutionMode>('auto');
  const [nativeKbActive, setNativeKbActive] = useState(false);
  const [virtualKbOpen, setVirtualKbOpen] = useState(false);
  const [topbarCollapsed, setTopbarCollapsed] = useState(false);

  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);

  const [stats, setStats] = useState<RemoteSessionStats>({
    remoteWidth: 1920,
    remoteHeight: 1080,
    fps: 0,
    latencyMs: 0,
    codec: 'Initializing',
    serverLabel: params.server.idServer,
    isDemo: Boolean(params.demoMode),
  });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 1300);
  }, []);

  useEffect(() => {
    const client = new RustDeskWebClient({
      onPhaseChange: (nextPhase, detail) => {
        setPhase(nextPhase);
        if (detail) setStatusDetail(detail);
      },
      onStatsUpdate: (nextStats) => {
        setStats(nextStats);
      },
      onError: (msg) => {
        setErrorMsg(msg);
      },
    });

    clientRef.current = client;
    client.attachMedia(
      surfaceRef.current?.getCanvas() ?? null,
      surfaceRef.current?.getVideo() ?? null
    );
    client.connect(params);

    return () => {
      client.disconnect();
      clientRef.current = null;
      if (toastTimer.current) window.clearTimeout(toastTimer.current);
    };
  }, [params]);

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
      showToast(next === 'trackpad' ? 'Virtual Trackpad Mode' : 'Direct Touch Mode');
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
          ? 'Fit Screen (Contain)'
          : next === 'cover'
          ? 'Fill Screen (Cover)'
          : 'Native 1:1 Resolution'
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
          ? 'Resolution: Auto (ปรับอัตโนมัติ)'
          : `Resolution: ${next}`
      );
      return next;
    });
  };

  return (
    <div className="session-root">
      {/* Collapsible Minimal Status Pill (tap to collapse/expand without stealing keyboard focus) */}
      <button
        type="button"
        className={`session-topbar ${topbarCollapsed ? 'collapsed' : ''}`}
        title={topbarCollapsed ? 'แตะเพื่อขยายแถบสถานะ' : 'แตะเพื่อพับแถบสถานะ'}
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
        <span className="live-dot" />
        {topbarCollapsed ? (
          <span>{stats.latencyMs}ms</span>
        ) : (
          <>
            <span>
              {params.demoMode
                ? 'SANDBOX'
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
        onMousePacket={handleMousePacket}
        onGestureToast={showToast}
      />

      {/* Hidden Native iPadOS / Android Keyboard Bridge, Virtual Keyboard & Floating Dock
          are mounted ONLY after the remote session is connected so they never clutter login/connecting views */}
      {phase === 'connected' && (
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
            onToggleMouseMode={handleToggleMouseMode}
            onLeftClick={() => surfaceRef.current?.clickAtCursor('left')}
            onRightClick={() => surfaceRef.current?.clickAtCursor('right')}
            onToggleNativeKeyboard={handleToggleNativeKeyboard}
            onToggleVirtualKeyboard={() => setVirtualKbOpen((v) => !v)}
            onCycleFitMode={handleCycleFitMode}
            onCycleResolution={handleCycleResolution}
            onPreserveKeyboard={() => nativeKbRef.current?.focus()}
            onDisconnect={onDisconnect}
          />
        </>
      )}

      {/* Connecting / Error Overlay */}
      {phase !== 'connected' && (
        <div className="session-overlay">
          <div className="session-modal">
            <h3>
              {phase === 'error'
                ? 'Connection Failed'
                : phase === 'authenticating'
                ? 'Authenticating...'
                : 'Connecting to RustDesk...'}
            </h3>
            <p>{phase === 'error' ? errorMsg : statusDetail}</p>
            <div className="modal-actions">
              {phase === 'error' && (
                <button
                  type="button"
                  className="btn-connect"
                  onClick={onSwitchToDemo}
                >
                  เปิดโหมดทดสอบ (Sandbox)
                </button>
              )}
              <button
                type="button"
                className="btn-quiet"
                onClick={onDisconnect}
              >
                กลับหน้าหลัก
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
