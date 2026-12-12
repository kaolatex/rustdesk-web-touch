import React, { useEffect, useRef, useState } from 'react';
import {
  GripVertical,
  MousePointer2,
  Hand,
  Keyboard,
  Command,
  Maximize2,
  Monitor,
  HelpCircle,
  Power,
  X,
  ChevronRight,
  SlidersHorizontal,
  Activity,
  Clipboard,
  Upload,
  Download,
  Image as ImageIcon,
  MonitorSmartphone,
  Volume2,
  VolumeX,
  FolderOpen,
  Shield,
} from 'lucide-react';
import type { FitMode, MouseMode, ResolutionMode } from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';

interface FloatingDockProps {
  mouseMode: MouseMode;
  fitMode: FitMode;
  resolutionMode: ResolutionMode;
  nativeKeyboardActive: boolean;
  virtualKeyboardOpen: boolean;
  telemetryOpen: boolean;
  audioEnabled: boolean;
  fileManagerOpen: boolean;
  securityControlsOpen: boolean;
  viewportHeight: number;
  viewportOffsetTop: number;
  displayIndex?: number;
  displayCount?: number;
  onToggleMouseMode: () => void;
  onLeftClick: () => void;
  onRightClick: () => void;
  onToggleNativeKeyboard: () => void;
  onToggleVirtualKeyboard: () => void;
  onCycleFitMode: () => void;
  onCycleResolution: () => void;
  onToggleTelemetry: () => void;
  onToggleAudio: () => void;
  onToggleFileManager: () => void;
  onToggleSecurityControls: () => void;
  onSwitchDisplay?: () => void;
  onSendClipboard: () => void;
  onSendClipboardImage: () => void;
  onReceiveClipboard: () => void;
  onPreserveKeyboard?: () => void;
  onDisconnect: () => void;
}

