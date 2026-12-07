import express from 'express';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BROADCASTERS, type Broadcaster } from './src/broadcasters.ts';
import { APP_BASE_PATH } from './basePath.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const STATUS_CACHE_TTL_MS = 5000;
const DATA_DIR = path.resolve(__dirname, 'data');
const BROADCASTERS_FILE = path.join(DATA_DIR, 'broadcasters.json');

interface NodeStatus {
  main: boolean;
  backup: boolean;
  online: boolean;
}

interface StatusCache {
  checkedAt: number;
  broadcasters: Record<string, NodeStatus>;
}

let statusCache: StatusCache | null = null;
let cachedBroadcasters: Broadcaster[] | null = null;

async function loadBroadcasters(): Promise<Broadcaster[]> {
  if (cachedBroadcasters) return cachedBroadcasters;

  try {
    const raw = await fs.readFile(BROADCASTERS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      cachedBroadcasters = parsed;
      return parsed;
    }
  } catch {
    // File does not exist yet or is invalid; initialize with defaults
  }

  await saveBroadcasters(DEFAULT_BROADCASTERS);
  return DEFAULT_BROADCASTERS;
}

async function saveBroadcasters(list: Broadcaster[]): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(BROADCASTERS_FILE, JSON.stringify(list, null, 2), 'utf8');
  cachedBroadcasters = list;
  statusCache = null;
}

function validateStreamUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.startsWith('169.254.')
  ) {
    return null;
  }

  return parsed.toString();
}

function slugifyId(name: string, existing: Broadcaster[]): string {
  const turkishMap: Record<string, string> = {
    ç: 'c',
    ğ: 'g',
    ı: 'i',
    ö: 'o',
    ş: 's',
    ü: 'u',
  };
  const base =
    name
      .toLowerCase()
      .replace(/[çğıöşü]/g, (ch) => turkishMap[ch] || ch)
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'yayinci';

  let candidate = base;
  let counter = 2;
  const existingIds = new Set(existing.map((b) => b.id));
  while (existingIds.has(candidate)) {
    candidate = `${base}-${counter++}`;
  }
  return candidate;
}

async function checkPlaylistOnline(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(2500),
      headers: { 'Cache-Control': 'no-cache' },
    });
    if (!res.ok) return false;
    const text = await res.text();
    return text.includes('#EXTM3U');
  } catch {
    return false;
  }
}

async function getBroadcasterStatuses(forceRefresh = false): Promise<StatusCache> {
  const now = Date.now();
  if (!forceRefresh && statusCache && now - statusCache.checkedAt < STATUS_CACHE_TTL_MS) {
    return statusCache;
  }

  const broadcasters = await loadBroadcasters();

  const entries = await Promise.all(
    broadcasters.map(async (broadcaster) => {
      const mainOnline = await checkPlaylistOnline(broadcaster.streams.MAIN);
      const backupOnline =
        broadcaster.streams.BACKUP === broadcaster.streams.MAIN
          ? mainOnline
          : await checkPlaylistOnline(broadcaster.streams.BACKUP);

      return [
        broadcaster.id,
        {
          main: mainOnline,
          backup: backupOnline,
          online: mainOnline || backupOnline,
        },
      ] as const;
    })
  );

  statusCache = {
    checkedAt: Date.now(),
    broadcasters: Object.fromEntries(entries),
  };

  return statusCache;
}

function getStreamBaseUrl(playlistUrl: string): URL {
  const parsed = new URL(playlistUrl);
  const lastSlash = parsed.pathname.lastIndexOf('/');
  parsed.pathname = parsed.pathname.slice(0, lastSlash + 1);
  parsed.search = '';
  parsed.hash = '';
  return parsed;
}

