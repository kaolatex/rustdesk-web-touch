import React from 'react';
import { X } from 'lucide-react';
import type { RemoteSessionStats } from '../types/rustdesk';
import { MESSAGES } from '../i18n/messages';

interface TelemetryHudProps {
  visible: boolean;
  stats: RemoteSessionStats;
  onClose: () => void;
}

function formatQualityLabel(preset: RemoteSessionStats['qualityPreset']): string {
  if (preset === 'high') return MESSAGES.controls.qualityHigh;
  if (preset === 'low') return MESSAGES.controls.qualityLow;
  return MESSAGES.controls.qualityBalanced;
}

function formatFingerprintShort(fp: string): string {
  const clean = fp.trim().toUpperCase();
  if (clean.length <= 23) return clean;
  return `${clean.slice(0, 23)}…`;
}

export const TelemetryHud: React.FC<TelemetryHudProps> = ({
  visible,
  stats,
  onClose,
}) => {
  if (!visible) return null;

  const rttQualityClass =
    stats.latencyMs < 30 ? 'good' : stats.latencyMs < 80 ? 'warn' : 'bad';
  const displayCount = stats.displayCount ?? 1;
  const displayIndex = stats.displayIndex ?? 0;

  const audioStatusLabel = stats.audioEnabled
    ? MESSAGES.telemetry.audioOn
    : stats.audioAvailable === false
    ? MESSAGES.telemetry.audioUnavailable
    : MESSAGES.telemetry.audioOff;

  return (
    <aside
      className="telemetry-hud"
      role="status"
      aria-label={MESSAGES.telemetry.title}
      onTouchStart={(e) => e.stopPropagation()}
      onMouseDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
      onPointerDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
    >
      <div className="telemetry-hud-head">
        <span>{MESSAGES.telemetry.title}</span>
        <button
          type="button"
          className="telemetry-hud-close"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClose}
          title={MESSAGES.telemetry.closeButton}
          aria-label={MESSAGES.telemetry.closeButton}
        >
          <X size={13} />
        </button>
      </div>

      <div className="telemetry-grid">
        <div className="telemetry-row">
          <span className="telemetry-label">{MESSAGES.telemetry.rtt}</span>
          <span className="telemetry-value">
            <span className={`telemetry-dot ${rttQualityClass}`} />
            {stats.latencyMs} ms
          </span>
        </div>

        <div className="telemetry-row">
          <span className="telemetry-label">{MESSAGES.telemetry.fps}</span>
          <span className="telemetry-value">{stats.fps} fps</span>
        </div>

        <div className="telemetry-row">
          <span className="telemetry-label">{MESSAGES.telemetry.resolution}</span>
          <span className="telemetry-value">
            {stats.remoteWidth}×{stats.remoteHeight}
          </span>
        </div>

        <div className="telemetry-row">
          <span className="telemetry-label">{MESSAGES.telemetry.route}</span>
          <span className="telemetry-value">{stats.serverLabel}</span>
        </div>

        <div className="telemetry-row">
          <span className="telemetry-label">{MESSAGES.telemetry.decoder}</span>
          <span className="telemetry-value">{stats.decoderMode || stats.codec}</span>
        </div>

        {!stats.isDemo && (
          <>
            <div className="telemetry-row">
              <span className="telemetry-label">{MESSAGES.telemetry.quality}</span>
              <span className="telemetry-value">
                {formatQualityLabel(stats.qualityPreset)}
              </span>
            </div>

            <div className="telemetry-row">
              <span className="telemetry-label">{MESSAGES.telemetry.audio}</span>
              <span className="telemetry-value">{audioStatusLabel}</span>
            </div>
          </>
        )}

        {displayCount > 1 && (
          <div className="telemetry-row">
            <span className="telemetry-label">{MESSAGES.telemetry.display}</span>
            <span className="telemetry-value">
              {MESSAGES.telemetry.displayValue(displayIndex, displayCount)}
            </span>
          </div>
        )}

        {!stats.isDemo && stats.e2eFingerprint && (
          <div className="telemetry-row">
            <span className="telemetry-label">{MESSAGES.telemetry.e2eFingerprint}</span>
            <span className="telemetry-value" title={stats.e2eFingerprint}>
              {formatFingerprintShort(stats.e2eFingerprint)}
            </span>
          </div>
        )}
      </div>
    </aside>
  );
};
