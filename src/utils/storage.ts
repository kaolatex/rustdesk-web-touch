import type { ConnectionParams, SavedHost, ServerConfig, MouseMode } from '../types/rustdesk';

const HOSTS_KEY = 'rustdesk_touch_saved_hosts_v1';
const PREFS_KEY = 'rustdesk_touch_prefs_v1';
const CLIENT_DEVICE_ID_KEY = 'touchdesk_client_device_id_v1';
const CUSTOM_TURN_KEY = 'touchdesk_custom_turn_v1';
export const ACTIVE_SESSION_KEY = 'touchdesk_active_session_v12';
const MAX_HOSTS = 20;

export interface CustomTurnConfig {
  turnUrl: string;
  turnUsername: string;
  turnCredential: string;
}

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  idServer: 'rs-ny.rustdesk.com',
  idPort: 21116,
  relayServer: 'rs-ny.rustdesk.com',
  relayPort: 21117,
  publicKey: '',
  wsGatewayUrl: '',
  turnUrl: '',
  turnUsername: '',
  turnCredential: '',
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
  const all = loadSavedHosts();
  const prev = all.find((h) => normalizeRemoteId(h.remoteId) === cleanId);
  const existing = all.filter(
    (h) => normalizeRemoteId(h.remoteId) !== cleanId
  );

  const mergedMacs =
    host.macAddresses && host.macAddresses.length > 0
      ? host.macAddresses
      : prev?.macAddresses;

  const entry: SavedHost = {
    id: `${cleanId}-${Date.now()}`,
    remoteId: cleanId,
    alias: host.alias.trim() || prev?.alias || `Device ${formatRemoteId(cleanId)}`,
    password: host.rememberPassword ? host.password : undefined,
    rememberPassword: host.rememberPassword,
    server: { ...DEFAULT_SERVER_CONFIG, ...host.server },
    lastConnectedAt: Date.now(),
    ...(mergedMacs && mergedMacs.length > 0 ? { macAddresses: mergedMacs } : {}),
  };

  const next = [entry, ...existing].slice(0, MAX_HOSTS);
  try {
    localStorage.setItem(HOSTS_KEY, JSON.stringify(next));
  } catch {
    // Ignore quota errors in private browsing
  }
  return next;
}

export function getOrCreateClientDeviceId(): string {
  try {
    const existing = localStorage.getItem(CLIENT_DEVICE_ID_KEY);
    if (existing && existing.trim().length >= 8) {
      return existing.trim();
    }
  } catch {
    // Ignore storage read errors
  }

  let hex = '';
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    hex = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
  } else {
    hex = Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, '0')
      .toUpperCase();
  }

  const deviceId = `TD-WEB-${hex}`;
  try {
    localStorage.setItem(CLIENT_DEVICE_ID_KEY, deviceId);
  } catch {
    // Ignore storage write errors
  }
  return deviceId;
}

export function updateSavedHostMacs(remoteId: string, macAddresses: string[]): void {
  const cleanId = normalizeRemoteId(remoteId);
  const cleanedMacs = Array.from(
    new Set(
      macAddresses
        .map((m) => String(m).trim().toUpperCase())
        .filter((m) => m.length >= 11)
    )
  );
  if (!cleanId || cleanedMacs.length === 0) return;

  const hosts = loadSavedHosts();
  let changed = false;
  const next = hosts.map((h) => {
    if (normalizeRemoteId(h.remoteId) === cleanId) {
      changed = true;
      return { ...h, macAddresses: cleanedMacs };
    }
    return h;
  });

  if (!changed) return;
  try {
    localStorage.setItem(HOSTS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
}

export function loadCustomTurnConfig(): CustomTurnConfig {
  try {
    const raw = localStorage.getItem(CUSTOM_TURN_KEY);
    if (!raw) {
      return { turnUrl: '', turnUsername: '', turnCredential: '' };
    }
    const parsed = JSON.parse(raw) as Partial<CustomTurnConfig>;
    return {
      turnUrl: typeof parsed.turnUrl === 'string' ? parsed.turnUrl : '',
      turnUsername: typeof parsed.turnUsername === 'string' ? parsed.turnUsername : '',
      turnCredential: typeof parsed.turnCredential === 'string' ? parsed.turnCredential : '',
    };
  } catch {
    return { turnUrl: '', turnUsername: '', turnCredential: '' };
  }
}

export function saveCustomTurnConfig(cfg: Partial<CustomTurnConfig>): CustomTurnConfig {
  const clean: CustomTurnConfig = {
    turnUrl: (cfg.turnUrl ?? '').trim(),
    turnUsername: (cfg.turnUsername ?? '').trim(),
    turnCredential: cfg.turnCredential ?? '',
  };
  try {
    if (!clean.turnUrl && !clean.turnUsername && !clean.turnCredential) {
      localStorage.removeItem(CUSTOM_TURN_KEY);
    } else {
      localStorage.setItem(CUSTOM_TURN_KEY, JSON.stringify(clean));
    }
  } catch {
    // Ignore storage errors
  }
  return clean;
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
    const persisted: Partial<ConnectionParams> = {
      remoteId: params.remoteId,
      alias: params.alias,
      rememberPassword: Boolean(params.rememberPassword),
      demoMode: false,
      server: { ...DEFAULT_SERVER_CONFIG, ...params.server },
    };
    if (params.rememberPassword && params.password) {
      persisted.password = params.password;
    }
    window.sessionStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify(persisted));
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
