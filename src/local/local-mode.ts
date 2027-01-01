/**
 * Running on the cafe's own computer.
 *
 * In the cloud the site comes from Vercel and this process only answers the
 * API. On the cafe computer one process does both, so tablets open a single
 * address and nothing depends on the internet. Everything here switches on only
 * when SITE_DIR is set (see deploy/), so the cloud deployment is unaffected.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { getConnectionToken } from '@nestjs/mongoose';
import type { NextFunction, Request, Response } from 'express';
import type { HelmetOptions } from 'helmet';
import type { Connection } from 'mongoose';

/** Paths that belong to the server and must never fall back to the site. */
const SERVER_PATHS =
  /^\/(api|docs|docs-json|docs-yaml|socket\.io|healthz)(\/|$)/;

export function siteDir(): string | null {
  const dir = process.env.SITE_DIR?.trim();
  return dir ? resolve(dir) : null;
}

/**
 * Helmet's defaults assume HTTPS: they tell the browser to upgrade every
 * request to https, which on http://192.168.x.x leaves a blank page.
 */
export function helmetOptions(): HelmetOptions | undefined {
  if (!siteDir()) return undefined;
  return {
    contentSecurityPolicy: {
      directives: {
        connectSrc: ["'self'", 'ws:', 'wss:'],
        upgradeInsecureRequests: null,
      },
    },
    strictTransportSecurity: false,
    crossOriginOpenerPolicy: false,
    originAgentCluster: false,
  };
}

type Warning = { code: string; [key: string]: unknown };

/** Warnings left by deploy/tools/host.js: old backup, changed address, full disk. */
function readWarnings(): Warning[] {
  const file = process.env.LOCAL_HEALTH_FILE;
  if (!file) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      warnings?: Warning[];
    };
    return Array.isArray(parsed.warnings) ? parsed.warnings : [];
  } catch {
    return [];
  }
}

/** Serve the built site and a health check. Call before app.listen(). */
export function setupLocalMode(app: NestExpressApplication): void {
  const dir = siteDir();
  if (!dir) return;

  const index = join(dir, 'index.html');
  if (!existsSync(index)) {
    throw new Error(`SITE_DIR has no index.html: ${dir}`);
  }

  const db = app.get<Connection>(getConnectionToken());

  app.use('/healthz', (_req: Request, res: Response) => {
    const dbUp = Number(db.readyState) === 1;
    res
      .status(dbUp ? 200 : 503)
      .set('Cache-Control', 'no-store')
      .json({
        ok: dbUp,
        db: dbUp ? 'up' : 'down',
        version: process.env.APP_VERSION ?? null,
        warnings: readWarnings(),
      });
  });

  app.useStaticAssets(dir, {
    index: false,
    setHeaders: (res: Response, path: string) => {
      // Vite puts a content hash into every name under /assets.
      const hashed = /[\\/]assets[\\/]/.test(path);
      res.setHeader(
        'Cache-Control',
        hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
    },
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const isPage =
      (req.method === 'GET' || req.method === 'HEAD') &&
      !SERVER_PATHS.test(req.path) &&
      // A missing script must stay a 404: index.html in its place fails oddly.
      !/\.[a-z0-9]+$/i.test(req.path);
    if (!isPage) {
      next();
      return;
    }
    res.set('Cache-Control', 'no-cache');
    res.sendFile('index.html', { root: dir });
  });
}
