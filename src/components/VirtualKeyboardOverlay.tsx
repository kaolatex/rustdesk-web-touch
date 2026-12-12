import React, { useState } from 'react';
import { ChevronDown, ChevronUp, X } from 'lucide-react';
import type { KeyDefinition, KeyInputPacket, ModifierKey } from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';
import {
  COMPACT_MODIFIERS,
  FULL_KEYBOARD_ROWS,
  FUNCTION_ROW,
  SHORTCUT_PRESETS,
} from '../utils/keymap';

interface VirtualKeyboardOverlayProps {
  visible: boolean;
  onClose: () => void;
  onKeyPacket: (packet: KeyInputPacket) => void;
  onGestureToast?: (label: string) => void;
}

export const VirtualKeyboardOverlay: React.FC<VirtualKeyboardOverlayProps> = ({
  visible,
  onClose,
  onKeyPacket,
  onGestureToast,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [showFnRow, setShowFnRow] = useState(true);
  const [activeModifiers, setActiveModifiers] = useState<ModifierKey[]>([]);

  if (!visible) return null;

  const toggleModifier = (mod: ModifierKey) => {
    setActiveModifiers((prev) => {
      const exists = prev.includes(mod);
      onKeyPacket({ type: 'key', key: mod, down: !exists });
      return exists ? prev.filter((m) => m !== mod) : [...prev, mod];
    });
  };

  const releaseAllModifiers = () => {
    activeModifiers.forEach((mod) => {
      onKeyPacket({ type: 'key', key: mod, down: false });
    });
    setActiveModifiers([]);
  };

  const handleKeyPress = (keyDef: KeyDefinition) => {
    if (keyDef.isModifier) {
      toggleModifier(keyDef.isModifier);
      return;
    }

    onKeyPacket({
      type: 'key',
      key: keyDef.rustdeskKey,
      code: keyDef.code,
      down: true,
      modifiers: activeModifiers,
    });
    onKeyPacket({
      type: 'key',
      key: keyDef.rustdeskKey,
      code: keyDef.code,
      down: false,
      modifiers: activeModifiers,
    });

    if (activeModifiers.length > 0) {
      releaseAllModifiers();
    }
  };

  const handleShortcut = (label: string, keys: string[]) => {
    onKeyPacket({ type: 'combo', comboKeys: keys });
    onGestureToast?.(MESSAGES.gestures.toasts.shortcutSent(label));
  };

  return (
    <div
      className="vkb-container"
      onTouchStart={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
    >
      {/* Top Bar: Mode Switch & Collapse */}
      <div className="vkb-header">
        <div className="vkb-tabs">
          <button
            type="button"
            className={`vkb-tab ${!expanded ? 'active' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setExpanded(false)}
          >
            {MESSAGES.keyboard.tabShortcutsFn}
          </button>
          <button
            type="button"
            className={`vkb-tab ${expanded ? 'active' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setExpanded(true)}
          >
            {MESSAGES.keyboard.tabFullWindows}
          </button>
          <button
            type="button"
            className={`vkb-tab ${showFnRow ? 'active' : ''}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShowFnRow((v) => !v)}
          >
            {MESSAGES.keyboard.toggleFnRow}
          </button>
        </div>

        <div className="vkb-controls">
          <button
            type="button"
            className="vkb-tab"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setExpanded((v) => !v)}
            title={
              expanded ? MESSAGES.keyboard.compactView : MESSAGES.keyboard.expandView
            }
          >
            {expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          </button>
          <button
            type="button"
            className="vkb-tab"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClose}
            aria-label={MESSAGES.keyboard.closeVirtualKeyboard}
            title={MESSAGES.keyboard.closeVirtualKeyboard}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Preset Windows Shortcuts Row */}
      <div className="vkb-scroll-row" style={{ marginBottom: 6 }}>
        {SHORTCUT_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className="vkb-key shortcut"
            onMouseDown={(e) => e.preventDefault()}
            title={MESSAGES.keyboard.sendShortcutTooltip(
              preset.label,
              preset.description
            )}
            onClick={() => handleShortcut(preset.label, preset.keys)}
          >
            {preset.label}
          </button>
        ))}
      </div>

      {/* Function Keys Row (Esc, F1-F12, Del) */}
      {showFnRow && (
        <div className="vkb-scroll-row" style={{ marginBottom: 6 }}>
          {FUNCTION_ROW.map((k) => (
            <button
              key={k.code}
              type="button"
              className="vkb-key"
              onClick={() => handleKeyPress(k)}
            >
              {k.label}
            </button>
          ))}
        </div>
      )}

      {/* Compact Modifiers + Arrow Cluster (when not expanded) */}
      {!expanded && (
        <div className="vkb-scroll-row">
          {COMPACT_MODIFIERS.map((k) => {
            const isActive = k.isModifier ? activeModifiers.includes(k.isModifier) : false;
            return (
              <button
                key={k.code}
                type="button"
                className={`vkb-key ${isActive ? 'active' : ''}`}
                onClick={() => handleKeyPress(k)}
              >
                {k.label}
              </button>
            );
          })}
          <button
            type="button"
            className="vkb-key"
            onClick={() =>
              handleKeyPress({ label: '←', code: 'ArrowLeft', rustdeskKey: 'LeftArrow' })
            }
          >
            ←
          </button>
          <button
            type="button"
            className="vkb-key"
            onClick={() =>
              handleKeyPress({ label: '↑', code: 'ArrowUp', rustdeskKey: 'UpArrow' })
            }
          >
            ↑
          </button>
          <button
            type="button"
            className="vkb-key"
            onClick={() =>
              handleKeyPress({ label: '↓', code: 'ArrowDown', rustdeskKey: 'DownArrow' })
            }
          >
            ↓
          </button>
          <button
            type="button"
            className="vkb-key"
            onClick={() =>
              handleKeyPress({ label: '→', code: 'ArrowRight', rustdeskKey: 'RightArrow' })
            }
          >
            →
          </button>
        </div>
      )}

      {/* Expanded Full Windows Keyboard */}
      {expanded && (
        <div className="vkb-full-grid">
          {FULL_KEYBOARD_ROWS.map((row, rIdx) => (
            <div key={rIdx} className="vkb-row">
              {row.map((k) => {
                const isActive = k.isModifier ? activeModifiers.includes(k.isModifier) : false;
                return (
                  <button
                    key={k.code}
                    type="button"
                    className={`vkb-key ${isActive ? 'active' : ''}`}
                    style={{ flex: k.width ?? 1 }}
                    onClick={() => handleKeyPress(k)}
                  >
                    {k.label}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
