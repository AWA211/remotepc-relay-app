const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');

const STATIC_ASSETS = {
  '/manifest.json': { file: 'manifest.json', type: 'application/manifest+json; charset=utf-8', cache: 'no-store' },
  '/sw.js': { file: 'sw.js', type: 'application/javascript; charset=utf-8', cache: 'no-store' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml; charset=utf-8', cache: 'public, max-age=3600' }
};

const OFFLINE_HTML = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RemotePC — Ожидание ПК</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0f19;color:#f1f5f9;font-family:system-ui,-apple-system,sans-serif;padding:20px;text-align:center}.card{max-width:380px;background:#1e293b;border:1px solid #334155;border-radius:16px;padding:28px}.btn{margin-top:16px;padding:12px 20px;border:0;border-radius:10px;background:#4f46e5;color:#fff;font-size:15px;font-weight:600;cursor:pointer}</style></head><body><div class="card"><h2>Домашний ПК не подключён</h2><p style="color:#94a3b8;font-size:14px">Убедитесь, что компьютер включён и в программе RemotePC выбран режим «Render Relay».</p><button class="btn" onclick="location.reload()">Проверить снова</button></div></body></html>`;

let cachedIndexHtml = null;
const rooms = new Map();

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (p === '/healthz') {
    return sendJson(res, 200, { ok: true, rooms: rooms.size });
  }

  if (p.startsWith('/r/') && p.length > 3) {
    const room = p.slice(3).replace(/[^a-zA-Z0-9_-]/g, '');
    res.writeHead(302, { Location: '/?room=' + encodeURIComponent(room) });
    res.end();
    return;
  }

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    const roomId = (url.searchParams.get('room') || '').trim();
    const room = roomId ? rooms.get(roomId) : null;
    const html = (room && room.indexHtml) || cachedIndexHtml || OFFLINE_HTML;
    const buf = Buffer.from(html, 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store'
    });
    res.end(buf);
    return;
  }

  if (req.method === 'GET' && STATIC_ASSETS[p]) {
    const meta = STATIC_ASSETS[p];
    const fp = path.join(PUBLIC_DIR, meta.file);
    fs.readFile(fp, (err, data) => {
      if (err) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': meta.type,
        'Content-Length': data.length,
        'Cache-Control': meta.cache
      });
      res.end(data);
    });
    return;
  }

  if (p === '/api/health' && req.method === 'GET') {
    const roomId = (url.searchParams.get('room') || '').trim();
    const room = rooms.get(roomId);
    if (!room || !room.hostWs || room.hostWs.readyState !== WebSocket.OPEN) {
      return sendJson(res, 503, { ok: false, error: 'ПК не подключён к Render Relay' });
    }
    return sendJson(res, 200, { ok: true, relay: true });
  }

  if (p === '/api/auth' && req.method === 'POST') {
    const roomId = (url.searchParams.get('room') || '').trim();
    const room = rooms.get(roomId);
    if (!room || !room.hostWs || room.hostWs.readyState !== WebSocket.OPEN) {
      return sendJson(res, 503, { ok: false, error: 'Домашний ПК сейчас не в сети' });
    }

    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total <= 4096) chunks.push(c);
    });
    req.on('end', () => {
      if (total > 4096) return sendJson(res, 413, { ok: false, error: 'Too large' });
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const reqId = ++room.nextReqId;
      const timer = setTimeout(() => {
        if (room.pendingHttp.has(reqId)) {
          room.pendingHttp.delete(reqId);
          sendJson(res, 504, { ok: false, error: 'Таймаут ответа от домашнего ПК' });
        }
      }, 8000);
      room.pendingHttp.set(reqId, { res, timer });
      try {
        room.hostWs.send(JSON.stringify({ type: 'http_auth', reqId, body: bodyStr }));
      } catch (_) {
        clearTimeout(timer);
        room.pendingHttp.delete(reqId);
        sendJson(res, 502, { ok: false, error: 'Ошибка отправки на ПК' });
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (p === '/relay/host') {
    const roomId = (url.searchParams.get('room') || '').trim();
    const secret = (url.searchParams.get('secret') || '').trim();
    if (!roomId || roomId.length < 6 || !secret || secret.length < 12) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const existing = rooms.get(roomId);
    if (existing && existing.secret !== secret) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      let room = rooms.get(roomId);
      if (!room) {
        room = {
          secret,
          hostWs: ws,
          indexHtml: null,
          clients: new Map(),
          pendingHttp: new Map(),
          nextConnId: 0,
          nextReqId: 0
        };
        rooms.set(roomId, room);
      } else {
        if (room.hostWs && room.hostWs !== ws) {
          try { room.hostWs.close(4000, 'Replaced'); } catch (_) {}
        }
        room.hostWs = ws;
      }

      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });

      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          let msg;
          try { msg = JSON.parse(data.toString('utf8')); } catch (_) { return; }
          if (msg.type === 'register_html' && typeof msg.html === 'string' && msg.html.length > 100) {
            room.indexHtml = msg.html;
            cachedIndexHtml = msg.html;
          } else if (msg.type === 'http_auth_res') {
            const pending = room.pendingHttp.get(msg.reqId);
            if (pending) {
              clearTimeout(pending.timer);
              room.pendingHttp.delete(msg.reqId);
              const bodyBuf = Buffer.from(msg.body || '{}', 'utf8');
              pending.res.writeHead(msg.status || 200, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': bodyBuf.length,
                'Cache-Control': 'no-store'
              });
              pending.res.end(bodyBuf);
            }
          } else if (msg.type === 'ws_close') {
            const c = room.clients.get(msg.connId);
            if (c) {
              room.clients.delete(msg.connId);
              try { c.close(); } catch (_) {}
            }
          }
          return;
        }

        if (!Buffer.isBuffer(data) || data.length < 5) return;
        const connId = data.readUInt32LE(0);
        const isText = data[4] === 1;
        const clientWs = room.clients.get(connId);
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          const payload = data.subarray(5);
          clientWs.send(isText ? payload.toString('utf8') : payload, { binary: !isText });
        }
      });

      ws.on('close', () => {
        if (room.hostWs === ws) {
          room.hostWs = null;
          for (const [, c] of room.clients) {
            try { c.close(1013, 'Host disconnected'); } catch (_) {}
          }
          room.clients.clear();
          for (const [, pHttp] of room.pendingHttp) {
            clearTimeout(pHttp.timer);
            try { sendJson(pHttp.res, 503, { ok: false, error: 'ПК отключился' }); } catch (_) {}
          }
          room.pendingHttp.clear();
        }
      });
    });
    return;
  }

  if (p === '/ws') {
    const roomId = (url.searchParams.get('room') || '').trim();
    const token = (url.searchParams.get('token') || '').trim();
    const room = rooms.get(roomId);
    if (!room || !room.hostWs || room.hostWs.readyState !== WebSocket.OPEN) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const connId = ++room.nextConnId;
      room.clients.set(connId, ws);

      try {
        room.hostWs.send(JSON.stringify({ type: 'ws_open', connId, token }));
      } catch (_) {
        room.clients.delete(connId);
        ws.close();
        return;
      }

      ws.on('message', (data, isBinary) => {
        if (!room.hostWs || room.hostWs.readyState !== WebSocket.OPEN) return;
        const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const env = Buffer.allocUnsafe(5 + payload.length);
        env.writeUInt32LE(connId, 0);
        env[4] = isBinary ? 0 : 1;
        payload.copy(env, 5);
        try {
          room.hostWs.send(env, { binary: true });
        } catch (_) {}
      });

      ws.on('close', () => {
        room.clients.delete(connId);
        if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
          try {
            room.hostWs.send(JSON.stringify({ type: 'ws_close', connId }));
          } catch (_) {}
        }
      });
    });
    return;
  }

  socket.destroy();
});

setInterval(() => {
  for (const [, room] of rooms) {
    const ws = room.hostWs;
    if (!ws) continue;
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch (_) {}
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
}, 25000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`remotepc-relay listening on ${PORT}`);
});
