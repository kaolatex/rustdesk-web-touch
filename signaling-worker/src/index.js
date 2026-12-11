/**
 * RustDesk Touch — Lightweight WebRTC Signaling Relay (Cloudflare Workers + Durable Objects)
 * Pairs a Windows Host Agent and Web Client by 9-digit Device ID without any Tunnel.
 */

export class RoomHub {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      const hosts = this.ctx.getWebSockets('host');
      const clients = this.ctx.getWebSockets('client');
      return new Response(
        JSON.stringify({
          ok: true,
          hostOnline: hosts.length > 0,
          clients: clients.length,
        }),
        {
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
        }
      );
    }

    const role = url.searchParams.get('role') === 'host' ? 'host' : 'client';
    const pair = new WebSocketPair();
    const [clientSide, serverSide] = Object.values(pair);

    // If a new host registers for this room, close stale host sockets
    if (role === 'host') {
      for (const oldHost of this.ctx.getWebSockets('host')) {
        try {
          oldHost.close(1000, 'Replaced by new host session');
        } catch {
          // ignore
        }
      }
    }

    const clientId = role === 'client' ? crypto.randomUUID().slice(0, 8) : 'host';
    this.ctx.acceptWebSocket(serverSide, [role, clientId]);
    serverSide.serializeAttachment({ role, clientId });

    // Notify client immediately whether host is online
    if (role === 'client') {
      const hostOnline = this.ctx.getWebSockets('host').length > 0;
      serverSide.send(JSON.stringify({ type: 'room_status', hostOnline, clientId }));
    } else {
      serverSide.send(JSON.stringify({ type: 'host_registered', ok: true }));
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

    if (data.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', ts: data.ts }));
      return;
    }

    const meta = ws.deserializeAttachment() || { role: 'client', clientId: 'unknown' };

    if (meta.role === 'client') {
      const hosts = this.ctx.getWebSockets('host');
      if (hosts.length === 0) {
        ws.send(
          JSON.stringify({
            type: 'error',
            message: 'เครื่องปลายทางยังไม่ออนไลน์ (กรุณาเปิด Host Agent บนเครื่องเป้าหมาย)',
          })
        );
        return;
      }
      const payload = JSON.stringify({ ...data, fromClientId: meta.clientId });
      for (const h of hosts) {
        try {
          h.send(payload);
        } catch {
          // ignore
        }
      }
    } else {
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
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        },
      });
    }

    // Route: /ws/room/<9-digit-id>?role=host|client
    const match = url.pathname.match(/^\/ws\/room\/([a-zA-Z0-9_-]{3,32})$/);
    if (match) {
      const roomId = match[1];
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      return stub.fetch(request);
    }

    return new Response(
      JSON.stringify({
        service: 'rustdesk-touch-signal',
        status: 'ok',
        endpoint: '/ws/room/<deviceId>?role=host|client',
      }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
      }
    );
  },
};
