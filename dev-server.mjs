// Chạy frontend ở máy local: phục vụ file tĩnh + proxy /api, /auth sang backend
// (giống rewrites trong vercel.json). Dùng: node dev-server.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT || 5173);
const BACKEND = process.env.BACKEND_URL || 'http://localhost:3000';
const root = path.dirname(fileURLToPath(import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/') || req.url.startsWith('/auth/')) {
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : req;
    const r = await fetch(BACKEND + req.url, {
      method: req.method, headers: { cookie: req.headers.cookie || '' }, body, duplex: 'half', redirect: 'manual',
    }).catch(() => null);
    if (!r) return res.writeHead(502).end('Backend không chạy tại ' + BACKEND);
    const headers = Object.fromEntries([...r.headers].filter(([k]) => !['content-encoding', 'content-length', 'set-cookie'].includes(k)));
    const cookies = r.headers.getSetCookie();
    if (cookies.length) headers['set-cookie'] = cookies;
    res.writeHead(r.status, headers).end(Buffer.from(await r.arrayBuffer()));
    return;
  }
  const file = path.join(root, path.normalize(req.url.split('?')[0]).replace(/^(\.\.[/\\])+/, ''));
  const target = file === root || file.endsWith(path.sep) ? path.join(root, 'index.html') : file;
  try {
    res.writeHead(200, { 'Content-Type': types[path.extname(target)] || 'application/octet-stream' }).end(await fs.readFile(target));
  } catch {
    res.writeHead(404).end('Not found');
  }
}).listen(PORT, () => console.log(`Frontend: http://localhost:${PORT}  (proxy -> ${BACKEND})`));