export const FloatingDock: React.FC<FloatingDockProps> = ({
  mouseMode,
  fitMode,
  resolutionMode,
  nativeKeyboardActive,
  virtualKeyboardOpen,
  telemetryOpen,
  audioEnabled,
  fileManagerOpen,
  securityControlsOpen,
  viewportHeight,
  viewportOffsetTop,
  displayIndex = 0,
  displayCount = 1,
  onToggleMouseMode,
  onLeftClick,
  onRightClick,
  onToggleNativeKeyboard,
  onToggleVirtualKeyboard,
  onCycleFitMode,
  onCycleResolution,
  onToggleTelemetry,
  onToggleAudio,
  onToggleFileManager,
  onToggleSecurityControls,
  onSwitchDisplay,
  onSendClipboard,
  onSendClipboardImage,
  onReceiveClipboard,
  onPreserveKeyboard,
  onDisconnect,
}) => {
  const dockRef = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: 16, y: 72 });
  const preferredYRef = useRef<number | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [showClipboard, setShowClipboard] = useState(false);

  const dragState = useRef<{
    dragging: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
  }>({ dragging: false, moved: false, startX: 0, startY: 0, offsetX: 0, offsetY: 0 });

  const getBounds = () => {
    const dockW = dockRef.current?.offsetWidth ?? (collapsed ? 46 : 480);
    const dockH = dockRef.current?.offsetHeight ?? 54;
    const minY = 8;
    const maxY = Math.max(minY, viewportHeight - dockH - 10);
    const maxX = Math.max(8, window.innerWidth - dockW - 8);
    return { dockW, dockH, minY, maxY, maxX };
  };

  // Place dock centered near bottom on initial mount
  useEffect(() => {
    const dockW = dockRef.current?.offsetWidth ?? 480;
    const dockH = dockRef.current?.offsetHeight ?? 54;
    const x = Math.max(12, Math.round((window.innerWidth - dockW) / 2));
    const y = Math.max(48, viewportHeight - dockH - 18);
    preferredYRef.current = y;
    setPos({ x, y });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-clamp position whenever dock expands/collapses or visualViewport height changes (e.g. iOS keyboard)
  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      const { minY, maxY, maxX } = getBounds();
      setPos((prev) => {
        const targetY = preferredYRef.current ?? prev.y;
        return {
          x: Math.max(8, Math.min(maxX, prev.x)),
          y: Math.max(minY, Math.min(maxY, targetY)),
        };
      });
    });
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collapsed, viewportHeight, displayCount]);

  // Close local popovers when external modals open
  useEffect(() => {
    if (securityControlsOpen || fileManagerOpen) {
      setShowClipboard(false);
      setShowGuide(false);
    }
  }, [securityControlsOpen, fileManagerOpen]);

  const clampPosition = (x: number, y: number) => {
    const { minY, maxY, maxX } = getBounds();
    return {
      x: Math.max(8, Math.min(maxX, x)),
      y: Math.max(minY, Math.min(maxY, y)),
    };
  };

  const handleDragStart = (e: React.PointerEvent<HTMLElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const localY = e.clientY - viewportOffsetTop;
    dragState.current = {
      dragging: true,
      moved: false,
      startX: e.clientX,
      startY: localY,
      offsetX: e.clientX - pos.x,
      offsetY: localY - pos.y,
    };
  };

  const handleDragMove = (e: React.PointerEvent<HTMLElement>) => {
    if (!dragState.current.dragging) return;
    e.stopPropagation();
    const localY = e.clientY - viewportOffsetTop;
    if (
      Math.hypot(e.clientX - dragState.current.startX, localY - dragState.current.startY) > 6
    ) {
      dragState.current.moved = true;
    }
    const next = clampPosition(
      e.clientX - dragState.current.offsetX,
      localY - dragState.current.offsetY
    );
    preferredYRef.current = next.y;
    setPos(next);
  };

  const handleDragEnd = (e: React.PointerEvent<HTMLElement>, expandOnTap = false) => {
    if (!dragState.current.dragging) return;
    e.stopPropagation();
    const wasTap = !dragState.current.moved;
    dragState.current.dragging = false;
    if (expandOnTap && wasTap) {
      setCollapsed(false);
      if (nativeKeyboardActive) {
        window.setTimeout(() => onPreserveKeyboard?.(), 20);
      }
    }
  };

  const keepFocus = (e: React.MouseEvent | React.PointerEvent) => {
    e.preventDefault();
  };

  const fitLabel =
    fitMode === 'contain'
      ? MESSAGES.dock.fitContainShort
      : fitMode === 'cover'
      ? MESSAGES.dock.fitCoverShort
      : MESSAGES.dock.fitNativeShort;
  const resLabel =
    resolutionMode === 'auto' ? MESSAGES.dock.resolutionAutoShort : resolutionMode;

  return (
    <>
      {collapsed ? (
        <button
          ref={(el) => {
            dockRef.current = el;
          }}
          type="button"
          className="floating-dock-collapsed"
          style={{ left: pos.x, top: pos.y }}
          title={MESSAGES.dock.expandDock}
          aria-label={MESSAGES.dock.expandDock}
          onTouchStart={(e) => e.stopPropagation()}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
          onPointerDown={handleDragStart}
          onPointerMove={handleDragMove}
          onPointerUp={(e) => handleDragEnd(e, true)}
          onPointerCancel={(e) => handleDragEnd(e, false)}
        >
          <SlidersHorizontal size={18} />
        </button>
      ) : (
        <div
          ref={(el) => {
            dockRef.current = el;
          }}
          className="floating-dock"
          style={{
            left: pos.x,
            top: pos.y,
          }}
          onTouchStart={(e) => e.stopPropagation()}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
        >
          {/* Drag Handle */}
          <div
            className="dock-drag-handle"
            title={MESSAGES.dock.dragHandle}
            onPointerDown={handleDragStart}
            onPointerMove={handleDragMove}
            onPointerUp={(e) => handleDragEnd(e, false)}
            onPointerCancel={(e) => handleDragEnd(e, false)}
          >
            <GripVertical size={16} />
          </div>

          {/* Dual Mouse Mode Toggle */}
          <button
            type="button"
            className={`dock-btn ${mouseMode === 'trackpad' ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={onToggleMouseMode}
            title={
              mouseMode === 'trackpad'
                ? MESSAGES.dock.switchToDirectTouch
                : MESSAGES.dock.switchToTrackpad
            }
          >
            {mouseMode === 'trackpad' ? <MousePointer2 size={15} /> : <Hand size={15} />}
            <span>
              {mouseMode === 'trackpad'
                ? MESSAGES.dock.trackpadShort
                : MESSAGES.dock.directTouchShort}
            </span>
          </button>

          <div className="dock-divider" />

          {/* Dedicated Left / Right Click Buttons */}
          <button
            type="button"
            className="dock-btn"
            onMouseDown={keepFocus}
            onClick={onLeftClick}
            title={MESSAGES.dock.leftClick}
            aria-label={MESSAGES.dock.leftClick}
          >
            L
          </button>
          <button
            type="button"
            className="dock-btn"
            onMouseDown={keepFocus}
            onClick={onRightClick}
            title={MESSAGES.dock.rightClick}
            aria-label={MESSAGES.dock.rightClick}
          >
            R
          </button>

          <div className="dock-divider" />

          {/* Native iPadOS/Android Keyboard Trigger */}
          <button
            type="button"
            className={`dock-btn ${nativeKeyboardActive ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={onToggleNativeKeyboard}
            title={
              nativeKeyboardActive
                ? MESSAGES.dock.closeNativeKeyboard
                : MESSAGES.dock.openNativeKeyboard
            }
            aria-label={
              nativeKeyboardActive
                ? MESSAGES.dock.closeNativeKeyboard
                : MESSAGES.dock.openNativeKeyboard
            }
          >
            <Keyboard size={16} />
          </button>

          {/* Built-in Shortcut & Full Windows Keyboard Overlay */}
          <button
            type="button"
            className={`dock-btn ${virtualKeyboardOpen ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={onToggleVirtualKeyboard}
            title={
              virtualKeyboardOpen
                ? MESSAGES.dock.closeVirtualKeyboard
                : MESSAGES.dock.openVirtualKeyboard
            }
            aria-label={
              virtualKeyboardOpen
                ? MESSAGES.dock.closeVirtualKeyboard
                : MESSAGES.dock.openVirtualKeyboard
            }
          >
            <Command size={15} />
          </button>

          <div className="dock-divider" />

          {/* Multi-Monitor Switcher (shown only when host has > 1 display) */}
          {displayCount > 1 && onSwitchDisplay && (
            <button
              type="button"
              className="dock-btn"
              onMouseDown={keepFocus}
              onClick={onSwitchDisplay}
              title={MESSAGES.dock.switchDisplay}
              aria-label={MESSAGES.dock.switchDisplay}
            >
              <MonitorSmartphone size={14} />
              <span>{`${MESSAGES.dock.displayShort(displayIndex)}/${displayCount}`}</span>
            </button>
          )}

          {/* Live Resolution Switcher (Auto / 1080p / 720p / 540p) */}
          <button
            type="button"
            className="dock-btn"
            onMouseDown={keepFocus}
            onClick={onCycleResolution}
            title={MESSAGES.dock.adjustResolution}
            aria-label={MESSAGES.dock.adjustResolution}
          >
            <Monitor size={14} />
            <span>{resLabel}</span>
          </button>

          {/* Fit Screen Mode */}
          <button
            type="button"
            className="dock-btn"
            onMouseDown={keepFocus}
            onClick={onCycleFitMode}
            title={MESSAGES.dock.cycleFitMode}
            aria-label={MESSAGES.dock.cycleFitMode}
          >
            <Maximize2 size={14} />
            <span>{fitLabel}</span>
          </button>

          {/* System Audio Toggle */}
          <button
            type="button"
            className={`dock-btn ${audioEnabled ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={onToggleAudio}
            title={audioEnabled ? MESSAGES.dock.disableAudio : MESSAGES.dock.enableAudio}
            aria-label={
              audioEnabled ? MESSAGES.dock.disableAudio : MESSAGES.dock.enableAudio
            }
          >
            {audioEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
            <span>{MESSAGES.dock.audioShort}</span>
          </button>

          {/* File Transfer Manager */}
          <button
            type="button"
            className={`dock-btn ${fileManagerOpen ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={onToggleFileManager}
            title={MESSAGES.dock.openFileManager}
            aria-label={MESSAGES.dock.openFileManager}
          >
            <FolderOpen size={15} />
            <span>{MESSAGES.dock.filesShort}</span>
          </button>

          {/* Security & System Controls Popover */}
          <button
            type="button"
            className={`dock-btn ${securityControlsOpen ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={onToggleSecurityControls}
            title={MESSAGES.dock.openSecurityControls}
            aria-label={MESSAGES.dock.openSecurityControls}
          >
            <Shield size={15} />
            <span>{MESSAGES.dock.controlsShort}</span>
          </button>

          {/* Clipboard Sync Popover Trigger */}
          <button
            type="button"
            className={`dock-btn ${showClipboard ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={() => {
              setShowGuide(false);
              setShowClipboard((v) => !v);
            }}
            title={MESSAGES.dock.syncClipboard}
            aria-label={MESSAGES.dock.syncClipboard}
          >
            <Clipboard size={15} />
          </button>

          {/* Real-Time Telemetry HUD Toggle */}
          <button
            type="button"
            className={`dock-btn ${telemetryOpen ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={onToggleTelemetry}
            title={
              telemetryOpen ? MESSAGES.dock.hideTelemetry : MESSAGES.dock.showTelemetry
            }
            aria-label={
              telemetryOpen ? MESSAGES.dock.hideTelemetry : MESSAGES.dock.showTelemetry
            }
          >
            <Activity size={15} />
          </button>

          {/* Gesture Help Popover */}
          <button
            type="button"
            className={`dock-btn ${showGuide ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={() => {
              setShowClipboard(false);
              setShowGuide((v) => !v);
            }}
            title={
              showGuide ? MESSAGES.dock.hideGestureGuide : MESSAGES.dock.showGestureGuide
            }
            aria-label={
              showGuide ? MESSAGES.dock.hideGestureGuide : MESSAGES.dock.showGestureGuide
            }
          >
            <HelpCircle size={15} />
          </button>

          <div className="dock-divider" />

          {/* Collapse Toolbar */}
          <button
            type="button"
            className="dock-btn"
            onMouseDown={keepFocus}
            onPointerDown={keepFocus}
            onClick={() => {
              const kbWasOpen = nativeKeyboardActive;
              setShowGuide(false);
              setShowClipboard(false);
              setCollapsed(true);
              if (kbWasOpen) {
                window.setTimeout(() => onPreserveKeyboard?.(), 20);
              }
            }}
            title={MESSAGES.dock.collapseDock}
            aria-label={MESSAGES.dock.collapseDock}
          >
            <ChevronRight size={16} />
          </button>

          {/* Disconnect */}
          <button
            type="button"
            className="dock-btn danger"
            onMouseDown={keepFocus}
            onClick={onDisconnect}
            title={MESSAGES.dock.disconnect}
            aria-label={MESSAGES.dock.disconnect}
          >
            <Power size={15} />
          </button>
        </div>
      )}

      {/* Clipboard Sync Popover (Text + PNG Image) */}
      {showClipboard && !collapsed && (
        <div
          className="clipboard-popover"
          onTouchStart={(e) => e.stopPropagation()}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
        >
          <div className="gesture-popover-head">
            <span>{MESSAGES.clipboard.menuTitle}</span>
            <button
              type="button"
              className="vkb-tab"
              onMouseDown={keepFocus}
              onClick={() => setShowClipboard(false)}
              aria-label={MESSAGES.dock.syncClipboard}
            >
              <X size={13} />
            </button>
          </div>
          <div className="clipboard-actions">
            <button
              type="button"
              className="clipboard-action-btn"
              onMouseDown={keepFocus}
              onClick={() => {
                setShowClipboard(false);
                onSendClipboard();
              }}
            >
              <Upload size={14} />
              <span>{MESSAGES.clipboard.sendButton}</span>
            </button>
            <button
              type="button"
              className="clipboard-action-btn"
              onMouseDown={keepFocus}
              onClick={() => {
                setShowClipboard(false);
                onSendClipboardImage();
              }}
            >
              <ImageIcon size={14} />
              <span>{MESSAGES.clipboard.sendImageButton}</span>
            </button>
            <button
              type="button"
              className="clipboard-action-btn"
              onMouseDown={keepFocus}
              onClick={() => {
                setShowClipboard(false);
                onReceiveClipboard();
              }}
            >
              <Download size={14} />
              <span>{MESSAGES.clipboard.pullButton}</span>
            </button>
          </div>
        </div>
      )}

      {/* Gesture Cheat-Sheet Popover */}
      {showGuide && !collapsed && (
        <div
          className="gesture-popover"
          onTouchStart={(e) => e.stopPropagation()}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
        >
          <div className="gesture-popover-head">
            <span>{MESSAGES.gestures.guideTitle}</span>
            <button
              type="button"
              className="vkb-tab"
              onMouseDown={keepFocus}
              onClick={() => setShowGuide(false)}
              aria-label={MESSAGES.gestures.closeGuide}
            >
              <X size={13} />
            </button>
          </div>
          <div className="gesture-list">
            <div>
              <strong>{MESSAGES.gestures.items.oneFingerMove.gesture}</strong>
              {MESSAGES.gestures.items.oneFingerMove.action}
            </div>
            <div>
              <strong>{MESSAGES.gestures.items.oneFingerTap.gesture}</strong>
              {MESSAGES.gestures.items.oneFingerTap.action}
            </div>
            <div>
              <strong>{MESSAGES.gestures.items.twoFingerTap.gesture}</strong>
              {MESSAGES.gestures.items.twoFingerTap.action}
            </div>
            <div>
              <strong>{MESSAGES.gestures.items.twoFingerScroll.gesture}</strong>
              {MESSAGES.gestures.items.twoFingerScroll.action}
            </div>
            <div style={{ gridColumn: '1 / -1' }}>
              <strong>{MESSAGES.gestures.items.doubleTapDrag.gesture}</strong>
              {MESSAGES.gestures.items.doubleTapDrag.action}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