async function startServer() {
  await loadBroadcasters();
  const app = express();
  app.use(express.json());

  // Traefik keeps the /radyo7 prefix. Rewrite it so /api and /assets match
  // the routes below whether or not the proxy strips the prefix.
  app.use((req, _res, next) => {
    const url = req.url || '/';
    if (url === APP_BASE_PATH || url.startsWith(`${APP_BASE_PATH}/`) || url.startsWith(`${APP_BASE_PATH}?`)) {
      const stripped = url.slice(APP_BASE_PATH.length);
      req.url = stripped.length > 0 ? stripped : '/';
    }
    next();
  });

  app.get('/api/broadcasters', async (_req, res) => {
    try {
      const broadcasters = await loadBroadcasters();
      res.setHeader('Cache-Control', 'no-store');
      res.json({ broadcasters });
    } catch {
      res.status(500).json({ error: 'Yayıncılar yüklenemedi.' });
    }
  });

  app.post('/api/broadcasters', async (req, res) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const rawMain = typeof req.body?.mainUrl === 'string' ? req.body.mainUrl : '';
      const rawBackup = typeof req.body?.backupUrl === 'string' ? req.body.backupUrl : '';

      if (!name || name.length > 60) {
        res.status(400).json({ error: 'Geçerli bir yayıncı adı girin (en fazla 60 karakter).' });
        return;
      }

      const mainUrl = validateStreamUrl(rawMain);
      if (!mainUrl) {
        res.status(400).json({ error: 'Geçerli bir Primary (Ana) stream URL girin (http:// veya https://).' });
        return;
      }

      let backupUrl = mainUrl;
      if (rawBackup.trim()) {
        const validatedBackup = validateStreamUrl(rawBackup);
        if (!validatedBackup) {
          res.status(400).json({ error: 'Geçerli bir Secondary (Yedek) stream URL girin (http:// veya https://).' });
          return;
        }
        backupUrl = validatedBackup;
      }

      const current = await loadBroadcasters();
      const newBroadcaster: Broadcaster = {
        id: slugifyId(name, current),
        name,
        streams: {
          MAIN: mainUrl,
          BACKUP: backupUrl,
        },
      };

      const updated = [...current, newBroadcaster];
      await saveBroadcasters(updated);

      res.status(201).json({ broadcaster: newBroadcaster, broadcasters: updated });
    } catch {
      res.status(500).json({ error: 'Yayıncı eklenirken bir hata oluştu.' });
    }
  });

  app.delete('/api/broadcasters/:id', async (req, res) => {
    try {
      const { id } = req.params;
      const current = await loadBroadcasters();
      const exists = current.some((b) => b.id === id);
      if (!exists) {
        res.status(404).json({ error: 'Yayıncı bulunamadı.' });
        return;
      }

      const updated = current.filter((b) => b.id !== id);
      await saveBroadcasters(updated);
      res.json({ broadcasters: updated });
    } catch {
      res.status(500).json({ error: 'Yayıncı silinirken bir hata oluştu.' });
    }
  });

  app.get('/api/status', async (req, res) => {
    try {
      const force = req.query.refresh === '1';
      const data = await getBroadcasterStatuses(force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch {
      res.status(500).json({ error: 'Status check failed' });
    }
  });

  app.get('/api/stream/:broadcasterId/:node/*', async (req, res) => {
    const { broadcasterId, node } = req.params;
    const rawSubPath = (req.params as Record<string, string>)[0] || '';

    const broadcasters = await loadBroadcasters();
    const broadcaster = broadcasters.find((b) => b.id === broadcasterId);
    if (!broadcaster) {
      res.status(404).send('Unknown broadcaster');
      return;
    }

    const normalizedNode = node.toUpperCase();
    if (normalizedNode !== 'MAIN' && normalizedNode !== 'BACKUP') {
      res.status(400).send('Invalid node');
      return;
    }

    if (
      !rawSubPath ||
      rawSubPath.includes('..') ||
      rawSubPath.includes('\\') ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawSubPath) ||
      rawSubPath.startsWith('//')
    ) {
      res.status(400).send('Invalid stream path');
      return;
    }

    const upstreamPlaylist = broadcaster.streams[normalizedNode];
    const baseUrl = getStreamBaseUrl(upstreamPlaylist);

    let targetUrl: URL;
    try {
      targetUrl = new URL(rawSubPath, baseUrl);
    } catch {
      res.status(400).send('Invalid stream target');
      return;
    }

    if (
      targetUrl.origin !== baseUrl.origin ||
      !targetUrl.pathname.startsWith(baseUrl.pathname)
    ) {
      res.status(403).send('Forbidden stream path');
      return;
    }

    const queryIdx = req.originalUrl.indexOf('?');
    if (queryIdx !== -1) {
      targetUrl.search = req.originalUrl.slice(queryIdx);
    }

    const client = targetUrl.protocol === 'https:' ? https : http;
    const upstreamReq = client.get(
      targetUrl.toString(),
      {
        timeout: 8000,
        headers: {
          'User-Agent': 'Radyo7-Broadcast-Proxy/1.0',
          Accept: '*/*',
        },
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode || 502;
        const contentType =
          upstreamRes.headers['content-type'] ||
          (rawSubPath.endsWith('.m3u8')
            ? 'application/vnd.apple.mpegurl'
            : rawSubPath.endsWith('.mp3')
              ? 'audio/mpeg'
              : 'application/octet-stream');

        res.status(statusCode);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

        if (statusCode >= 400) {
          upstreamRes.resume();
          res.end();
          return;
        }

        if (rawSubPath.endsWith('.m3u8')) {
          const chunks: Buffer[] = [];
          upstreamRes.on('data', (chunk: Buffer) => chunks.push(chunk));
          upstreamRes.on('end', () => {
            if (res.writableEnded) return;
            const text = Buffer.concat(chunks).toString('utf8');
            const basePrefix = baseUrl.toString();
            const rewritten = text
              .split('\n')
              .map((line) => {
                const trimmed = line.trim();
                if (trimmed.startsWith(basePrefix)) {
                  return trimmed.slice(basePrefix.length);
                }
                return line;
              })
              .join('\n');
            res.send(rewritten);
          });
          return;
        }

        if (upstreamRes.headers['content-length']) {
          res.setHeader('Content-Length', upstreamRes.headers['content-length']);
        }
        upstreamRes.pipe(res);
      }
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream timeout'));
    });

    upstreamReq.on('error', () => {
      if (!res.headersSent) {
        res.status(502).send('Upstream stream unavailable');
      } else {
        res.end();
      }
    });

    res.on('close', () => {
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
    });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Radyo 7 server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
