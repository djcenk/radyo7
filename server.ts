import express from 'express';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROADCASTERS } from './src/broadcasters.ts';
import { APP_BASE_PATH } from './basePath.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const STATUS_CACHE_TTL_MS = 5000;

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

  const entries = await Promise.all(
    BROADCASTERS.map(async (broadcaster) => {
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
  const app = express();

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

  app.get('/api/stream/:broadcasterId/:node/*', (req, res) => {
    const { broadcasterId, node } = req.params;
    const rawSubPath = (req.params as Record<string, string>)[0] || '';

    const broadcaster = BROADCASTERS.find((b) => b.id === broadcasterId);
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
