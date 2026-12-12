/**
 * TouchDesk v1.2.3 — Global WebRTC Signaling, Dynamic TURN Relay, Presence & Wake-on-LAN Worker
 * Cloudflare Workers + Durable Objects (Hibernation WebSocket API)
 *
 * Endpoints:
 *   GET  /                                                -> Service status & endpoint directory
 *   GET  /api/ice?roomId=<id> (Bearer hostToken)          -> Authenticated STUN + Cloudflare Calls / Custom TURN credentials
 *   GET  /api/presence/<deviceId> (Bearer hostToken)      -> Authenticated live host online state, lastSeenAt, hostname & WoL capability
 *   POST /api/wol/<deviceId>                              -> Rate-limited Wake-on-LAN Magic Packet relay via online same-LAN peer host
 *   WS   /ws/room/<deviceId>?role=host|client             -> Signaling room with hostToken auth, ICE injection & heartbeat presence
 */

const WORKER_VERSION = '1.2.3';

const BASE_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, *',
};

const HOST_OFFLINE_ISO_ERROR =
  'ไม่พบเครื่องปลายทางในระบบ โปรแกรม TouchDesk Host บนเครื่องปลายทางอาจยังไม่เปิดทำงานหรือไม่ได้เชื่อมต่ออินเทอร์เน็ต กรุณาเปิดโปรแกรม TouchDesk Host บนเครื่องเป้าหมายหรือใช้ฟังก์ชันปลุกเครื่องผ่านเครือข่ายแล้วลองใหม่อีกครั้ง';

const PING_PERSIST_THROTTLE_MS = 20_000;
const HOST_STALE_MS = 55_000;
const TURN_TTL_SECONDS = 600;
const TURN_RATE_LIMIT_MAX = 10;
const TURN_RATE_LIMIT_WINDOW_MS = 60_000;
const TURN_RATE_LIMIT_MAP_CAP = 256;
const WOL_RATE_LIMIT_MAX = 3;
const WOL_RATE_LIMIT_WINDOW_MS = 60_000;
const WOL_RATE_LIMIT_MAP_CAP = 256;
const LAN_PEER_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const LAN_PEER_MAX_COUNT = 64;

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(String(input ?? ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function extractBearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

async function isAuthorizedHostBearer(request, hostMeta) {
  const storedHash = hostMeta?.hostTokenHash;
  if (typeof storedHash !== 'string' || storedHash.length !== 64) {
    return false;
  }
  const bearer = extractBearerToken(request);
  if (bearer.length < 32) {
    return false;
  }
  const candidateHash = await sha256Hex(bearer);
  return timingSafeEqualStr(candidateHash, storedHash);
}

function normalizeIpForLanHash(rawIp) {
  const cleaned = String(rawIp || 'unknown').trim().toLowerCase().split('%')[0];
  if (!cleaned.includes(':')) {
    return cleaned || 'unknown';
  }

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:203.0.113.42)
  const v4Mapped = cleaned.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Mapped) {
    return v4Mapped[1];
  }

  // Convert any trailing IPv4 dotted-quad into two 16-bit hex groups
  let addr = cleaned;
  const lastColon = addr.lastIndexOf(':');
  const tail = lastColon >= 0 ? addr.slice(lastColon + 1) : '';
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      const hi = ((octets[0] << 8) | octets[1]).toString(16).padStart(4, '0');
      const lo = ((octets[2] << 8) | octets[3]).toString(16).padStart(4, '0');
      addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
    } else {
      return cleaned;
    }
  }

  const doubleColonParts = addr.split('::');
  if (doubleColonParts.length > 2) {
    return cleaned;
  }

  let groups;
  if (doubleColonParts.length === 2) {
    const left = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
    const right = doubleColonParts[1] ? doubleColonParts[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) {
      return cleaned;
    }
    groups = [...left, ...new Array(missing).fill('0'), ...right];
  } else {
    groups = addr.split(':');
  }

  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
    return cleaned;
  }

  const padded = groups.map((g) => g.padStart(4, '0'));
  return `${padded[0]}:${padded[1]}:${padded[2]}:${padded[3]}::/64`;
}

async function computePublicIpHash(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const normalized = normalizeIpForLanHash(ip);
  const hex = await sha256Hex(normalized);
  return hex.slice(0, 16);
}

