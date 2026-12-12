import React, { useEffect, useState } from 'react';
import {
  Monitor,
  Eye,
  EyeOff,
  ArrowRight,
  Trash2,
  KeyRound,
  Download,
  SlidersHorizontal,
  RotateCcw,
} from 'lucide-react';
import type { ConnectionParams, SavedHost } from '../types/rustdesk';
import {
  DEFAULT_SERVER_CONFIG,
  formatRemoteId,
  normalizeRemoteId,
} from '../utils/storage';
import {
  HOST_DOWNLOAD_URL,
  MESSAGES,
  SANDBOX_PATH,
} from '../i18n/messages';

const CUSTOM_GATEWAY_KEY = 'touchdesk_signal_gateway_v12';

function loadSavedGateway(): string {
  try {
    return localStorage.getItem(CUSTOM_GATEWAY_KEY) ?? '';
  } catch {
    return '';
  }
}

interface ConnectionHubProps {
  savedHosts: SavedHost[];
  onConnect: (params: ConnectionParams) => void;
  onDeleteHost: (remoteId: string) => void;
  onOpenSandbox: () => void;
}

export const ConnectionHub: React.FC<ConnectionHubProps> = ({
  savedHosts,
  onConnect,
  onDeleteHost,
  onOpenSandbox,
}) => {
  const [remoteId, setRemoteId] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberPassword, setRememberPassword] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

  const [showServerPanel, setShowServerPanel] = useState(false);
  const [wsGatewayUrl, setWsGatewayUrl] = useState<string>(() => loadSavedGateway());
  const [serverNotice, setServerNotice] = useState<string | null>(null);

  // Support optional 1-click query prefill (?id=...&pw=...)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const qId = q.get('id');
    const qPw = q.get('pw');
    if (qId) setRemoteId(formatRemoteId(qId));
    if (qPw) setPassword(qPw);
  }, []);

  const handleIdChange = (raw: string) => {
    const digits = raw.replace(/[^\d]/g, '').slice(0, 12);
    setRemoteId(formatRemoteId(digits));
    if (formError) setFormError(null);
  };

  const buildServerConfig = () => ({
    ...DEFAULT_SERVER_CONFIG,
    wsGatewayUrl: wsGatewayUrl.trim(),
  });

  const handleSaveGateway = () => {
    const clean = wsGatewayUrl.trim();
    try {
      if (clean) localStorage.setItem(CUSTOM_GATEWAY_KEY, clean);
      else localStorage.removeItem(CUSTOM_GATEWAY_KEY);
    } catch {
      // Ignore storage errors
    }
    setServerNotice(MESSAGES.hub.serverSavedNotice);
    window.setTimeout(() => setServerNotice(null), 2200);
  };

  const handleResetGateway = () => {
    setWsGatewayUrl('');
    try {
      localStorage.removeItem(CUSTOM_GATEWAY_KEY);
    } catch {
      // Ignore storage errors
    }
    setServerNotice(MESSAGES.hub.serverSavedNotice);
    window.setTimeout(() => setServerNotice(null), 2200);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = normalizeRemoteId(remoteId);
    if (!cleanId) {
      setFormError(MESSAGES.errors.invalidId);
      return;
    }
    setFormError(null);
    onConnect({
      remoteId: cleanId,
      password,
      rememberPassword,
      server: buildServerConfig(),
      demoMode: false,
    });
  };

  const handleQuickConnect = (host: SavedHost) => {
    onConnect({
      remoteId: host.remoteId,
      password: host.password ?? '',
      alias: host.alias,
      rememberPassword: host.rememberPassword,
      server: {
        ...DEFAULT_SERVER_CONFIG,
        ...host.server,
        wsGatewayUrl: wsGatewayUrl.trim() || host.server?.wsGatewayUrl || '',
      },
      demoMode: false,
    });
  };

  return (
    <div className="hub-shell">
      <div className="hub-column">
        {/* Quiet Top Brand Row */}
        <header className="hub-brand">
          <div className="hub-brand-left">
            <div className="hub-logo" aria-hidden="true">
              <Monitor size={18} strokeWidth={2} />
            </div>
            <div>
              <h1 className="hub-title">
                {MESSAGES.brand.title}{' '}
                <span className="hub-version-badge">{MESSAGES.brand.versionBadge}</span>
              </h1>
              <p className="hub-subtitle">{MESSAGES.brand.subtitle}</p>
            </div>
          </div>

          <div className="server-indicator" style={{ cursor: 'default' }}>
            <span className="server-dot" />
            <span>{MESSAGES.brand.protocolBadge}</span>
          </div>
        </header>

        {/* Clean 2-Field Connection Card — Remote ID & Password */}
        <form className="connect-card" onSubmit={handleSubmit}>
          <div className="field">
            <label className="field-label" htmlFor="remote-id">
              {MESSAGES.hub.remoteIdLabel}
            </label>
            <input
              id="remote-id"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              autoFocus
              placeholder={MESSAGES.hub.remoteIdPlaceholder}
              className="field-input id-input"
              value={remoteId}
              onChange={(e) => handleIdChange(e.target.value)}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="remote-password">
              {MESSAGES.hub.passwordLabel}
            </label>
            <div className="input-box">
              <input
                id="remote-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder={MESSAGES.hub.passwordPlaceholder}
                className="field-input"
                style={{ paddingRight: 46 }}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                className="input-action"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={
                  showPassword ? MESSAGES.hub.hidePassword : MESSAGES.hub.showPassword
                }
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </div>

          <div className="form-options">
            <label className="remember-toggle">
              <input
                type="checkbox"
                checked={rememberPassword}
                onChange={(e) => setRememberPassword(e.target.checked)}
              />
              <span>{MESSAGES.hub.rememberDevice}</span>
            </label>

            <button
              type="button"
              className="link-btn"
              onClick={() => setShowServerPanel((v) => !v)}
            >
              <SlidersHorizontal size={13} />
              <span>
                {showServerPanel
                  ? MESSAGES.hub.hideServerSettingsButton
                  : MESSAGES.hub.serverSettingsButton}
              </span>
            </button>
          </div>

          {showServerPanel && (
            <div className="server-panel">
              <div className="field">
                <label className="field-label" htmlFor="signal-gateway">
                  {MESSAGES.hub.serverGatewayLabel}
                </label>
                <input
                  id="signal-gateway"
                  type="url"
                  className="field-input compact"
                  placeholder={MESSAGES.hub.serverGatewayPlaceholder}
                  value={wsGatewayUrl}
                  onChange={(e) => setWsGatewayUrl(e.target.value)}
                />
              </div>

              <div className="server-panel-actions">
                <button
                  type="button"
                  className="btn-quiet"
                  style={{ height: 36, fontSize: 13 }}
                  onClick={handleSaveGateway}
                >
                  {MESSAGES.hub.saveServerSettingsButton}
                </button>
                <button
                  type="button"
                  className="btn-quiet"
                  style={{ height: 36, fontSize: 13 }}
                  onClick={handleResetGateway}
                >
                  <RotateCcw size={13} />
                  <span>{MESSAGES.hub.resetServerSettingsButton}</span>
                </button>
              </div>

              {serverNotice && <div className="server-saved-notice">{serverNotice}</div>}
            </div>
          )}

          {formError && <div className="error-banner">{formError}</div>}

          <button type="submit" className="btn-connect">
            <span>{MESSAGES.hub.connectButton}</span>
            <ArrowRight size={17} />
          </button>
        </form>

        {/* Saved Hosts — Only shown when user has saved devices */}
        {savedHosts.length > 0 && (
          <section className="saved-section">
            <div className="saved-heading">{MESSAGES.hub.savedHostsTitle}</div>
            <div className="saved-list">
              {savedHosts.map((host) => (
                <div key={host.id} className="saved-row">
                  <div
                    className="saved-row-main"
                    role="button"
                    tabIndex={0}
                    aria-label={MESSAGES.hub.quickConnectLabel(
                      host.alias || formatRemoteId(host.remoteId)
                    )}
                    onClick={() => handleQuickConnect(host)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') handleQuickConnect(host);
                    }}
                  >
                    <div className="saved-name">{host.alias}</div>
                    <div className="saved-id">
                      <span>{formatRemoteId(host.remoteId)}</span>
                      {host.rememberPassword && <KeyRound size={11} />}
                    </div>
                  </div>

                  <button
                    type="button"
                    className="saved-delete"
                    aria-label={MESSAGES.hub.deleteHostButton}
                    title={MESSAGES.hub.deleteHostButton}
                    onClick={() => onDeleteHost(host.remoteId)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Windows Host Agent 1-Click Download Card */}
        <section className="download-card">
          <div className="download-head">
            <div>
              <div className="download-title">{MESSAGES.hub.hostInstallTitle}</div>
              <div className="download-steps">{MESSAGES.hub.hostInstallSubtitle}</div>
              <div className="download-steps-list">
                {MESSAGES.hub.hostInstallSteps.map((step) => (
                  <div key={step}>{step}</div>
                ))}
              </div>
            </div>
          </div>
          <a
            className="btn-download"
            href={HOST_DOWNLOAD_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Download size={15} />
            <span>{MESSAGES.hub.downloadHostButton}</span>
          </a>
        </section>

        <footer className="hub-footer">
          <div className="hub-footer-meta">
            <span>{MESSAGES.hub.footerP2p}</span>
            <span>{MESSAGES.hub.footerPlatform}</span>
          </div>
          <a
            href={SANDBOX_PATH}
            className="footer-dev-link"
            onClick={(e) => {
              e.preventDefault();
              onOpenSandbox();
            }}
          >
            {MESSAGES.hub.footerSandboxLink}
          </a>
        </footer>
      </div>
    </div>
  );
};
