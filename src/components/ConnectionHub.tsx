import React, { useState } from 'react';
import {
  Monitor,
  Eye,
  EyeOff,
  ChevronDown,
  ChevronUp,
  ArrowRight,
  Clock,
  Trash2,
  KeyRound,
  Server,
  Play,
  Sparkles,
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
  const [rememberPassword, setRememberPassword] = useState(false);

  const [showServerConfig, setShowServerConfig] = useState(false);
  const [server, setServer] = useState<ServerConfig>({ ...DEFAULT_SERVER_CONFIG });
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = normalizeRemoteId(remoteId);
    if (!cleanId) {
      setFormError('กรุณากรอก Remote ID ของเครื่องปลายทาง');
      return;
    }
    setFormError(null);
    onConnect({
      remoteId: cleanId,
      password,
      alias: alias.trim() || undefined,
      rememberPassword,
      server,
      demoMode: false,
    });
  };

  const handleQuickConnect = (host: SavedHost) => {
    setRemoteId(formatRemoteId(host.remoteId));
    setPassword(host.password ?? '');
    setAlias(host.alias);
    setRememberPassword(host.rememberPassword);
    setServer({ ...DEFAULT_SERVER_CONFIG, ...host.server });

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
      alias: 'Interactive Touch Sandbox',
      rememberPassword: false,
      server,
      demoMode: true,
    });
  };

  const isCustomServer =
    server.idServer !== DEFAULT_SERVER_CONFIG.idServer ||
    Boolean(server.publicKey.trim()) ||
    Boolean(server.wsGatewayUrl.trim());

  return (
    <div className="hub-page">
      <header className="hub-header">
        <div className="brand-lockup">
          <div className="brand-mark" aria-hidden="true">
            <Monitor size={20} strokeWidth={2.2} />
          </div>
          <div>
            <h1 className="brand-title">RustDesk Touch</h1>
            <p className="brand-sub">Universal Web Client for iPad, Tablet & Mobile</p>
          </div>
        </div>

        <div className="status-pill" title="Default Public Signaling Server">
          <span className="status-dot" />
          <span>
            {server.idServer}:{server.idPort}
          </span>
        </div>
      </header>

      <main className="hub-grid">
        {/* Left: Universal Connection Form */}
        <section className="card">
          <div className="card-title-row">
            <h2 className="card-title">Remote Connection</h2>
            <span className="card-badge">Universal Login</span>
          </div>

          <form className="form-stack" onSubmit={handleSubmit}>
            <div className="field">
              <label className="field-label" htmlFor="remote-id">
                <span>Remote ID</span>
                <span style={{ fontWeight: 400, color: '#71717a' }}>9–12 digits</span>
              </label>
              <div className="input-wrap">
                <input
                  id="remote-id"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="e.g. 123 456 789"
                  className="input mono"
                  value={remoteId}
                  onChange={(e) => setRemoteId(e.target.value)}
                />
              </div>
            </div>

            <div className="row-2">
              <div className="field">
                <label className="field-label" htmlFor="remote-password">
                  Password
                </label>
                <div className="input-wrap">
                  <input
                    id="remote-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    placeholder="One-time or permanent"
                    className="input"
                    style={{ paddingRight: 42 }}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button
                    type="button"
                    className="input-icon-btn"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="host-alias">
                  Device Name (Optional)
                </label>
                <input
                  id="host-alias"
                  type="text"
                  placeholder="e.g. Office Windows PC"
                  className="input"
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                />
              </div>
            </div>

            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={rememberPassword}
                onChange={(e) => setRememberPassword(e.target.checked)}
              />
              <span>จำรหัสผ่านเครื่องนี้ไว้ในเบราว์เซอร์ (localStorage) สำหรับเชื่อมต่อคลิกเดียว</span>
            </label>

            {/* Collapsible Custom Server / Relay Settings */}
            <div>
              <button
                type="button"
                className="collapsible-trigger"
                onClick={() => setShowServerConfig((v) => !v)}
                aria-expanded={showServerConfig}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <Server size={15} />
                  Custom Server / Relay Key
                  {isCustomServer && <span className="card-badge">Custom</span>}
                </span>
                {showServerConfig ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>

              {showServerConfig && (
                <div className="collapsible-body" style={{ marginTop: 10 }}>
                  <div className="row-2">
                    <div className="field">
                      <label className="field-label" htmlFor="id-server">
                        ID / Rendezvous Server
                      </label>
                      <input
                        id="id-server"
                        type="text"
                        className="input mono"
                        value={server.idServer}
                        onChange={(e) =>
                          setServer((s) => ({ ...s, idServer: e.target.value.trim() }))
                        }
                        placeholder="rs-ny.rustdesk.com"
                      />
                    </div>

                    <div className="field">
                      <label className="field-label" htmlFor="id-port">
                        Signaling Port (21115-21116)
                      </label>
                      <input
                        id="id-port"
                        type="number"
                        className="input mono"
                        value={server.idPort}
                        onChange={(e) =>
                          setServer((s) => ({
                            ...s,
                            idPort: Number(e.target.value) || 21116,
                          }))
                        }
                      />
                    </div>
                  </div>

                  <div className="row-2">
                    <div className="field">
                      <label className="field-label" htmlFor="relay-server">
                        Relay Server
                      </label>
                      <input
                        id="relay-server"
                        type="text"
                        className="input mono"
                        value={server.relayServer}
                        onChange={(e) =>
                          setServer((s) => ({ ...s, relayServer: e.target.value.trim() }))
                        }
                        placeholder="rs-ny.rustdesk.com"
                      />
                    </div>

                    <div className="field">
                      <label className="field-label" htmlFor="relay-key">
                        Public / Relay Key
                      </label>
                      <input
                        id="relay-key"
                        type="text"
                        className="input mono"
                        value={server.publicKey}
                        onChange={(e) =>
                          setServer((s) => ({ ...s, publicKey: e.target.value.trim() }))
                        }
                        placeholder="Optional Base64 key"
                      />
                    </div>
                  </div>

                  <div className="field">
                    <label className="field-label" htmlFor="ws-gateway">
                      <span>WebSocket Gateway URL (สำหรับ Browser / Cloudflare)</span>
                    </label>
                    <input
                      id="ws-gateway"
                      type="url"
                      className="input mono"
                      value={server.wsGatewayUrl}
                      onChange={(e) =>
                        setServer((s) => ({ ...s, wsGatewayUrl: e.target.value.trim() }))
                      }
                      placeholder="wss://your-rustdesk-server:21118/ws/id"
                    />
                  </div>
                </div>
              )}
            </div>

            {formError && (
              <div
                style={{
                  fontSize: 13,
                  color: '#dc2626',
                  background: '#fef2f2',
                  border: '1px solid #fecaca',
                  padding: '9px 12px',
                  borderRadius: 10,
                }}
              >
                {formError}
              </div>
            )}

            <div className="action-row">
              <button type="submit" className="btn-primary">
                <span>Connect to Remote Host</span>
                <ArrowRight size={16} />
              </button>

              <button
                type="button"
                className="btn-secondary"
                onClick={handleLaunchDemo}
              >
                <Sparkles size={15} />
                <span>เปิดโหมด Interactive Touch Sandbox (ทดสอบ Trackpad & Keyboard)</span>
              </button>
            </div>
          </form>

          <div className="touch-guide">
            <div className="guide-chip">
              <strong>Virtual Trackpad</strong>
              ลาก 1 นิ้วเลื่อนเมาส์ • แตะ 1 นิ้วคลิกซ้าย • แตะ 2 นิ้วคลิกขวา
            </div>
            <div className="guide-chip">
              <strong>Scroll & Drag</strong>
              ลาก 2 นิ้วขึ้น-ลงเพื่อ Scroll • แตะ 2 ครั้งแล้วลากเพื่อคลุมดำ
            </div>
          </div>
        </section>

        {/* Right: Recent Connections (Saved Hosts) */}
        <aside className="card">
          <div className="card-title-row">
            <h2 className="card-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <Clock size={15} />
              Recent Connections
            </h2>
            <span className="card-badge">{savedHosts.length} saved</span>
          </div>

          {savedHosts.length === 0 ? (
            <div className="empty-hosts">
              ยังไม่มีประวัติการเชื่อมต่อ
              <br />
              เมื่อคุณเชื่อมต่อเครื่องปลายทาง ระบบจะบันทึกชื่อเล่นและ Remote ID ไว้ที่นี่เพื่อกดเชื่อมต่อซ้ำในคลิกเดียว
            </div>
          ) : (
            <div className="hosts-list">
              {savedHosts.map((host) => (
                <div key={host.id} className="host-item">
                  <div
                    className="host-info"
                    role="button"
                    tabIndex={0}
                    onClick={() => handleQuickConnect(host)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') handleQuickConnect(host);
                    }}
                  >
                    <div className="host-alias">{host.alias}</div>
                    <div className="host-meta">
                      <span>{formatRemoteId(host.remoteId)}</span>
                      {host.rememberPassword && (
                        <span
                          title="Password saved"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                        >
                          <KeyRound size={11} />
                        </span>
                      )}
                      {host.server.idServer !== DEFAULT_SERVER_CONFIG.idServer && (
                        <span>• {host.server.idServer}</span>
                      )}
                    </div>
                  </div>

                  <div className="host-actions">
                    <button
                      type="button"
                      className="icon-btn"
                      title="One-click Connect"
                      onClick={() => handleQuickConnect(host)}
                    >
                      <Play size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn danger"
                      title="Remove from history"
                      onClick={() => onDeleteHost(host.remoteId)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </aside>
      </main>
    </div>
  );
};
