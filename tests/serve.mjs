// The smoke tests serve only the exported files, on loopback, with no application backend.
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { extname } from 'node:path';

const root = new URL('../apps/client/dist/web/', import.meta.url);
const files = new Set(await readdir(root, { recursive: true }));
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
};
createServer(async (request, response) => {
  const file = request.url === '/' ? 'index.html' : request.url?.slice(1);
  if (!file || !files.has(file) || !types[extname(file)] || request.method !== 'GET') {
    response.writeHead(404).end();
    return;
  }
  try {
    const bytes = await readFile(new URL(file, root));
    response
      .writeHead(200, { 'Content-Type': types[extname(file)], 'Cache-Control': 'no-store' })
      .end(bytes);
  } catch {
    response.writeHead(500).end();
  }
}).listen(Number(process.env.DEMO_PORT ?? 4173), '127.0.0.1');
