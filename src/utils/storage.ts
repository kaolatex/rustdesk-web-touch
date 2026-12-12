import type { ConnectionParams, SavedHost, ServerConfig, MouseMode } from '../types/rustdesk';

const HOSTS_KEY = 'rustdesk_touch_saved_hosts_v1';
const PREFS_KEY = 'rustdesk_touch_prefs_v1';
export const ACTIVE_SESSION_KEY = 'touchdesk_active_session_v12';
const MAX_HOSTS = 20;

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  idServer: 'rs-ny.rustdesk.com',
  idPort: 21116,
  relayServer: 'rs-ny.rustdesk.com',
  relayPort: 21117,
  publicKey: '',
  wsGatewayUrl: '',
};

export interface UserPreferences {
  defaultMouseMode: MouseMode;
  trackpadSensitivity: number;
  scrollSensitivity: number;
  hapticFeedback: boolean;
}

export const DEFAULT_PREFS: UserPreferences = {
  defaultMouseMode: 'trackpad',
  trackpadSensitivity: 1.45,
  scrollSensitivity: 1.0,
  hapticFeedback: true,
};

export function normalizeRemoteId(raw: string): string {
  return raw.replace(/\s+/g, '').trim();
}

export function formatRemoteId(raw: string): string {
  const clean = normalizeRemoteId(raw);
  if (/^\d{9,12}$/.test(clean)) {
    return clean.replace(/(\d{3})(?=\d)/g, '$1 ');
  }
  return clean;
}

export function loadSavedHosts(): SavedHost[] {
  try {
    const raw = localStorage.getItem(HOSTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SavedHost[];
    if (!Array.isArray(parsed)) return [];
    return parsed.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt);
  } catch {
    return [];
  }
}

export function saveHost(host: Omit<SavedHost, 'id' | 'lastConnectedAt'>): SavedHost[] {
  const cleanId = normalizeRemoteId(host.remoteId);
  const existing = loadSavedHosts().filter(
    (h) => normalizeRemoteId(h.remoteId) !== cleanId
  );

  const entry: SavedHost = {
    id: `${cleanId}-${Date.now()}`,
    remoteId: cleanId,
    alias: host.alias.trim() || `Device ${formatRemoteId(cleanId)}`,
    password: host.rememberPassword ? host.password : undefined,
    rememberPassword: host.rememberPassword,
    server: { ...DEFAULT_SERVER_CONFIG, ...host.server },
    lastConnectedAt: Date.now(),
  };

  const next = [entry, ...existing].slice(0, MAX_HOSTS);
  try {
    localStorage.setItem(HOSTS_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota errors in private browsing
  }
  return next;
}

export function removeSavedHost(remoteId: string): SavedHost[] {
  const cleanId = normalizeRemoteId(remoteId);
  const next = loadSavedHosts().filter(
    (h) => normalizeRemoteId(h.remoteId) !== cleanId
  );
  try {
    localStorage.setItem(HOSTS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}

export function renameSavedHost(remoteId: string, alias: string): SavedHost[] {
  const cleanId = normalizeRemoteId(remoteId);
  const next = loadSavedHosts().map((h) =>
    normalizeRemoteId(h.remoteId) === cleanId
      ? { ...h, alias: alias.trim() || h.alias }
      : h
  );
  try {
    localStorage.setItem(HOSTS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}

export function loadPreferences(): UserPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    return { ...DEFAULT_PREFS, ...(JSON.parse(raw) as Partial<UserPreferences>) };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePreferences(prefs: Partial<UserPreferences>): UserPreferences {
  const merged = { ...loadPreferences(), ...prefs };
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(merged));
  } catch {
    // Ignore storage errors
  }
  return merged;
}

export function saveActiveSession(params: ConnectionParams): void {
  if (params.demoMode) return;
  try {
    window.sessionStorage.setItem(
      ACTIVE_SESSION_KEY,
      JSON.stringify({
        ...params,
        demoMode: false,
        server: { ...DEFAULT_SERVER_CONFIG, ...params.server },
      })
    );
  } catch {
    // Ignore sessionStorage restrictions in private browsing
  }
}

export function loadActiveSession(): ConnectionParams | null {
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ConnectionParams>;
    if (!parsed || typeof parsed.remoteId !== 'string' || !parsed.remoteId.trim() || parsed.demoMode) {
      return null;
    }
    return {
      remoteId: normalizeRemoteId(parsed.remoteId),
      password: typeof parsed.password === 'string' ? parsed.password : '',
      alias: typeof parsed.alias === 'string' ? parsed.alias : undefined,
      rememberPassword: Boolean(parsed.rememberPassword),
      server: { ...DEFAULT_SERVER_CONFIG, ...(parsed.server ?? {}) },
      demoMode: false,
    };
  } catch {
    return null;
  }
}

export function clearActiveSession(): void {
  try {
    window.sessionStorage.removeItem(ACTIVE_SESSION_KEY);
  } catch {
    // Ignore storage errors
  }
}