function sanitizeMacAddresses(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toUpperCase().replace(/-/g, ':');
    if (
      /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(cleaned) &&
      cleaned !== '00:00:00:00:00:00' &&
      cleaned !== 'FF:FF:FF:FF:FF:FF'
    ) {
      if (!seen.has(cleaned)) {
        seen.add(cleaned);
        result.push(cleaned);
        if (result.length >= 16) break;
      }
    }
  }
  return result;
}

function sanitizeBroadcastIp(raw) {
  if (typeof raw !== 'string') return '255.255.255.255';
  const trimmed = raw.trim();
  if (trimmed === '255.255.255.255') {
    return '255.255.255.255';
  }
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(trimmed)) {
    return '255.255.255.255';
  }
  const parts = trimmed.split('.').map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return '255.255.255.255';
  }
  if (parts.join('.') !== trimmed) {
    return '255.255.255.255';
  }
  const [a, b, , d] = parts;
  if (d !== 255) {
    return '255.255.255.255';
  }
  const isRfc1918 =
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31);
  return isRfc1918 ? trimmed : '255.255.255.255';
}

function hasTurnEnv(env) {
  if (typeof env?.CF_TURN_TOKEN === 'string' && env.CF_TURN_TOKEN.includes(':')) {
    const splitIndex = env.CF_TURN_TOKEN.indexOf(':');
    const cfKeyId = env.CF_TURN_TOKEN.slice(0, splitIndex).trim();
    const cfApiToken = env.CF_TURN_TOKEN.slice(splitIndex + 1).trim();
    if (cfKeyId && cfApiToken) return true;
  }
  if (env?.CF_TURN_KEY_ID && env?.CF_TURN_API_TOKEN) {
    if (String(env.CF_TURN_KEY_ID).trim() && String(env.CF_TURN_API_TOKEN).trim()) {
      return true;
    }
  }
  if (typeof env?.CUSTOM_TURN_URL === 'string' && env.CUSTOM_TURN_URL.trim()) {
    return true;
  }
  return false;
}

function getStunOnlyIceConfig(env) {
  return {
    iceServers: BASE_STUN_SERVERS.map((s) => ({ ...s })),
    turnConfigured: hasTurnEnv(env),
    provider: 'stun-only',
  };
}

/**
 * Resolve dynamic STUN + TURN ICE servers from Cloudflare Calls and/or Custom TURN env vars.
 * Never throws: degrades cleanly to base STUN servers on missing config or upstream failure.
 */
