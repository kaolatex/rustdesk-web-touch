/**
 * TouchDesk v1.2.1 — Global WebRTC Signaling, Dynamic TURN Relay, Presence & Wake-on-LAN Worker
 * Cloudflare Workers + Durable Objects (Hibernation WebSocket API)
 *
 * Endpoints:
 *   GET  /                                  -> Service status & endpoint directory
 *   GET  /api/ice                           -> Dynamic STUN + Cloudflare Calls / Custom TURN credentials
 *   GET  /api/presence/<deviceId>           -> Live host online state, lastSeenAt, hostname & WoL capability
 *   POST /api/wol/<deviceId>                -> Relay Wake-on-LAN Magic Packet via online same-LAN peer host
 *   WS   /ws/room/<deviceId>?role=host|client -> Signaling room with ICE injection & heartbeat presence
 */

const WORKER_VERSION = '1.2.2';

const BASE_STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

const HOST_OFFLINE_ISO_ERROR =
  'ไม่พบเครื่องปลายทางในระบบ โปรแกรม TouchDesk Host บนเครื่องปลายทางอาจยังไม่เปิดทำงานหรือไม่ได้เชื่อมต่ออินเทอร์เน็ต กรุณาเปิดโปรแกรม TouchDesk Host บนเครื่องเป้าหมายหรือใช้ฟังก์ชันปลุกเครื่องผ่านเครือข่ายแล้วลองใหม่อีกครั้ง';

const PING_PERSIST_THROTTLE_MS = 30_000;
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

async function computePublicIpHash(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const data = new TextEncoder().encode(ip);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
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
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(trimmed)) {
    const parts = trimmed.split('.').map(Number);
    if (parts.every((n) => n >= 0 && n <= 255)) {
      return trimmed;
    }
  }
  return '255.255.255.255';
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
        body: JSON.stringify({ ttl: 86400 }),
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
      const hosts = this.ctx.getWebSockets('host');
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

    // Extract roomId & publicIpHash for room-scoped requests
    const wsMatch = pathname.match(/^\/ws\/room\/([a-zA-Z0-9_-]{3,32})$/);
    const roomId =
      request.headers.get('X-TouchDesk-Room-Id') ||
      url.searchParams.get('roomId') ||
      (wsMatch ? wsMatch[1] : '');
    const publicIpHash =
      request.headers.get('X-TouchDesk-Ip-Hash') || (await computePublicIpHash(request));

    // --- Device Presence Endpoint (/presence) ---
    if (pathname === '/presence') {
      const hosts = this.ctx.getWebSockets('host');
      const clients = this.ctx.getWebSockets('client');
      const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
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

    // --- Non-WebSocket fallback status check ---
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      const hosts = this.ctx.getWebSockets('host');
      const clients = this.ctx.getWebSockets('client');
      const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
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
    const { iceServers, turnConfigured } = await buildIceServers(this.env);

    const pair = new WebSocketPair();
    const [clientSide, serverSide] = Object.values(pair);

    if (role === 'host') {
      // Close stale host sockets for this room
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
      const existingMeta = (await this.ctx.storage.get('host_meta')) || {};
      const updatedMeta = {
        ...existingMeta,
        roomId,
        publicIpHash,
        lastSeenAt: now,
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
    } else {
      const clientId = crypto.randomUUID().slice(0, 8);
      this.ctx.acceptWebSocket(serverSide, ['client', clientId]);
      serverSide.serializeAttachment({
        role: 'client',
        clientId,
        roomId,
        publicIpHash,
      });

      const hostMeta = (await this.ctx.storage.get('host_meta')) || null;
      const hostOnline = this.ctx.getWebSockets('host').length > 0;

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
          this.lastPingPersistAt = now;
          try {
            const existingMeta = (await this.ctx.storage.get('host_meta')) || {};
            if (now - (existingMeta.lastSeenAt || 0) >= PING_PERSIST_THROTTLE_MS) {
              await this.ctx.storage.put('host_meta', {
                ...existingMeta,
                roomId: meta.roomId || existingMeta.roomId || '',
                publicIpHash: meta.publicIpHash || existingMeta.publicIpHash || '',
                lastSeenAt: now,
              });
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

      const hosts = this.ctx.getWebSockets('host');
      if (hosts.length === 0) {
        ws.send(
          JSON.stringify({
            type: 'error',
            message: HOST_OFFLINE_ISO_ERROR,
          })
        );
        return;
      }

      let forwardData = { ...data, fromClientId: meta.clientId };
      // Inject fresh TURN/STUN credentials into every auth_offer so long-running
      // unattended hosts never suffer from 24-hour TURN token expiration.
      if (data.type === 'auth_offer') {
        try {
          const { iceServers, turnConfigured } = await buildIceServers(this.env);
          if (Array.isArray(iceServers) && iceServers.length > 0) {
            forwardData = { ...forwardData, iceServers, turnConfigured };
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

    // Route: GET /api/ice -> Dynamic STUN + TURN credentials
    if (url.pathname === '/api/ice' && request.method === 'GET') {
      const { iceServers, turnConfigured, provider } = await buildIceServers(env);
      return jsonResponse({
        ok: true,
        version: WORKER_VERSION,
        turnConfigured,
        provider,
        iceServers,
      });
    }

    // Route: GET /api/presence/:roomId -> Live host presence & WoL metadata
    const presenceMatch = url.pathname.match(/^\/api\/presence\/([a-zA-Z0-9_-]{3,32})$/);
    if (presenceMatch && request.method === 'GET') {
      const roomId = presenceMatch[1];
      if (roomId.startsWith('lan_')) {
        return jsonResponse({ ok: false, error: 'invalid_room_id' }, 400);
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      const ipHash = await computePublicIpHash(request);
      return stub.fetch(`https://internal/presence?roomId=${encodeURIComponent(roomId)}`, {
        method: 'GET',
        headers: {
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
