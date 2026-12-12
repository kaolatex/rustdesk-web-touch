import React from 'react';
import {
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Moon,
  RotateCw,
  Unlock,
  X,
} from 'lucide-react';
import type { QualityPreset, RemoteSystemAction } from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';

interface SecurityControlPopoverProps {
  visible: boolean;
  qualityPreset: QualityPreset;
  privacyCurtain: boolean;
  hostInputLocked: boolean;
  onClose: () => void;
  onSelectQuality: (preset: QualityPreset) => void;
  onTogglePrivacyCurtain: () => void;
  onToggleHostInputLock: () => void;
  onRemoteAction: (action: RemoteSystemAction) => void;
}

export const SecurityControlPopover: React.FC<SecurityControlPopoverProps> = ({
  visible,
  qualityPreset,
  privacyCurtain,
  hostInputLocked,
  onClose,
  onSelectQuality,
  onTogglePrivacyCurtain,
  onToggleHostInputLock,
  onRemoteAction,
}) => {
  if (!visible) return null;

  const keepFocus = (e: React.MouseEvent | React.PointerEvent) => {
    e.preventDefault();
  };

  const activeQuality: QualityPreset =
    qualityPreset === 'high' || qualityPreset === 'low' ? qualityPreset : 'balanced';

  const handleConfirmAction = (action: RemoteSystemAction) => {
    if (action === 'sleep') {
      if (!window.confirm(MESSAGES.controls.confirmSleep)) return;
    } else if (action === 'restart') {
      if (!window.confirm(MESSAGES.controls.confirmRestart)) return;
    }
    onRemoteAction(action);
  };

  return (
    <div
      className="security-popover"
      role="dialog"
      aria-label={MESSAGES.controls.title}
      onTouchStart={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="gesture-popover-head">
        <span>{MESSAGES.controls.title}</span>
        <button
          type="button"
          className="vkb-tab"
          onMouseDown={keepFocus}
          onClick={onClose}
          title={MESSAGES.controls.closeButton}
          aria-label={MESSAGES.controls.closeButton}
        >
          <X size={13} />
        </button>
      </div>

      {/* Quality Profile Segmented Selector */}
      <div className="security-section">
        <div className="security-section-title">{MESSAGES.controls.qualityHeading}</div>
        <div className="security-quality-grid">
          <button
            type="button"
            className={`security-seg-btn ${activeQuality === 'high' ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={() => onSelectQuality('high')}
          >
            {MESSAGES.controls.qualityHigh}
          </button>
          <button
            type="button"
            className={`security-seg-btn ${activeQuality === 'balanced' ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={() => onSelectQuality('balanced')}
          >
            {MESSAGES.controls.qualityBalanced}
          </button>
          <button
            type="button"
            className={`security-seg-btn ${activeQuality === 'low' ? 'active' : ''}`}
            onMouseDown={keepFocus}
            onClick={() => onSelectQuality('low')}
          >
            {MESSAGES.controls.qualityLow}
          </button>
        </div>
      </div>

      {/* Privacy Curtain & Host Input Lock Toggles */}
      <div className="security-section">
        <button
          type="button"
          className={`security-action-btn ${privacyCurtain ? 'active' : ''}`}
          onMouseDown={keepFocus}
          onClick={onTogglePrivacyCurtain}
        >
          {privacyCurtain ? <Eye size={14} /> : <EyeOff size={14} />}
          <span>
            {privacyCurtain
              ? MESSAGES.controls.privacyCurtainDisable
              : MESSAGES.controls.privacyCurtainEnable}
          </span>
        </button>

        <button
          type="button"
          className={`security-action-btn ${hostInputLocked ? 'active' : ''}`}
          onMouseDown={keepFocus}
          onClick={onToggleHostInputLock}
        >
          {hostInputLocked ? <Unlock size={14} /> : <Lock size={14} />}
          <span>
            {hostInputLocked
              ? MESSAGES.controls.hostInputLockDisable
              : MESSAGES.controls.hostInputLockEnable}
          </span>
        </button>
      </div>

      {/* Remote Power / Security Actions */}
      <div className="security-section">
        <div className="security-section-title">{MESSAGES.controls.powerHeading}</div>
        <div className="security-power-grid">
          <button
            type="button"
            className="security-action-btn"
            onMouseDown={keepFocus}
            onClick={() => handleConfirmAction('cad')}
          >
            <KeyRound size={14} />
            <span>{MESSAGES.controls.sendCad}</span>
          </button>
          <button
            type="button"
            className="security-action-btn"
            onMouseDown={keepFocus}
            onClick={() => handleConfirmAction('lock')}
          >
            <Lock size={14} />
            <span>{MESSAGES.controls.lockScreen}</span>
          </button>
          <button
            type="button"
            className="security-action-btn"
            onMouseDown={keepFocus}
            onClick={() => handleConfirmAction('sleep')}
          >
            <Moon size={14} />
            <span>{MESSAGES.controls.sleepHost}</span>
          </button>
          <button
            type="button"
            className="security-action-btn danger"
            onMouseDown={keepFocus}
            onClick={() => handleConfirmAction('restart')}
          >
            <RotateCw size={14} />
            <span>{MESSAGES.controls.restartHost}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
