import 'reflect-metadata';
import { Logger, RequestMethod } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { existsSync } from 'fs';
import { join } from 'path';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { config } from './config';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, bufferLogs: true });
  app.useLogger(new Logger());
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.useBodyParser('json', { limit: '8mb' });   // room for a 5 MB base64 image on the public API
  // Everything is under /api except the parents' score card page, /s/<code>
  app.setGlobalPrefix('api', { exclude: [{ path: 's/:token', method: RequestMethod.GET }] });
  app.enableShutdownHooks();

  // Security headers
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });

  // Dashboard (built React app) — served for every non-API route
  const web = join(__dirname, '..', 'public');
  if (existsSync(web)) {
    // Built files have a content hash in their name, so browsers may keep them for a year; index.html is
    // always re-checked, so a redeploy shows up on the next page load.
    app.useStaticAssets(web, {
      index: false,
      setHeaders: (res: Response, path: string) => {
        res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/s/')) return next();
      if (req.path.startsWith('/assets/')) return res.status(404).end();   // an old file after a redeploy: don't answer with the page
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(join(web, 'index.html'));
    });
  }

  // On redeploy, never hang on shutdown: stop within 10 s even if a request or query is stuck
  process.once('SIGTERM', () => setTimeout(() => process.exit(0), 10_000).unref());

  await app.listen(config.port, '0.0.0.0');
  Logger.log(`GCM Notified listening on :${config.port} (${config.publicUrl})`, 'Bootstrap');
}
bootstrap();