async function buildIceServers(env) {
  const iceServers = BASE_STUN_SERVERS.map((s) => ({ ...s }));
  let provider = 'stun-only';
  let turnConfigured = false;

  // 1. Cloudflare Calls TURN (1-line CF_TURN_TOKEN="<KEY_ID>:<API_TOKEN>" OR split CF_TURN_KEY_ID + CF_TURN_API_TOKEN)
  let cfKeyId = '';
  let cfApiToken = '';
  if (typeof env?.CF_TURN_TOKEN === 'string' && env.CF_TURN_TOKEN.includes(':')) {
    const splitIndex = env.CF_TURN_TOKEN.indexOf(':');
    cfKeyId = env.CF_TURN_TOKEN.slice(0, splitIndex).trim();
    cfApiToken = env.CF_TURN_TOKEN.slice(splitIndex + 1).trim();
  } else if (env?.CF_TURN_KEY_ID && env?.CF_TURN_API_TOKEN) {
    cfKeyId = String(env.CF_TURN_KEY_ID).trim();
    cfApiToken = String(env.CF_TURN_API_TOKEN).trim();
  }

  if (cfKeyId && cfApiToken) {
    try {
      const fetchOptions = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfApiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
      };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        fetchOptions.signal = AbortSignal.timeout(4000);
      }

      const resp = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfKeyId)}/credentials/generate`,
        fetchOptions
      );

      if (resp.ok) {
        const json = await resp.json();
        const raw = json?.iceServers;
        const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
        const normalized = [];
        for (const item of list) {
          if (!item || !item.urls) continue;
          const entry = { urls: item.urls };
          if (item.username) entry.username = item.username;
          if (item.credential) entry.credential = item.credential;
          normalized.push(entry);
        }
        if (normalized.length > 0) {
          iceServers.push(...normalized);
          provider = 'cloudflare-calls';
          turnConfigured = true;
        }
      }
    } catch {
      // Fail safely to fallback TURN / STUN
    }
  }

  // 2. Optional Custom TURN server(s)
  if (typeof env?.CUSTOM_TURN_URL === 'string' && env.CUSTOM_TURN_URL.trim()) {
    const urls = env.CUSTOM_TURN_URL.split(',')
      .map((u) => u.trim())
      .filter((u) => u.length > 0);
    if (urls.length > 0) {
      const customEntry = { urls };
      if (env.CUSTOM_TURN_USER) {
        customEntry.username = String(env.CUSTOM_TURN_USER).trim();
      }
      if (env.CUSTOM_TURN_PASS) {
        customEntry.credential = String(env.CUSTOM_TURN_PASS).trim();
      }
      iceServers.push(customEntry);
      if (!turnConfigured) {
        provider = 'custom-turn';
      }
      turnConfigured = true;
    }
  }

  return {
    iceServers,
    turnConfigured,
    provider,
  };
}

export class RoomHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.lastPingPersistAt = 0;
    this.turnMintLog = new Map();
    this.wolIpLog = new Map();
    this.wolRoomLog = [];
  }

  consumeRateLimit(map, key, maxCount, windowMs, maxEntries) {
    const now = Date.now();
    const safeKey = key || 'unknown';
    let timestamps = map.get(safeKey);
    timestamps = timestamps ? timestamps.filter((ts) => now - ts < windowMs) : [];

    if (timestamps.length >= maxCount) {
      map.set(safeKey, timestamps);
      return false;
    }

    timestamps.push(now);
    map.delete(safeKey);
    map.set(safeKey, timestamps);

    if (map.size > maxEntries) {
      for (const [k, list] of map.entries()) {
        const fresh = list.filter((ts) => now - ts < windowMs);
        if (fresh.length === 0) {
          map.delete(k);
        } else {
          map.set(k, fresh);
        }
        if (map.size <= maxEntries) break;
      }
      while (map.size > maxEntries) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
      }
    }

    return true;
  }

  consumeTurnQuota(ipHash) {
    return this.consumeRateLimit(
      this.turnMintLog,
      ipHash,
      TURN_RATE_LIMIT_MAX,
      TURN_RATE_LIMIT_WINDOW_MS,
      TURN_RATE_LIMIT_MAP_CAP
    );
  }

  consumeWolQuota(ipHash) {
    const now = Date.now();
    const safeIp = ipHash || 'unknown';

    this.wolRoomLog = this.wolRoomLog.filter((ts) => now - ts < WOL_RATE_LIMIT_WINDOW_MS);
    if (this.wolRoomLog.length >= WOL_RATE_LIMIT_MAX) {
      return false;
    }

    let ipList = this.wolIpLog.get(safeIp);
    ipList = ipList ? ipList.filter((ts) => now - ts < WOL_RATE_LIMIT_WINDOW_MS) : [];
    if (ipList.length >= WOL_RATE_LIMIT_MAX) {
      this.wolIpLog.set(safeIp, ipList);
      return false;
    }

    this.wolRoomLog.push(now);
    ipList.push(now);
    this.wolIpLog.delete(safeIp);
    this.wolIpLog.set(safeIp, ipList);

    if (this.wolIpLog.size > WOL_RATE_LIMIT_MAP_CAP) {
      for (const [k, list] of this.wolIpLog.entries()) {
        const fresh = list.filter((ts) => now - ts < WOL_RATE_LIMIT_WINDOW_MS);
        if (fresh.length === 0) {
          this.wolIpLog.delete(k);
        } else {
          this.wolIpLog.set(k, fresh);
        }
        if (this.wolIpLog.size <= WOL_RATE_LIMIT_MAP_CAP) break;
      }
      while (this.wolIpLog.size > WOL_RATE_LIMIT_MAP_CAP) {
        const oldestKey = this.wolIpLog.keys().next().value;
        this.wolIpLog.delete(oldestKey);
      }
    }

    return true;
  }

  getLiveHostSockets(hostMeta) {
    const hosts = this.ctx.getWebSockets('host');
    if (hosts.length === 0) return [];
    const lastSeenAt = hostMeta?.lastSeenAt;
    if (typeof lastSeenAt === 'number' && lastSeenAt > 0 && Date.now() - lastSeenAt >= HOST_STALE_MS) {
      for (const h of hosts) {
        try {
          h.close(1001, 'Stale host heartbeat');
        } catch {
          // ignore
        }
      }
      return [];
    }
    return hosts;
  }

  async registerInLanGroup(publicIpHash, roomId) {
    if (!publicIpHash || !roomId) return;
    try {
      const lanStub = this.env.ROOMS.get(this.env.ROOMS.idFromName(`lan_${publicIpHash}`));
      await lanStub.fetch('https://internal/internal/lan-register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomId }),
      });
    } catch {
      // Best-effort LAN peer registration
    }
  }

  async relayWakeOnLan(roomId, fallbackBody = {}, fallbackIpHash = '') {
    const hostMeta = (await this.ctx.storage.get('host_meta')) || {};
    const storedMacs = sanitizeMacAddresses(hostMeta.macAddresses);
    const bodyMacs = sanitizeMacAddresses(fallbackBody?.macAddresses);
    const macAddresses = storedMacs.length > 0 ? storedMacs : bodyMacs;

    if (macAddresses.length === 0) {
      return {
        ok: false,
        macCount: 0,
        relayedPeers: 0,
        reason: 'no_mac_address',
      };
    }

    const broadcastIp = sanitizeBroadcastIp(
      hostMeta.broadcastIp || fallbackBody?.broadcastIp || '255.255.255.255'
    );
    const publicIpHash = hostMeta.publicIpHash || fallbackIpHash || '';

    if (!publicIpHash) {
      return {
        ok: false,
        macCount: macAddresses.length,
        relayedPeers: 0,
        reason: 'no_lan_group',
      };
    }

    let peers = [];
    try {
      const lanStub = this.env.ROOMS.get(this.env.ROOMS.idFromName(`lan_${publicIpHash}`));
      const peerResp = await lanStub.fetch('https://internal/internal/lan-peers', {
        method: 'GET',
      });
      if (peerResp.ok) {
        const peerData = await peerResp.json();
        if (Array.isArray(peerData?.peers)) {
          peers = peerData.peers.filter((p) => typeof p === 'string' && p && p !== roomId);
        }
      }
    } catch {
      peers = [];
    }

    if (peers.length === 0) {
      return {
        ok: false,
        macCount: macAddresses.length,
        relayedPeers: 0,
        reason: 'no_lan_peers',
      };
    }

    const dispatchResults = await Promise.allSettled(
      peers.slice(0, 24).map(async (peerRoomId) => {
        const peerStub = this.env.ROOMS.get(this.env.ROOMS.idFromName(peerRoomId));
        const resp = await peerStub.fetch('https://internal/internal/dispatch-wol', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'send_wol',
            targetRoomId: roomId,
            macAddresses,
            broadcastIp,
          }),
        });
        if (!resp.ok) return false;
        const json = await resp.json();
        return Boolean(json?.delivered);
      })
    );

    let relayedPeers = 0;
    for (const res of dispatchResults) {
      if (res.status === 'fulfilled' && res.value === true) {
        relayedPeers += 1;
      }
    }

    return {
      ok: relayedPeers > 0,
      macCount: macAddresses.length,
      relayedPeers,
      reason: relayedPeers > 0 ? 'relayed' : 'no_online_lan_peers',
    };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // --- Internal LAN Peer Group DO Endpoints (lan_<publicIpHash>) ---
    if (pathname === '/internal/lan-register' && request.method === 'POST') {
      let body = {};
      try {
        body = await request.json();
      } catch {
        body = {};
      }
      const peerRoomId = typeof body?.roomId === 'string' ? body.roomId.trim() : '';
      if (peerRoomId) {
        const now = Date.now();
        const peersMap = (await this.ctx.storage.get('lan_peers')) || {};
        peersMap[peerRoomId] = now;

        // Prune expired peers & cap total entries
        const entries = Object.entries(peersMap)
          .filter(([, ts]) => typeof ts === 'number' && now - ts <= LAN_PEER_TTL_MS)
          .sort((a, b) => b[1] - a[1])
          .slice(0, LAN_PEER_MAX_COUNT);

        await this.ctx.storage.put('lan_peers', Object.fromEntries(entries));
      }
      return jsonResponse({ ok: true });
    }

    if (pathname === '/internal/lan-peers' && request.method === 'GET') {
      const now = Date.now();
      const peersMap = (await this.ctx.storage.get('lan_peers')) || {};
      const peers = Object.entries(peersMap)
        .filter(([, ts]) => typeof ts === 'number' && now - ts <= LAN_PEER_TTL_MS)
        .sort((a, b) => b[1] - a[1])
        .map(([id]) => id);
      return jsonResponse({ ok: true, peers });
    }

    if (pathname === '/internal/dispatch-wol' && request.method === 'POST') {
      let payload = null;
      try {
        payload = await request.json();
      } catch {
        return jsonResponse({ ok: false, delivered: false }, 400);
      }
      const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
      const hosts = this.getLiveHostSockets(hostMeta);
      if (hosts.length === 0) {
        return jsonResponse({ ok: false, delivered: false });
      }
      const wireMessage = JSON.stringify({
        type: 'send_wol',
        targetRoomId: payload.targetRoomId,
        macAddresses: sanitizeMacAddresses(payload.macAddresses),
        broadcastIp: sanitizeBroadcastIp(payload.broadcastIp),
      });
      let sent = 0;
      for (const h of hosts) {
        try {
          h.send(wireMessage);
          sent += 1;
        } catch {
          // ignore closed socket
        }
      }
      return jsonResponse({ ok: sent > 0, delivered: sent > 0 });
    }

    // --- Authenticated Internal ICE Endpoint (/internal/auth-ice) ---
    if (pathname === '/internal/auth-ice' && request.method === 'GET') {
      const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
      if (!(await isAuthorizedHostBearer(request, hostMeta))) {
        return jsonResponse({ ok: false, error: 'authentication_required' }, 403);
      }
      const { iceServers, turnConfigured, provider } = await buildIceServers(this.env);
      return jsonResponse({
        ok: true,
        version: WORKER_VERSION,
        turnConfigured,
        provider,
        iceServers,
      });
    }

    // Extract roomId & publicIpHash for room-scoped requests
    const wsMatch = pathname.match(/^\/ws\/room\/([a-zA-Z0-9_-]{3,32})$/);
    const roomId =
      request.headers.get('X-TouchDesk-Room-Id') ||
      url.searchParams.get('roomId') ||
      (wsMatch ? wsMatch[1] : '');
    const publicIpHash =
      request.headers.get('X-TouchDesk-Ip-Hash') || (await computePublicIpHash(request));

    // --- Authenticated Device Presence Endpoint (/presence) ---
    if (pathname === '/presence') {
      const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
      if (!(await isAuthorizedHostBearer(request, hostMeta))) {
        return jsonResponse({ ok: false, error: 'authentication_required' }, 403);
      }
      const hosts = this.getLiveHostSockets(hostMeta);
      const clients = this.ctx.getWebSockets('client');
      const macCount = Array.isArray(hostMeta?.macAddresses) ? hostMeta.macAddresses.length : 0;

      return jsonResponse({
        ok: true,
        roomId: roomId || hostMeta?.roomId || '',
        hostOnline: hosts.length > 0,
        clients: clients.length,
        lastSeenAt: hostMeta?.lastSeenAt ?? null,
        hostname: hostMeta?.hostname ?? null,
        wolSupported: macCount > 0,
        macCount,
      });
    }

    // --- Wake-on-LAN Relay Endpoint (/wol) ---
    if (pathname === '/wol' && request.method === 'POST') {
      if (!this.consumeWolQuota(publicIpHash)) {
        return jsonResponse({ ok: false, reason: 'rate_limited' }, 429);
      }
      let body = {};
      try {
        const text = await request.text();
        if (text) {
          body = JSON.parse(text);
        }
      } catch {
        body = {};
      }
      const result = await this.relayWakeOnLan(roomId, body, publicIpHash);
      return jsonResponse(result);
    }

    // --- Non-WebSocket fallback status check (requires host Bearer auth) ---
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
      if (!(await isAuthorizedHostBearer(request, hostMeta))) {
        return jsonResponse({ ok: false, error: 'authentication_required' }, 403);
      }
      const hosts = this.getLiveHostSockets(hostMeta);
      const clients = this.ctx.getWebSockets('client');
      const macCount = Array.isArray(hostMeta?.macAddresses) ? hostMeta.macAddresses.length : 0;

      return jsonResponse({
        ok: true,
        version: WORKER_VERSION,
        roomId: roomId || hostMeta?.roomId || '',
        hostOnline: hosts.length > 0,
        clients: clients.length,
        lastSeenAt: hostMeta?.lastSeenAt ?? null,
        hostname: hostMeta?.hostname ?? null,
        wolSupported: macCount > 0,
        macCount,
      });
    }

    // --- WebSocket Signaling Upgrade ---
    const role = url.searchParams.get('role') === 'host' ? 'host' : 'client';

    if (role === 'host') {
      const providedToken = (url.searchParams.get('hostToken') || '').trim();
      const existingMeta = (await this.ctx.storage.get('host_meta')) || {};
      let resolvedTokenHash = existingMeta.hostTokenHash || '';

      if (existingMeta.hostTokenHash) {
        if (providedToken.length < 32) {
          return jsonResponse({ ok: false, error: 'host_token_invalid' }, 403);
        }
        const providedHash = await sha256Hex(providedToken);
        if (!timingSafeEqualStr(providedHash, existingMeta.hostTokenHash)) {
          return jsonResponse({ ok: false, error: 'host_token_invalid' }, 403);
        }
      } else {
        const liveHosts = this.getLiveHostSockets(existingMeta);
        if (providedToken.length < 32 && liveHosts.length > 0) {
          return jsonResponse({ ok: false, error: 'host_token_invalid' }, 403);
        }
        if (providedToken.length >= 32) {
          resolvedTokenHash = await sha256Hex(providedToken);
        }
      }

      const { iceServers, turnConfigured } = await buildIceServers(this.env);
      const pair = new WebSocketPair();
      const [clientSide, serverSide] = Object.values(pair);

      // Close stale/previous host sockets ONLY after hostToken authentication succeeds
      for (const oldHost of this.ctx.getWebSockets('host')) {
        try {
          oldHost.close(1000, 'Replaced by new host session');
        } catch {
          // ignore
        }
      }

      this.ctx.acceptWebSocket(serverSide, ['host', 'host']);
      serverSide.serializeAttachment({
        role: 'host',
        clientId: 'host',
        roomId,
        publicIpHash,
      });

      const now = Date.now();
      const updatedMeta = {
        ...existingMeta,
        roomId,
        publicIpHash,
        lastSeenAt: now,
        ...(resolvedTokenHash ? { hostTokenHash: resolvedTokenHash } : {}),
      };
      await this.ctx.storage.put('host_meta', updatedMeta);
      this.lastPingPersistAt = now;

      await this.registerInLanGroup(publicIpHash, roomId);

      serverSide.send(
        JSON.stringify({
          type: 'host_registered',
          ok: true,
          version: WORKER_VERSION,
          iceServers,
          turnConfigured,
        })
      );

      return new Response(null, { status: 101, webSocket: clientSide });
    }

    // --- Client WebSocket Upgrade ---
    const clientId = crypto.randomUUID().slice(0, 8);
    const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
    const liveHosts = this.getLiveHostSockets(hostMeta);
    const hostOnline = liveHosts.length > 0;

    // Only mint TURN credentials when a live host is online AND caller is within TURN rate limit
    const { iceServers, turnConfigured } =
      hostOnline && this.consumeTurnQuota(publicIpHash)
        ? await buildIceServers(this.env)
        : getStunOnlyIceConfig(this.env);

    const pair = new WebSocketPair();
    const [clientSide, serverSide] = Object.values(pair);

    this.ctx.acceptWebSocket(serverSide, ['client', clientId]);
    serverSide.serializeAttachment({
      role: 'client',
      clientId,
      roomId,
      publicIpHash,
    });

    serverSide.send(
      JSON.stringify({
        type: 'room_status',
        hostOnline,
        clientId,
        iceServers,
        turnConfigured,
        hostLastSeen: hostMeta?.lastSeenAt ?? null,
        wolSupported: Boolean(hostMeta?.macAddresses?.length),
      })
    );

    if (hostOnline) {
      const joinedMessage = JSON.stringify({
        type: 'client_joined',
        fromClientId: clientId,
        clientIpHash: publicIpHash,
      });
      for (const h of liveHosts) {
        try {
          h.send(joinedMessage);
        } catch {
          // ignore
        }
      }
    }

    return new Response(null, { status: 101, webSocket: clientSide });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    const meta = ws.deserializeAttachment() || {
      role: 'client',
      clientId: 'unknown',
      roomId: '',
      publicIpHash: '',
    };

    // Heartbeat ping/pong (with throttled host_meta.lastSeenAt persistence)
    if (data.type === 'ping') {
      if (meta.role === 'host') {
        const now = Date.now();
        if (now - this.lastPingPersistAt >= PING_PERSIST_THROTTLE_MS) {
          try {
            const existingMeta = (await this.ctx.storage.get('host_meta')) || {};
            const storedLastSeen =
              typeof existingMeta.lastSeenAt === 'number' ? existingMeta.lastSeenAt : 0;
            if (now - storedLastSeen >= PING_PERSIST_THROTTLE_MS) {
              await this.ctx.storage.put('host_meta', {
                ...existingMeta,
                roomId: meta.roomId || existingMeta.roomId || '',
                publicIpHash: meta.publicIpHash || existingMeta.publicIpHash || '',
                lastSeenAt: now,
              });
              this.lastPingPersistAt = now;
            } else {
              this.lastPingPersistAt = storedLastSeen;
            }
          } catch {
            // Do not interrupt pong on transient storage error
          }
        }
      }
      ws.send(JSON.stringify({ type: 'pong', ts: data.ts }));
      return;
    }

    if (meta.role === 'client') {
      // Wake-on-LAN request over signaling WebSocket
      if (data.type === 'wol_request') {
        if (!this.consumeWolQuota(meta.publicIpHash)) {
          ws.send(
            JSON.stringify({
              type: 'wol_result',
              ok: false,
              macCount: 0,
              relayedPeers: 0,
              reason: 'rate_limited',
            })
          );
          return;
        }
        const result = await this.relayWakeOnLan(
          meta.roomId,
          {
            macAddresses: data.macAddresses,
            broadcastIp: data.broadcastIp,
          },
          meta.publicIpHash
        );
        ws.send(
          JSON.stringify({
            type: 'wol_result',
            ok: result.ok,
            macCount: result.macCount,
            relayedPeers: result.relayedPeers,
            reason: result.reason,
          })
        );
        return;
      }

      const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
      const hosts = this.getLiveHostSockets(hostMeta);
      if (hosts.length === 0) {
        ws.send(
          JSON.stringify({
            type: 'error',
            message: HOST_OFFLINE_ISO_ERROR,
          })
        );
        return;
      }

      // Always inject untamperable server-side client identity & IP hash
      let forwardData = {
        ...data,
        fromClientId: meta.clientId,
        clientIpHash: meta.publicIpHash,
      };
      // Inject fresh TURN/STUN credentials into every auth_offer (subject to TURN rate limit)
      if (data.type === 'auth_offer') {
        try {
          const iceConfig = this.consumeTurnQuota(meta.publicIpHash)
            ? await buildIceServers(this.env)
            : getStunOnlyIceConfig(this.env);
          if (Array.isArray(iceConfig.iceServers) && iceConfig.iceServers.length > 0) {
            forwardData = {
              ...forwardData,
              iceServers: iceConfig.iceServers,
              turnConfigured: iceConfig.turnConfigured,
            };
          }
        } catch {
          // Keep existing offer payload if TURN credential generation fails transiently
        }
      }

      const payload = JSON.stringify(forwardData);
      for (const h of hosts) {
        try {
          h.send(payload);
        } catch {
          // ignore
        }
      }
    } else {
      // Host metadata registration (MAC addresses, broadcast IP, hostname, version)
      if (data.type === 'host_hello') {
        const now = Date.now();
        const existingMeta = (await this.ctx.storage.get('host_meta')) || {};
        const incomingMacs = sanitizeMacAddresses(data.macAddresses);
        const macAddresses =
          incomingMacs.length > 0 ? incomingMacs : sanitizeMacAddresses(existingMeta.macAddresses);
        const broadcastIp = data.broadcastIp
          ? sanitizeBroadcastIp(data.broadcastIp)
          : sanitizeBroadcastIp(existingMeta.broadcastIp);
        const hostname =
          typeof data.hostname === 'string' && data.hostname.trim()
            ? data.hostname.trim().slice(0, 128)
            : existingMeta.hostname || null;
        const version =
          typeof data.version === 'string' && data.version.trim()
            ? data.version.trim().slice(0, 32)
            : existingMeta.version || null;
        const roomId = meta.roomId || existingMeta.roomId || '';
        const publicIpHash = meta.publicIpHash || existingMeta.publicIpHash || '';

        await this.ctx.storage.put('host_meta', {
          ...existingMeta,
          macAddresses,
          broadcastIp,
          hostname,
          version,
          publicIpHash,
          roomId,
          lastSeenAt: now,
        });
        this.lastPingPersistAt = now;

        await this.registerInLanGroup(publicIpHash, roomId);
        return;
      }

      // Host -> specific client (or all clients if targetClientId omitted)
      const targetId = data.targetClientId;
      const targets = targetId
        ? this.ctx.getWebSockets(targetId)
        : this.ctx.getWebSockets('client');
      for (const c of targets) {
        try {
          c.send(message);
        } catch {
          // ignore
        }
      }
    }
  }

  async webSocketClose(ws) {
    const meta = ws.deserializeAttachment() || {};
    if (meta.role === 'client') {
      for (const h of this.ctx.getWebSockets('host')) {
        try {
          h.send(JSON.stringify({ type: 'client_left', fromClientId: meta.clientId }));
        } catch {
          // ignore
        }
      }
    } else if (meta.role === 'host') {
      try {
        const existingMeta = await this.ctx.storage.get('host_meta');
        if (existingMeta) {
          await this.ctx.storage.put('host_meta', {
            ...existingMeta,
            lastSeenAt: Date.now(),
          });
        }
      } catch {
        // ignore
      }
    }
  }

  async webSocketError(ws, _error) {
    await this.webSocketClose(ws);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS,
      });
    }

    // Route: GET /api/ice?roomId=<id> -> Authenticated STUN + TURN credentials
    if (url.pathname === '/api/ice' && request.method === 'GET') {
      const roomId = (url.searchParams.get('roomId') || '').trim();
      const bearer = extractBearerToken(request);
      if (
        !roomId ||
        !/^[a-zA-Z0-9_-]{3,32}$/.test(roomId) ||
        roomId.startsWith('lan_') ||
        !bearer
      ) {
        return jsonResponse({ ok: false, error: 'authentication_required' }, 403);
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      const ipHash = await computePublicIpHash(request);
      return stub.fetch(`https://internal/internal/auth-ice?roomId=${encodeURIComponent(roomId)}`, {
        method: 'GET',
        headers: {
          Authorization: request.headers.get('Authorization') || '',
          'X-TouchDesk-Room-Id': roomId,
          'X-TouchDesk-Ip-Hash': ipHash,
        },
      });
    }

    // Route: GET /api/presence/:roomId -> Authenticated live host presence & WoL metadata
    const presenceMatch = url.pathname.match(/^\/api\/presence\/([a-zA-Z0-9_-]{3,32})$/);
    if (presenceMatch && request.method === 'GET') {
      const roomId = presenceMatch[1];
      if (roomId.startsWith('lan_')) {
        return jsonResponse({ ok: false, error: 'invalid_room_id' }, 400);
      }
      if (!extractBearerToken(request)) {
        return jsonResponse({ ok: false, error: 'authentication_required' }, 403);
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      const ipHash = await computePublicIpHash(request);
      return stub.fetch(`https://internal/presence?roomId=${encodeURIComponent(roomId)}`, {
        method: 'GET',
        headers: {
          Authorization: request.headers.get('Authorization') || '',
          'X-TouchDesk-Room-Id': roomId,
          'X-TouchDesk-Ip-Hash': ipHash,
        },
      });
    }

    // Route: POST /api/wol/:roomId -> Wake-on-LAN LAN-peer relay
    const wolMatch = url.pathname.match(/^\/api\/wol\/([a-zA-Z0-9_-]{3,32})$/);
    if (wolMatch && request.method === 'POST') {
      const roomId = wolMatch[1];
      if (roomId.startsWith('lan_')) {
        return jsonResponse({ ok: false, error: 'invalid_room_id' }, 400);
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      const ipHash = await computePublicIpHash(request);
      const bodyText = await request.text();
      return stub.fetch(`https://internal/wol?roomId=${encodeURIComponent(roomId)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-TouchDesk-Room-Id': roomId,
          'X-TouchDesk-Ip-Hash': ipHash,
        },
        body: bodyText || '{}',
      });
    }

    // Route: WS /ws/room/<deviceId>?role=host|client
    const wsMatch = url.pathname.match(/^\/ws\/room\/([a-zA-Z0-9_-]{3,32})$/);
    if (wsMatch) {
      const roomId = wsMatch[1];
      if (roomId.startsWith('lan_')) {
        return jsonResponse({ ok: false, error: 'invalid_room_id' }, 400);
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      const ipHash = await computePublicIpHash(request);
      const headers = new Headers(request.headers);
      headers.set('X-TouchDesk-Room-Id', roomId);
      headers.set('X-TouchDesk-Ip-Hash', ipHash);
      return stub.fetch(new Request(request, { headers }));
    }

    // Default: Service info & endpoint directory
    return jsonResponse({
      service: 'rustdesk-touch-signal',
      version: WORKER_VERSION,
      status: 'ok',
      endpoint: '/ws/room/<deviceId>?role=host|client',
      endpoints: {
        ws: '/ws/room/<deviceId>?role=host|client',
        ice: '/api/ice',
        presence: '/api/presence/<deviceId>',
        wol: '/api/wol/<deviceId>',
      },
    });
  },
};
