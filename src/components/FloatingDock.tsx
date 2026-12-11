import React, { useEffect, useRef, useState } from 'react';
import {
  GripVertical,
  MousePointer2,
  Hand,
  Keyboard,
  Command,
  Maximize2,
  HelpCircle,
  Power,
  X,
} from 'lucide-react';
import type { FitMode, MouseMode } from '../types/rustdesk';

interface FloatingDockProps {
  mouseMode: MouseMode;
  fitMode: FitMode;
  nativeKeyboardActive: boolean;
  virtualKeyboardOpen: boolean;
  onToggleMouseMode: () => void;
  onLeftClick: () => void;
  onRightClick: () => void;
  onToggleNativeKeyboard: () => void;
  onToggleVirtualKeyboard: () => void;
  onCycleFitMode: () => void;
  onDisconnect: () => void;
}

export const FloatingDock: React.FC<FloatingDockProps> = ({
  mouseMode,
  fitMode,
  nativeKeyboardActive,
  virtualKeyboardOpen,
  onToggleMouseMode,
  onLeftClick,
  onRightClick,
  onToggleNativeKeyboard,
  onToggleVirtualKeyboard,
  onCycleFitMode,
  onDisconnect,
}) => {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: 16, y: 72 });
  const [showGuide, setShowGuide] = useState(false);
  const dragState = useRef<{
    dragging: boolean;
    offsetX: number;
    offsetY: number;
  }>({ dragging: false, offsetX: 0, offsetY: 0 });

  // Place dock near bottom-right on initial mount
  useEffect(() => {
    const dockW = dockRef.current?.offsetWidth ?? 390;
    const x = Math.max(12, Math.round((window.innerWidth - dockW) / 2));
    const y = Math.max(64, window.innerHeight - 86);
    setPos({ x, y });
  }, []);

  const clampPosition = (x: number, y: number) => {
    const dockW = dockRef.current?.offsetWidth ?? 360;
    const dockH = dockRef.current?.offsetHeight ?? 52;
    return {
      x: Math.max(8, Math.min(window.innerWidth - dockW - 8, x)),
      y: Math.max(8, Math.min(window.innerHeight - dockH - 8, y)),
    };
  };

  const handleDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragState.current = {
      dragging: true,
      offsetX: e.clientX - pos.x,
      offsetY: e.clientY - pos.y,
    };
  };

  const handleDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragState.current.dragging) return;
    e.stopPropagation();
    const next = clampPosition(
      e.clientX - dragState.current.offsetX,
      e.clientY - dragState.current.offsetY
    );
    setPos(next);
  };

  const handleDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragState.current.dragging) return;
    e.stopPropagation();
    dragState.current.dragging = false;
  };

  const fitLabel = fitMode === 'contain' ? 'Fit' : fitMode === 'cover' ? 'Fill' : '1:1';

  return (
    <>
    <div
      ref={dockRef}
      className="floating-dock"
      style={{
        left: pos.x,
        top: pos.y,
      }}
      onTouchStart={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* Drag Handle */}
      <div
        className="dock-drag-handle"
        title="Drag dock to any corner"
        onPointerDown={handleDragStart}
        onPointerMove={handleDragMove}
        onPointerUp={handleDragEnd}
        onPointerCancel={handleDragEnd}
      >
        <GripVertical size={16} />
      </div>

      {/* Dual Mouse Mode Toggle */}
      <button
        type="button"
        className={`dock-btn ${mouseMode === 'trackpad' ? 'active' : ''}`}
        onClick={onToggleMouseMode}
        title={
          mouseMode === 'trackpad'
            ? 'Virtual Trackpad Mode (Tap to switch to Direct Touch)'
            : 'Direct Touch Mode (Tap to switch to Virtual Trackpad)'
        }
      >
        {mouseMode === 'trackpad' ? <MousePointer2 size={15} /> : <Hand size={15} />}
        <span>{mouseMode === 'trackpad' ? 'Trackpad' : 'Touch'}</span>
      </button>

      <div className="dock-divider" />

      {/* Dedicated Left / Right Click Buttons */}
      <button
        type="button"
        className="dock-btn"
        onClick={onLeftClick}
        title="Left Click at cursor"
      >
        L
      </button>
      <button
        type="button"
        className="dock-btn"
        onClick={onRightClick}
        title="Right Click at cursor"
      >
        R
      </button>

      <div className="dock-divider" />

      {/* Native iPadOS/Android Keyboard Trigger */}
      <button
        type="button"
        className={`dock-btn ${nativeKeyboardActive ? 'active' : ''}`}
        onClick={onToggleNativeKeyboard}
        title="Open Native iPadOS / Mobile Keyboard (Thai / English)"
      >
        <Keyboard size={16} />
      </button>

      {/* Built-in Shortcut & Full Windows Keyboard Overlay */}
      <button
        type="button"
        className={`dock-btn ${virtualKeyboardOpen ? 'active' : ''}`}
        onClick={onToggleVirtualKeyboard}
        title="Open Shortcut / Fn / Full Windows Keyboard"
      >
        <Command size={15} />
      </button>

      {/* Fit Screen / Resolution Mode */}
      <button
        type="button"
        className="dock-btn"
        onClick={onCycleFitMode}
        title="สลับขนาดหน้าจอ (Fit / Fill / 1:1)"
      >
        <Maximize2 size={15} />
        <span>{fitLabel}</span>
      </button>

      {/* Gesture Help Popover */}
      <button
        type="button"
        className={`dock-btn ${showGuide ? 'active' : ''}`}
        onClick={() => setShowGuide((v) => !v)}
        title="วิธีใช้คำสั่งนิ้ว"
      >
        <HelpCircle size={15} />
      </button>

      <div className="dock-divider" />

      {/* Disconnect */}
      <button
        type="button"
        className="dock-btn danger"
        onClick={onDisconnect}
        title="ตัดการเชื่อมต่อ"
      >
        <Power size={15} />
      </button>
    </div>
    {showGuide && (
      <div
        className="gesture-popover"
        onTouchStart={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="gesture-popover-head">
          <span>วิธีควบคุมด้วยนิ้ว (Trackpad)</span>
          <button
            type="button"
            className="vkb-tab"
            onClick={() => setShowGuide(false)}
            aria-label="ปิดคำแนะนำ"
          >
            <X size={13} />
          </button>
        </div>
        <div className="gesture-list">
          <div>
            <strong>ลาก 1 นิ้ว</strong>
            เลื่อนลูกศรเมาส์
          </div>
          <div>
            <strong>แตะ 1 นิ้ว</strong>
            คลิกซ้าย
          </div>
          <div>
            <strong>แตะ 2 นิ้ว</strong>
            คลิกขวา
          </div>
          <div>
            <strong>ลาก 2 นิ้วขึ้น-ลง</strong>
            Scroll หน้าจอ
          </div>
          <div style={{ gridColumn: '1 / -1' }}>
            <strong>แตะ 2 ครั้งแล้วลาก</strong>
            คลิกค้างลากคลุมดำ / ลากหน้าต่าง
          </div>
        </div>
      </div>
    )}
    </>
  );
};
