import React, { forwardRef, useImperativeHandle, useRef } from 'react';
import type { KeyInputPacket } from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';

export interface NativeKeyboardHandle {
  focus: () => void;
  blur: () => void;
  isFocused: () => boolean;
}

interface NativeKeyboardBridgeProps {
  onKeyPacket: (packet: KeyInputPacket) => void;
  onFocusChange: (focused: boolean) => void;
}

/**
 * Hidden <input> bridge for iPadOS Safari / Android Chrome native keyboards.
 * - Uses 16px font-size to prevent iOS Safari auto-zoom on focus.
 * - Captures `compositionend` for Thai / CJK / predictive IME input.
 * - Captures `input` for direct keystrokes and `keydown` for Backspace / Enter / Arrows.
 */
export const NativeKeyboardBridge = forwardRef<
  NativeKeyboardHandle,
  NativeKeyboardBridgeProps
>(({ onKeyPacket, onFocusChange }, ref) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);

  useImperativeHandle(ref, () => ({
    focus: () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
    },
    blur: () => {
      inputRef.current?.blur();
    },
    isFocused: () => document.activeElement === inputRef.current,
  }));

  const handleCompositionStart = () => {
    composingRef.current = true;
  };

  const handleCompositionEnd = (e: React.CompositionEvent<HTMLInputElement>) => {
    composingRef.current = false;
    const text = e.data || e.currentTarget.value;
    if (text) {
      onKeyPacket({ type: 'unicode', text });
    }
    e.currentTarget.value = '';
  };

  const handleInput = (e: React.FormEvent<HTMLInputElement>) => {
    if (composingRef.current) return;
    const el = e.currentTarget;
    const value = el.value;
    if (value) {
      onKeyPacket({ type: 'unicode', text: value });
      el.value = '';
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (composingRef.current) return;

    const specialMap: Record<string, string> = {
      Backspace: 'Backspace',
      Enter: 'Return',
      Tab: 'Tab',
      Escape: 'Escape',
      Delete: 'Delete',
      ArrowUp: 'UpArrow',
      ArrowDown: 'DownArrow',
      ArrowLeft: 'LeftArrow',
      ArrowRight: 'RightArrow',
    };

    const mapped = specialMap[e.key];
    if (mapped) {
      e.preventDefault();
      onKeyPacket({ type: 'key', key: mapped, code: e.code, down: true });
      onKeyPacket({ type: 'key', key: mapped, code: e.code, down: false });
    }
  };

  return (
    <input
      ref={inputRef}
      type="text"
      className="native-kb-input"
      autoCapitalize="none"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      enterKeyHint="send"
      aria-label={MESSAGES.keyboard.nativeBridgeAriaLabel}
      onFocus={() => onFocusChange(true)}
      onBlur={() => onFocusChange(false)}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onInput={handleInput}
      onKeyDown={handleKeyDown}
    />
  );
});

NativeKeyboardBridge.displayName = 'NativeKeyboardBridge';
