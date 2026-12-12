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

const SENTINEL = ' ';

/**
 * Hidden <input> bridge for iPadOS Safari / Android Chrome native keyboards.
 * - Uses 16px font-size to prevent iOS Safari auto-zoom on focus.
 * - Maintains a single-space sentinel so iOS/Android soft Backspace is reliably detected.
 * - Captures `compositionend` for Thai / CJK / predictive IME input with 120ms WebKit dedup.
 * - Captures `beforeinput` / `input` for direct keystrokes and `keydown` for Backspace / Enter / Arrows.
 */
export const NativeKeyboardBridge = forwardRef<
  NativeKeyboardHandle,
  NativeKeyboardBridgeProps
>(({ onKeyPacket, onFocusChange }, ref) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const lastComposedTextRef = useRef('');
  const lastComposedAtRef = useRef(0);
  const lastBackspaceAtRef = useRef(0);

  const resetSentinel = (el: HTMLInputElement) => {
    el.value = SENTINEL;
    try {
      el.setSelectionRange(SENTINEL.length, SENTINEL.length);
    } catch {
      // Ignore selection errors on unfocused/unsupported inputs
    }
  };

  const emitBackspace = () => {
    const now = performance.now();
    if (now - lastBackspaceAtRef.current < 35) return;
    lastBackspaceAtRef.current = now;
    onKeyPacket({ type: 'key', key: 'Backspace', code: 'Backspace', down: true });
    onKeyPacket({ type: 'key', key: 'Backspace', code: 'Backspace', down: false });
  };

  useImperativeHandle(ref, () => ({
    focus: () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      resetSentinel(el);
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
    const rawTarget = e.currentTarget.value.startsWith(SENTINEL)
      ? e.currentTarget.value.slice(SENTINEL.length)
      : e.currentTarget.value;
    const text = e.data || rawTarget;
    if (text) {
      lastComposedTextRef.current = text;
      lastComposedAtRef.current = performance.now();
      onKeyPacket({ type: 'unicode', text });
    }
    resetSentinel(e.currentTarget);
  };

  const handleBeforeInput = (e: React.FormEvent<HTMLInputElement>) => {
    if (composingRef.current) return;
    const nativeEv = e.nativeEvent as InputEvent;
    if (nativeEv?.inputType === 'deleteContentBackward') {
      e.preventDefault();
      emitBackspace();
      resetSentinel(e.currentTarget);
    }
  };

  const handleInput = (e: React.FormEvent<HTMLInputElement>) => {
    if (composingRef.current) return;
    const el = e.currentTarget;
    const value = el.value;

    if (value.length === 0) {
      emitBackspace();
      resetSentinel(el);
      return;
    }

    if (value === SENTINEL) return;

    const typed = value.startsWith(SENTINEL) ? value.slice(SENTINEL.length) : value;
    if (
      typed &&
      typed === lastComposedTextRef.current &&
      performance.now() - lastComposedAtRef.current < 120
    ) {
      lastComposedTextRef.current = '';
      resetSentinel(el);
      return;
    }

    if (typed) {
      onKeyPacket({ type: 'unicode', text: typed });
    }
    resetSentinel(el);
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
      if (mapped === 'Backspace') {
        emitBackspace();
      } else {
        onKeyPacket({ type: 'key', key: mapped, code: e.code, down: true });
        onKeyPacket({ type: 'key', key: mapped, code: e.code, down: false });
      }
      resetSentinel(e.currentTarget);
    }
  };

  return (
    <input
      ref={inputRef}
      type="text"
      defaultValue={SENTINEL}
      className="native-kb-input"
      autoCapitalize="none"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      enterKeyHint="send"
      aria-label={MESSAGES.keyboard.nativeBridgeAriaLabel}
      onFocus={(e) => {
        resetSentinel(e.currentTarget);
        onFocusChange(true);
      }}
      onBlur={() => onFocusChange(false)}
      onCompositionStart={handleCompositionStart}
      onCompositionEnd={handleCompositionEnd}
      onBeforeInput={handleBeforeInput}
      onInput={handleInput}
      onKeyDown={handleKeyDown}
    />
  );
});

NativeKeyboardBridge.displayName = 'NativeKeyboardBridge';
