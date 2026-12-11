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
} from 'lucide-react';
import type { FitMode, MouseMode, ResolutionMode } from '../types/rustdesk';

interface FloatingDockProps {
  mouseMode: MouseMode;
  fitMode: FitMode;
  resolutionMode: ResolutionMode;
  nativeKeyboardActive: boolean;
  virtualKeyboardOpen: boolean;
  onToggleMouseMode: () => void;
  onLeftClick: () => void;
  onRightClick: () => void;
  onToggleNativeKeyboard: () => void;
  onToggleVirtualKeyboard: () => void;
  onCycleFitMode: () => void;
  onCycleResolution: () => void;
  onPreserveKeyboard?: () => void;
  onDisconnect: () => void;
}

export const FloatingDock: React.FC<FloatingDockProps> = ({
  mouseMode,
  fitMode,
  resolutionMode,
  nativeKeyboardActive,
  virtualKeyboardOpen,
  onToggleMouseMode,
  onLeftClick,
  onRightClick,
  onToggleNativeKeyboard,
  onToggleVirtualKeyboard,
  onCycleFitMode,
  onCycleResolution,
  onPreserveKeyboard,
  onDisconnect,
}) => {
  const dockRef = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: 16, y: 72 });
  const [collapsed, setCollapsed] = useState(false);
  const [showGuide, setShowGuide] = useState(false);

  const dragState = useRef<{
    dragging: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
  }>({ dragging: false, moved: false, startX: 0, startY: 0, offsetX: 0, offsetY: 0 });

  // Place dock centered near bottom on initial mount
  useEffect(() => {
    const dockW = dockRef.current?.offsetWidth ?? 460;
    const x = Math.max(12, Math.round((window.innerWidth - dockW) / 2));
    const y = Math.max(64, window.innerHeight - 86);
    setPos({ x, y });
  }, []);

  // Re-clamp position whenever dock expands/collapses so it never clips off-screen
  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      const dockW = dockRef.current?.offsetWidth ?? 52;
      const dockH = dockRef.current?.offsetHeight ?? 52;
      setPos((prev) => ({
        x: Math.max(8, Math.min(window.innerWidth - dockW - 8, prev.x)),
        y: Math.max(8, Math.min(window.innerHeight - dockH - 8, prev.y)),
      }));
    });
    return () => window.cancelAnimationFrame(raf);
  }, [collapsed]);

  const clampPosition = (x: number, y: number) => {
    const dockW = dockRef.current?.offsetWidth ?? 52;
    const dockH = dockRef.current?.offsetHeight ?? 52;
    return {
      x: Math.max(8, Math.min(window.innerWidth - dockW - 8, x)),
      y: Math.max(8, Math.min(window.innerHeight - dockH - 8, y)),
    };
  };

  const handleDragStart = (e: React.PointerEvent<HTMLElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragState.current = {
      dragging: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      offsetX: e.clientX - pos.x,
      offsetY: e.clientY - pos.y,
    };
  };

  const handleDragMove = (e: React.PointerEvent<HTMLElement>) => {
    if (!dragState.current.dragging) return;
    e.stopPropagation();
    if (
      Math.hypot(e.clientX - dragState.current.startX, e.clientY - dragState.current.startY) > 6
    ) {
      dragState.current.moved = true;
    }
    const next = clampPosition(
      e.clientX - dragState.current.offsetX,
      e.clientY - dragState.current.offsetY
    );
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

  const fitLabel = fitMode === 'contain' ? 'Fit' : fitMode === 'cover' ? 'Fill' : '1:1';
  const resLabel = resolutionMode === 'auto' ? 'Auto' : resolutionMode;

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
          title="ขยายแถบเครื่องมือ (ลากย้ายมุมจอได้)"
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
            title="ลากย้ายแถบเครื่องมือ"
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
            onClick={onToggleMouseMode}
            title={
              mouseMode === 'trackpad'
                ? 'โหมด Trackpad (แตะเพื่อสลับเป็น Direct Touch)'
                : 'โหมด Direct Touch (แตะเพื่อสลับเป็น Trackpad)'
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
            title="คลิกซ้าย"
          >
            L
          </button>
          <button
            type="button"
            className="dock-btn"
            onClick={onRightClick}
            title="คลิกขวา"
          >
            R
          </button>

          <div className="dock-divider" />

          {/* Native iPadOS/Android Keyboard Trigger */}
          <button
            type="button"
            className={`dock-btn ${nativeKeyboardActive ? 'active' : ''}`}
            onClick={onToggleNativeKeyboard}
            title="เปิดคีย์บอร์ดระบบ iPadOS / มือถือ (ไทย/อังกฤษ)"
          >
            <Keyboard size={16} />
          </button>

          {/* Built-in Shortcut & Full Windows Keyboard Overlay */}
          <button
            type="button"
            className={`dock-btn ${virtualKeyboardOpen ? 'active' : ''}`}
            onClick={onToggleVirtualKeyboard}
            title="เปิดแผงคีย์ลัด / F1–F12 / คีย์บอร์ด Windows"
          >
            <Command size={15} />
          </button>

          <div className="dock-divider" />

          {/* Live Resolution Switcher (Auto / 1080p / 720p / 540p) */}
          <button
            type="button"
            className="dock-btn"
            onClick={onCycleResolution}
            title="สลับความละเอียดภาพทันที (Auto / 1080p / 720p / 540p)"
          >
            <Monitor size={14} />
            <span>{resLabel}</span>
          </button>

          {/* Fit Screen Mode */}
          <button
            type="button"
            className="dock-btn"
            onClick={onCycleFitMode}
            title="สลับขนาดหน้าจอ (Fit / Fill / 1:1)"
          >
            <Maximize2 size={14} />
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

          {/* Collapse Toolbar */}
          <button
            type="button"
            className="dock-btn"
            onMouseDown={keepFocus}
            onPointerDown={keepFocus}
            onClick={() => {
              const kbWasOpen = nativeKeyboardActive;
              setShowGuide(false);
              setCollapsed(true);
              if (kbWasOpen) {
                window.setTimeout(() => onPreserveKeyboard?.(), 20);
              }
            }}
            title="พับเก็บแถบเครื่องมือ"
          >
            <ChevronRight size={16} />
          </button>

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
      )}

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
