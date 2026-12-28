import express, { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { generateHandover } from './engine';
import { logger } from './logger';
import { ValidationError } from './types';
import { validateHandoverRequest } from './validation';

function resolveProjectFile(...segments: string[]): string {
  const candidates = [
    path.resolve(__dirname, '..', ...segments),
    path.resolve(__dirname, '..', '..', ...segments),
    path.resolve(process.cwd(), ...segments),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

export function createApp(): express.Express {
  const app = express();

  app.disable('x-powered-by');

  // Permissive CORS for API inspection and external evaluator calls
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Simulate-Failure');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  // Malformed JSON syntax error handler -> 400
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      logger.warn({
        event: 'handover_malformed_json',
        path: req.path,
        status: 400,
        error: err.message,
      });
      res.status(400).json({
        error: 'Malformed JSON payload',
        details: [err.message],
      });
      return;
    }
    next(err);
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({
      ok: true,
      service: 'vouch-night-handover',
      version: '1.0.0',
    });
  });

  app.get('/api/sample', (_req: Request, res: Response) => {
    try {
      const eventsPath = resolveProjectFile('data', 'events.json');
      const prosePath = resolveProjectFile('data', 'night-logs.md');
      const rawEventsJson = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
      const proseText = fs.readFileSync(prosePath, 'utf8');
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        hotel: rawEventsJson.hotel,
        events: rawEventsJson.events,
        proseText,
        suggestedDates: ['2026-05-29', '2026-05-30'],
      });
    } catch (err) {
      logger.error({
        event: 'sample_load_failed',
        status: 500,
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json({
        error: 'Failed to load sample dataset',
      });
    }
  });

  app.post('/handover', (req: Request, res: Response) => {
    const startMs = Date.now();
    res.setHeader('Cache-Control', 'no-store');

    try {
      const { request, offsetMinutes, cutoffMs, cutoffIso } = validateHandoverRequest(req.body);

      // Optional controlled failure trigger for testing error-state handling
      if (
        req.headers['x-simulate-failure'] === '1' ||
        req.query.simulateFailure === '1'
      ) {
        throw new Error('Simulated handover generation failure');
      }

      const result = generateHandover(request, offsetMinutes, cutoffMs);
      const durationMs = Date.now() - startMs;

      logger.info({
        event: 'handover_generated',
        hotelId: request.hotel.id,
        morningDate: request.morningDate,
        timezone: request.hotel.timezone,
        cutoffIso,
        inputEvents: request.events.length,
        hasProse: request.proseText.trim().length > 0,
        itemCount: result.items.length,
        sourceCount: Object.keys(result.sources).length,
        warningCount: result.warnings.length,
        status: 200,
        durationMs,
      });

      res.status(200).json(result);
    } catch (err) {
      const durationMs = Date.now() - startMs;

      if (err instanceof ValidationError) {
        logger.warn({
          event: 'handover_validation_error',
          status: err.statusCode,
          durationMs,
          details: err.details,
        });
        res.status(err.statusCode).json({
          error: err.message,
          details: err.details,
        });
        return;
      }

      logger.error({
        event: 'handover_generation_failed',
        status: 500,
        durationMs,
        error: err instanceof Error ? err.message : String(err),
      });

      res.status(500).json({
        error: 'Handover generation failed',
        message: 'Could not produce a verified handover. Please retry or inspect logs.',
      });
    }
  });

  // Serve browser view statically
  const publicDir = resolveProjectFile('public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
    app.get('/', (_req: Request, res: Response) => {
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  }

  return app;
}
