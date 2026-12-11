import React, { useEffect, useState } from 'react';
import {
  Monitor,
  Eye,
  EyeOff,
  ArrowRight,
  SlidersHorizontal,
  Trash2,
  KeyRound,
  Play,
} from 'lucide-react';
import type { ConnectionParams, SavedHost, ServerConfig } from '../types/rustdesk';
import {
  DEFAULT_SERVER_CONFIG,
  formatRemoteId,
  normalizeRemoteId,
} from '../utils/storage';

interface ConnectionHubProps {
  savedHosts: SavedHost[];
  onConnect: (params: ConnectionParams) => void;
  onDeleteHost: (remoteId: string) => void;
}

export const ConnectionHub: React.FC<ConnectionHubProps> = ({
  savedHosts,
  onConnect,
  onDeleteHost,
}) => {
  const [remoteId, setRemoteId] = useState('');
  const [password, setPassword] = useState('');
  const [alias, setAlias] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberPassword, setRememberPassword] = useState(true);

  const [showServerPanel, setShowServerPanel] = useState(false);
  const [serverMode, setServerMode] = useState<'public' | 'custom'>('public');
  const [server, setServer] = useState<ServerConfig>({ ...DEFAULT_SERVER_CONFIG });
  const [formError, setFormError] = useState<string | null>(null);

  // Support 1-click URL query prefill (?id=...&pw=...&ws=...)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const qId = q.get('id');
    const qPw = q.get('pw');
    const qWs = q.get('ws');
    if (qId) setRemoteId(formatRemoteId(qId));
    if (qPw) setPassword(qPw);
    if (qWs) {
      setServerMode('custom');
      setServer((s) => ({ ...s, wsGatewayUrl: qWs }));
    }
  }, []);

  const handleIdChange = (raw: string) => {
    const digits = raw.replace(/[^\d]/g, '').slice(0, 12);
    setRemoteId(formatRemoteId(digits));
    if (formError) setFormError(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = normalizeRemoteId(remoteId);
    if (!cleanId) {
      setFormError('กรุณากรอก Remote ID');
      return;
    }
    setFormError(null);
    onConnect({
      remoteId: cleanId,
      password,
      alias: alias.trim() || undefined,
      rememberPassword,
      server:
        serverMode === 'public'
          ? { ...DEFAULT_SERVER_CONFIG }
          : { ...DEFAULT_SERVER_CONFIG, ...server },
      demoMode: false,
    });
  };

  const handleQuickConnect = (host: SavedHost) => {
    onConnect({
      remoteId: host.remoteId,
      password: host.password ?? '',
      alias: host.alias,
      rememberPassword: host.rememberPassword,
      server: { ...DEFAULT_SERVER_CONFIG, ...host.server },
      demoMode: false,
    });
  };

  const handleLaunchDemo = () => {
    onConnect({
      remoteId: '000000000',
      password: '',
      alias: 'Touch Sandbox',
      rememberPassword: false,
      server,
      demoMode: true,
    });
  };

  const activeServerLabel =
    serverMode === 'custom' && server.wsGatewayUrl
      ? server.wsGatewayUrl.replace(/^wss?:\/\//, '').split('/')[0]
      : serverMode === 'custom' && server.idServer
      ? server.idServer
      : DEFAULT_SERVER_CONFIG.idServer;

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
              <h1 className="hub-title">RustDesk Touch</h1>
              <p className="hub-subtitle">รีโมตคอมสำหรับ iPad และมือถือ</p>
            </div>
          </div>

          <button
            type="button"
            className="server-indicator"
            onClick={() => setShowServerPanel((v) => !v)}
            title="ตั้งค่าเซิร์ฟเวอร์"
          >
            <span className="server-dot" />
            <span>{activeServerLabel}</span>
          </button>
        </header>

        {/* Single-Focus Connection Form */}
        <form className="connect-card" onSubmit={handleSubmit}>
          <div className="field">
            <label className="field-label" htmlFor="remote-id">
              Remote ID
            </label>
            <input
              id="remote-id"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              autoFocus
              placeholder="706 980 293"
              className="field-input id-input"
              value={remoteId}
              onChange={(e) => handleIdChange(e.target.value)}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="remote-password">
              รหัสผ่าน
            </label>
            <div className="input-box">
              <input
                id="remote-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="กรอกรหัสผ่านของเครื่องปลายทาง"
                className="field-input"
                style={{ paddingRight: 46 }}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                className="input-action"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'ซ่อนรหัสผ่าน' : 'แสดงรหัสผ่าน'}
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
              <span>จำเครื่องนี้ไว้เชื่อมต่อครั้งหน้า</span>
            </label>

            <button
              type="button"
              className="link-btn"
              onClick={() => setShowServerPanel((v) => !v)}
            >
              <SlidersHorizontal size={14} />
              <span>เซิร์ฟเวอร์</span>
            </button>
          </div>

          {/* Collapsible Server & Nickname Settings */}
          {showServerPanel && (
            <div className="server-panel">
              <div className="segmented" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={serverMode === 'public'}
                  className={`segmented-btn ${serverMode === 'public' ? 'active' : ''}`}
                  onClick={() => setServerMode('public')}
                >
                  Public (ค่าเริ่มต้น)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={serverMode === 'custom'}
                  className={`segmented-btn ${serverMode === 'custom' ? 'active' : ''}`}
                  onClick={() => setServerMode('custom')}
                >
                  Custom / Local WS
                </button>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="host-alias">
                  ชื่อเล่นเครื่อง (ไม่บังคับ)
                </label>
                <input
                  id="host-alias"
                  type="text"
                  className="field-input compact"
                  style={{ fontFamily: 'inherit' }}
                  placeholder="เช่น คอมที่บ้าน, MacBook Pro"
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                />
              </div>

              {serverMode === 'custom' && (
                <>
                  <div className="field">
                    <label className="field-label" htmlFor="ws-gateway">
                      WebSocket Gateway URL
                    </label>
                    <input
                      id="ws-gateway"
                      type="url"
                      className="field-input compact"
                      placeholder="ws://192.168.1.144:21118/ws/id"
                      value={server.wsGatewayUrl}
                      onChange={(e) =>
                        setServer((s) => ({ ...s, wsGatewayUrl: e.target.value.trim() }))
                      }
                    />
                  </div>

                  <div className="field-grid-2">
                    <div className="field">
                      <label className="field-label" htmlFor="id-server">
                        ID Server
                      </label>
                      <input
                        id="id-server"
                        type="text"
                        className="field-input compact"
                        placeholder="rs-ny.rustdesk.com"
                        value={server.idServer}
                        onChange={(e) =>
                          setServer((s) => ({ ...s, idServer: e.target.value.trim() }))
                        }
                      />
                    </div>

                    <div className="field">
                      <label className="field-label" htmlFor="relay-key">
                        Relay Key
                      </label>
                      <input
                        id="relay-key"
                        type="text"
                        className="field-input compact"
                        placeholder="ไม่บังคับ"
                        value={server.publicKey}
                        onChange={(e) =>
                          setServer((s) => ({ ...s, publicKey: e.target.value.trim() }))
                        }
                      />
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {formError && <div className="error-banner">{formError}</div>}

          <button type="submit" className="btn-connect">
            <span>เชื่อมต่อ</span>
            <ArrowRight size={17} />
          </button>

          <button type="button" className="btn-quiet" onClick={handleLaunchDemo}>
            <Play size={14} />
            <span>ลองโหมดทดสอบ (Trackpad & คีย์บอร์ด)</span>
          </button>
        </form>

        {/* Saved Hosts — Rendered ONLY when there are saved devices (no dead empty box) */}
        {savedHosts.length > 0 && (
          <section className="saved-section">
            <div className="saved-heading">เครื่องที่เคยเชื่อมต่อ</div>
            <div className="saved-list">
              {savedHosts.map((host) => (
                <div key={host.id} className="saved-row">
                  <div
                    className="saved-row-main"
                    role="button"
                    tabIndex={0}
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
                    aria-label="ลบประวัติเครื่องนี้"
                    onClick={() => onDeleteHost(host.remoteId)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        <footer className="hub-footer">
          <span>Virtual Trackpad • Dual Keyboard</span>
          <span>iPadOS & Mobile Ready</span>
        </footer>
      </div>
    </div>
  );
};
