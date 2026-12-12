import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import type { FitMode, MouseInputPacket, MouseMode } from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';

export interface TouchSurfaceHandle {
  clickAtCursor: (button: 'left' | 'right') => void;
  getCanvas: () => HTMLCanvasElement | null;
  getVideo: () => HTMLVideoElement | null;
}

interface TouchSurfaceProps {
  isDemo: boolean;
  videoMode?: 'canvas' | 'video';
  mouseMode: MouseMode;
  fitMode: FitMode;
  remoteWidth: number;
  remoteHeight: number;
  sensitivity?: number;
  panOffsetY?: number;
  onCursorMove?: (normX: number, normY: number) => void;
  onMousePacket: (packet: MouseInputPacket) => void;
  onGestureToast?: (label: string) => void;
  onTouchActiveChange?: (active: boolean) => void;
}

interface TouchGestureState {
  mode: 'none' | 'single' | 'double-drag' | 'two-finger';
  startTime: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  lastMidY: number;
  movedDistance: number;
  twoFingerMoved: number;
  lastTapTime: number;
  lastTapX: number;
  lastTapY: number;
}

export const TouchSurface = forwardRef<TouchSurfaceHandle, TouchSurfaceProps>(
  (
    {
      isDemo,
      videoMode,
      mouseMode,
      fitMode,
      remoteWidth,
      remoteHeight,
      sensitivity = 1.45,
      panOffsetY = 0,
      onCursorMove,
      onMousePacket,
      onGestureToast,
      onTouchActiveChange,
    },
    ref
  ) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const panLayerRef = useRef<HTMLDivElement | null>(null);
    const activeVideoMode: 'canvas' | 'video' = videoMode ?? (isDemo ? 'canvas' : 'video');

    const getMediaRect = useCallback(() => {
      const active = activeVideoMode === 'canvas' ? canvasRef.current : videoRef.current;
      return active?.getBoundingClientRect() ?? null;
    }, [activeVideoMode]);

    // Remote coordinate cursor state (0..remoteWidth, 0..remoteHeight)
    const cursorRef = useRef({ x: remoteWidth / 2, y: remoteHeight / 2 });
    const [screenCursor, setScreenCursor] = useState({ x: 320, y: 240 });
    const [isDragLock, setIsDragLock] = useState(false);
    const leftPressedRef = useRef(false);
    const touchActiveRef = useRef(false);

    const setTouchActive = useCallback(
      (active: boolean) => {
        if (touchActiveRef.current === active) return;
        touchActiveRef.current = active;
        onTouchActiveChange?.(active);
      },
      [onTouchActiveChange]
    );

    const gestureRef = useRef<TouchGestureState>({
      mode: 'none',
      startTime: 0,
      startX: 0,
      startY: 0,
      lastX: 0,
      lastY: 0,
      lastMidY: 0,
      movedDistance: 0,
      twoFingerMoved: 0,
      lastTapTime: 0,
      lastTapX: 0,
      lastTapY: 0,
    });

    const clampRemote = useCallback(
      (x: number, y: number) => ({
        x: Math.max(0, Math.min(remoteWidth, x)),
        y: Math.max(0, Math.min(remoteHeight, y)),
      }),
      [remoteWidth, remoteHeight]
    );

    const notifyCursorNorm = useCallback(
      (x: number, y: number) => {
        if (remoteWidth > 0 && remoteHeight > 0) {
          onCursorMove?.(x / remoteWidth, y / remoteHeight);
        }
      },
      [remoteWidth, remoteHeight, onCursorMove]
    );

    const syncScreenCursorFromRemote = useCallback(() => {
      const rect = getMediaRect();
      const layerRect = panLayerRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0 || rect.height === 0) return;

      const baseLeft = layerRect ? rect.left - layerRect.left : rect.left;
      const baseTop = layerRect ? rect.top - layerRect.top : rect.top;
      const sx = baseLeft + (cursorRef.current.x / remoteWidth) * rect.width;
      const sy = baseTop + (cursorRef.current.y / remoteHeight) * rect.height;
      setScreenCursor({ x: sx, y: sy });
    }, [getMediaRect, remoteWidth, remoteHeight]);

    useEffect(() => {
      syncScreenCursorFromRemote();
      window.addEventListener('resize', syncScreenCursorFromRemote);
      const vv = window.visualViewport;
      vv?.addEventListener('resize', syncScreenCursorFromRemote);
      return () => {
        window.removeEventListener('resize', syncScreenCursorFromRemote);
        vv?.removeEventListener('resize', syncScreenCursorFromRemote);
      };
    }, [syncScreenCursorFromRemote, fitMode, panOffsetY]);

    const clientToRemote = useCallback(
      (clientX: number, clientY: number) => {
        const rect = getMediaRect();
        if (!rect || rect.width === 0 || rect.height === 0) return cursorRef.current;
        const rx = ((clientX - rect.left) / rect.width) * remoteWidth;
        const ry = ((clientY - rect.top) / rect.height) * remoteHeight;
        return clampRemote(rx, ry);
      },
      [getMediaRect, remoteWidth, remoteHeight, clampRemote]
    );

    const moveCursorRelative = useCallback(
      (dxClient: number, dyClient: number) => {
        const rect = getMediaRect();
        const scaleX = rect && rect.width > 0 ? remoteWidth / rect.width : 1;
        const scaleY = rect && rect.height > 0 ? remoteHeight / rect.height : 1;

        // Subtle pointer acceleration for iPad/Mobile trackpad comfort
        const speed = Math.hypot(dxClient, dyClient);
        const accel = speed > 14 ? 1.35 : speed > 6 ? 1.15 : 1.0;

        const next = clampRemote(
          cursorRef.current.x + dxClient * scaleX * sensitivity * accel,
          cursorRef.current.y + dyClient * scaleY * sensitivity * accel
        );
        cursorRef.current = next;
        syncScreenCursorFromRemote();
        notifyCursorNorm(next.x, next.y);
        onMousePacket({ type: 'move', x: next.x, y: next.y });
      },
      [
        getMediaRect,
        remoteWidth,
        remoteHeight,
        sensitivity,
        clampRemote,
        syncScreenCursorFromRemote,
        notifyCursorNorm,
        onMousePacket,
      ]
    );

    const emitClick = useCallback(
      (button: 'left' | 'right', coords?: { x: number; y: number }) => {
        const pos = coords ?? cursorRef.current;
        onMousePacket({ type: 'move', x: pos.x, y: pos.y });
        onMousePacket({ type: 'down', button, x: pos.x, y: pos.y });
        window.setTimeout(() => {
          onMousePacket({ type: 'up', button, x: pos.x, y: pos.y });
        }, 32);
      },
      [onMousePacket]
    );

    useImperativeHandle(
      ref,
      () => ({
        clickAtCursor: (button: 'left' | 'right') => {
          emitClick(button);
          onGestureToast?.(
            button === 'left'
              ? MESSAGES.gestures.toasts.leftClick
              : MESSAGES.gestures.toasts.rightClick
          );
        },
        getCanvas: () => canvasRef.current,
        getVideo: () => videoRef.current,
      }),
      [emitClick, onGestureToast]
    );

    // ==================== Touch Events (iPad / Tablet / Mobile) ====================
    const releaseLeftButtonIfHeld = useCallback(() => {
      if (!leftPressedRef.current) return;
      leftPressedRef.current = false;
      onMousePacket({
        type: 'up',
        button: 'left',
        x: cursorRef.current.x,
        y: cursorRef.current.y,
      });
      setIsDragLock(false);
    }, [onMousePacket]);

    const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
      e.preventDefault();
      const g = gestureRef.current;
      const now = performance.now();
      setTouchActive(true);

      if (e.touches.length === 2) {
        // Release any active drag lock or Direct Touch 1-finger press before switching to 2-finger gesture
        if (
          g.mode === 'double-drag' ||
          (g.mode === 'single' && mouseMode === 'direct') ||
          leftPressedRef.current
        ) {
          releaseLeftButtonIfHeld();
        }
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        g.mode = 'two-finger';
        g.startTime = now;
        g.lastMidY = midY;
        g.twoFingerMoved = 0;
        return;
      }

      if (e.touches.length === 1) {
        const t = e.touches[0];
        g.startTime = now;
        g.startX = t.clientX;
        g.startY = t.clientY;
        g.lastX = t.clientX;
        g.lastY = t.clientY;
        g.movedDistance = 0;

        if (mouseMode === 'direct') {
          const remotePos = clientToRemote(t.clientX, t.clientY);
          cursorRef.current = remotePos;
          syncScreenCursorFromRemote();
          notifyCursorNorm(remotePos.x, remotePos.y);
          g.mode = 'single';
          leftPressedRef.current = true;
          onMousePacket({ type: 'move', x: remotePos.x, y: remotePos.y });
          onMousePacket({ type: 'down', button: 'left', x: remotePos.x, y: remotePos.y });
          setIsDragLock(true);
          return;
        }

        // Virtual Trackpad Mode: detect Double-Tap-and-Drag (คลิกค้างลากคลุมดำ)
        const timeSinceLastTap = now - g.lastTapTime;
        const distFromLastTap = Math.hypot(t.clientX - g.lastTapX, t.clientY - g.lastTapY);

        if (timeSinceLastTap < 310 && distFromLastTap < 42) {
          g.mode = 'double-drag';
          g.lastTapTime = 0;
          leftPressedRef.current = true;
          setIsDragLock(true);
          onMousePacket({
            type: 'down',
            button: 'left',
            x: cursorRef.current.x,
            y: cursorRef.current.y,
          });
          onGestureToast?.(MESSAGES.gestures.toasts.dragLockActive);
        } else {
          g.mode = 'single';
        }
      }
    };

    const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
      e.preventDefault();
      const g = gestureRef.current;

      if (e.touches.length === 2 && g.mode === 'two-finger') {
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        const dy = midY - g.lastMidY;
        g.lastMidY = midY;
        g.twoFingerMoved += Math.abs(dy);

        if (Math.abs(dy) >= 1.5) {
          onMousePacket({
            type: 'wheel',
            x: cursorRef.current.x,
            y: cursorRef.current.y,
            deltaY: -dy * 2.4,
          });
        }
        return;
      }

      if (e.touches.length === 1) {
        const t = e.touches[0];
        const dx = t.clientX - g.lastX;
        const dy = t.clientY - g.lastY;
        g.lastX = t.clientX;
        g.lastY = t.clientY;
        g.movedDistance += Math.hypot(dx, dy);

        if (mouseMode === 'direct') {
          const remotePos = clientToRemote(t.clientX, t.clientY);
          cursorRef.current = remotePos;
          syncScreenCursorFromRemote();
          notifyCursorNorm(remotePos.x, remotePos.y);
          onMousePacket({ type: 'move', x: remotePos.x, y: remotePos.y });
          return;
        }

        // Virtual Trackpad: relative dx, dy movement (both normal move & double-tap-drag)
        if (g.mode === 'single' || g.mode === 'double-drag') {
          moveCursorRelative(dx, dy);
        }
      }
    };

    const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
      e.preventDefault();
      const g = gestureRef.current;
      const now = performance.now();
      const duration = now - g.startTime;

      if (g.mode === 'two-finger' && e.touches.length === 0) {
        if (duration < 300 && g.twoFingerMoved < 18) {
          emitClick('right');
          onGestureToast?.(MESSAGES.gestures.toasts.rightClick);
        }
        g.mode = 'none';
        setTouchActive(false);
        return;
      }

      if (e.touches.length === 0) {
        setTouchActive(false);
        if (mouseMode === 'direct') {
          releaseLeftButtonIfHeld();
          g.mode = 'none';
          return;
        }

        if (g.mode === 'double-drag') {
          releaseLeftButtonIfHeld();
          g.mode = 'none';
          return;
        }

        if (g.mode === 'single' && duration < 250 && g.movedDistance < 10) {
          // Single tap -> Left Click
          emitClick('left');
          g.lastTapTime = now;
          g.lastTapX = g.startX;
          g.lastTapY = g.startY;
        }

        g.mode = 'none';
      }
    };

    const handleTouchCancel = (e: React.TouchEvent<HTMLDivElement>) => {
      e.preventDefault();
      // Never emit a click on touchcancel; always release any held left button cleanly
      releaseLeftButtonIfHeld();
      gestureRef.current.mode = 'none';
      setTouchActive(false);
    };

    // ==================== Desktop Pointer / Mouse Fallback ====================
    const mouseDownRef = useRef(false);
    const mouseDownButtonRef = useRef<'left' | 'right' | 'middle'>('left');

    useEffect(() => {
      const releaseStuckMouse = () => {
        if (!mouseDownRef.current) return;
        mouseDownRef.current = false;
        onMousePacket({
          type: 'up',
          button: mouseDownButtonRef.current,
          x: cursorRef.current.x,
          y: cursorRef.current.y,
        });
      };
      window.addEventListener('mouseup', releaseStuckMouse);
      window.addEventListener('blur', releaseStuckMouse);
      return () => {
        window.removeEventListener('mouseup', releaseStuckMouse);
        window.removeEventListener('blur', releaseStuckMouse);
        releaseStuckMouse();
        releaseLeftButtonIfHeld();
      };
    }, [onMousePacket, releaseLeftButtonIfHeld]);

    const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
      const remotePos = clientToRemote(e.clientX, e.clientY);
      cursorRef.current = remotePos;
      syncScreenCursorFromRemote();
      notifyCursorNorm(remotePos.x, remotePos.y);
      onMousePacket({ type: 'move', x: remotePos.x, y: remotePos.y });
    };

    const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      mouseDownRef.current = true;
      const remotePos = clientToRemote(e.clientX, e.clientY);
      cursorRef.current = remotePos;
      syncScreenCursorFromRemote();
      notifyCursorNorm(remotePos.x, remotePos.y);
      const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
      mouseDownButtonRef.current = button;
      onMousePacket({ type: 'down', button, x: remotePos.x, y: remotePos.y });
    };

    const handleMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
      if (!mouseDownRef.current) return;
      mouseDownRef.current = false;
      const remotePos = clientToRemote(e.clientX, e.clientY);
      const button = e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
      onMousePacket({ type: 'up', button, x: remotePos.x, y: remotePos.y });
    };

    const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
      onMousePacket({
        type: 'wheel',
        x: cursorRef.current.x,
        y: cursorRef.current.y,
        deltaX: e.deltaX,
        deltaY: e.deltaY,
      });
    };

    return (
      <div
        ref={stageRef}
        className="canvas-stage"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onMouseMove={handleMouseMove}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onWheel={handleWheel}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div
          ref={panLayerRef}
          className="canvas-pan-layer"
          style={{
            transform: panOffsetY > 0 ? `translate3d(0, -${panOffsetY}px, 0)` : undefined,
          }}
        >
          {/* Always keep both canvas (for 0ms WebCodecs & Sandbox) and video (fallback) mounted */}
          <canvas
            ref={canvasRef}
            className={`remote-canvas fit-${fitMode}`}
            style={{ display: activeVideoMode === 'canvas' ? 'block' : 'none' }}
            width={remoteWidth}
            height={remoteHeight}
          />
          <video
            ref={videoRef}
            className={`remote-canvas fit-${fitMode}`}
            style={{ display: activeVideoMode === 'video' ? 'block' : 'none' }}
            autoPlay
            playsInline
            muted
          />

          {/* Always-visible Virtual Cursor in Trackpad Mode (pixel-locked inside pan layer) */}
          {mouseMode === 'trackpad' && (
            <div
              className={`virtual-cursor ${isDragLock ? 'dragging' : ''}`}
              style={{
                transform: `translate3d(${screenCursor.x}px, ${screenCursor.y}px, 0)`,
              }}
              aria-hidden="true"
            >
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                <path
                  d="M4.5 2.5L19.5 11.5L12.5 13.5L9.5 20.5L4.5 2.5Z"
                  fill={isDragLock ? '#111111' : '#ffffff'}
                  stroke={isDragLock ? '#ffffff' : '#111111'}
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
          )}
        </div>
      </div>
    );
  }
);

TouchSurface.displayName = 'TouchSurface';
