import React, { useEffect, useState } from 'react';
import {
  Monitor,
  Eye,
  EyeOff,
  ArrowRight,
  Trash2,
  KeyRound,
  Play,
  Download,
} from 'lucide-react';
import type { ConnectionParams, SavedHost } from '../types/rustdesk';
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
  const [showPassword, setShowPassword] = useState(false);
  const [rememberPassword, setRememberPassword] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);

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
      rememberPassword,
      server: { ...DEFAULT_SERVER_CONFIG },
      demoMode: false,
    });
  };

  const handleQuickConnect = (host: SavedHost) => {
    onConnect({
      remoteId: host.remoteId,
      password: host.password ?? '',
      alias: host.alias,
      rememberPassword: host.rememberPassword,
      server: { ...DEFAULT_SERVER_CONFIG },
      demoMode: false,
    });
  };

  const handleLaunchDemo = () => {
    onConnect({
      remoteId: '000000000',
      password: '',
      alias: 'Touch Sandbox',
      rememberPassword: false,
      server: { ...DEFAULT_SERVER_CONFIG },
      demoMode: true,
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
              <h1 className="hub-title">RustDesk Touch</h1>
              <p className="hub-subtitle">รีโมตคอมสำหรับ iPad และมือถือ</p>
            </div>
          </div>

          <div className="server-indicator" style={{ cursor: 'default' }}>
            <span className="server-dot" />
            <span>WebRTC P2P</span>
          </div>
        </header>

        {/* Clean 2-Field Connection Card — Just Remote ID & Password */}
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
              placeholder="127 118 110"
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
          </div>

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

        {/* Saved Hosts — Only shown when user has saved devices */}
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

        {/* Windows Host Agent 1-Click Download Card */}
        <section className="download-card">
          <div className="download-head">
            <div>
              <div className="download-title">ยังไม่ได้ติดตั้งฝั่งคอมพิวเตอร์?</div>
              <div className="download-steps">
                1. โหลดไฟล์ .exe → 2. เปิดโปรแกรม → 3. นำ ID &amp; รหัสผ่านมากรอก
              </div>
            </div>
          </div>
          <a
            className="btn-download"
            href="https://github.com/kaolatex/rustdesk-web-touch/releases/latest/download/TouchDesk-Host-Win64.exe"
            target="_blank"
            rel="noopener noreferrer"
          >
            <Download size={15} />
            <span>ดาวน์โหลดโปรแกรมฝั่งคอม (Windows Host)</span>
          </a>
        </section>

        <footer className="hub-footer">
          <span>Direct P2P UDP • 60 FPS</span>
          <span>iPadOS & Mobile Ready</span>
        </footer>
      </div>
    </div>
  );
};
