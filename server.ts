import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import type { EvalMode } from './evalTypes.ts';
import { LiveModelRegistry } from './liveModelConfig.ts';
import { GeminiClientProvider } from './server/GeminiClientProvider.ts';
import {
  ImageAnalyzerService,
  type AskImagePayload,
} from './server/ImageAnalyzerService.ts';
import { LiveSessionBridge } from './server/LiveSessionBridge.ts';
import { VoiceEvalService } from './server/VoiceEvalService.ts';

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  // API: Analyze a single uploaded image
  app.post('/api/gemini/analyze-image', async (req, res) => {
    try {
      const { mimeType, base64 } = req.body as {
        mimeType?: string;
        base64?: string;
      };
      if (!mimeType || !base64) {
        res.status(400).json({ error: 'mimeType and base64 are required.' });
        return;
      }
      const client = GeminiClientProvider.getClient();
      const analyzer = new ImageAnalyzerService(client);
      const text = await analyzer.analyzeImage(mimeType, base64);
      res.json({ text });
    } catch (err) {
      console.error('Error in /api/gemini/analyze-image:', err);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to analyze image.',
      });
    }
  });

  // API: Multimodal Q&A over uploaded images
  app.post('/api/gemini/ask-images', async (req, res) => {
    try {
      const { prompt, images } = req.body as {
        prompt?: string;
        images?: AskImagePayload[];
      };
      if (!prompt || !Array.isArray(images) || images.length === 0) {
        res.status(400).json({ error: 'prompt and images are required.' });
        return;
      }
      const client = GeminiClientProvider.getClient();
      const analyzer = new ImageAnalyzerService(client);
      const text = await analyzer.askAboutImages(prompt, images);
      res.json({ text });
    } catch (err) {
      console.error('Error in /api/gemini/ask-images:', err);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to answer question.',
      });
    }
  });

  // API: Evaluate whether a spoken response indicates a context update or photo switch
  app.post('/api/gemini/context-action', async (req, res) => {
    try {
      const { modelText, currentImage, availableFileNames } = req.body as {
        modelText?: string;
        currentImage?: { fileName: string; context: string };
        availableFileNames?: string[];
      };
      if (!modelText || !currentImage || !Array.isArray(availableFileNames)) {
        res.status(400).json({
          error: 'modelText, currentImage, and availableFileNames are required.',
        });
        return;
      }
      const client = GeminiClientProvider.getClient();
      const analyzer = new ImageAnalyzerService(client);
      const result = await analyzer.evaluateContextAction(
        modelText,
        currentImage,
        availableFileNames
      );
      res.json(result);
    } catch (err) {
      console.error('Error in /api/gemini/context-action:', err);
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Failed to evaluate context action.',
      });
    }
  });

  // API: Initialize a stepped evaluation session (short HTTP call, avoids proxy timeouts)
  app.post('/api/eval/start', async (req, res) => {
    try {
      const { mode = 'all', model = LiveModelRegistry.getDefaultModel() } =
        (req.body || {}) as {
          mode?: EvalMode;
          model?: string;
        };
      const client = GeminiClientProvider.getClient();
      const runner = new VoiceEvalService(client, model);
      const sessionInfo = await runner.startSession(mode, model);
      res.json(sessionInfo);
    } catch (err) {
      console.error('Error in /api/eval/start:', err);
      res.status(500).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // API: Execute a single question step via short SSE stream
  app.post('/api/eval/step', async (req, res) => {
    const { evalId, index } = (req.body || {}) as {
      evalId?: string;
      index?: number;
    };
    if (!evalId || typeof index !== 'number') {
      res.status(400).json({ error: 'evalId and numeric index are required.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const sendEvent = (event: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };

    try {
      const client = GeminiClientProvider.getClient();
      const runner = new VoiceEvalService(client);
      const result = await runner.runStep(evalId, index, {
        onStatusUpdate: (status) => sendEvent({ type: 'status', status }),
        onQuestionStart: (question, qIndex, total) =>
          sendEvent({
            type: 'questionStart',
            question,
            index: qIndex,
            total,
          }),
        onTranscriptChunk: (chunk, ttftMs) =>
          sendEvent({ type: 'transcriptChunk', chunk, ttftMs }),
        onQuestionComplete: (questionResult) =>
          sendEvent({ type: 'questionComplete', result: questionResult }),
      });
      sendEvent({ type: 'stepComplete', result });
    } catch (err) {
      console.error('Error in /api/eval/step:', err);
      sendEvent({
        type: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // API: Close and clean up a stepped evaluation session
  app.post('/api/eval/finish', (req, res) => {
    const { evalId } = (req.body || {}) as { evalId?: string };
    if (evalId) {
      try {
        const client = GeminiClientProvider.getClient();
        const runner = new VoiceEvalService(client);
        runner.finishSession(evalId);
      } catch {
        // Ignore cleanup errors
      }
    }
    res.json({ ok: true });
  });

  // API: Stream Voice AI Evaluation Suite execution via SSE
  app.post('/api/eval/run', async (req, res) => {
    const { mode = 'all', model = LiveModelRegistry.getDefaultModel() } =
      (req.body || {}) as {
        mode?: EvalMode;
        model?: string;
      };

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const sendEvent = (event: Record<string, unknown>) => {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };

    let runner: VoiceEvalService | null = null;
    res.on('close', () => {
      if (!res.writableEnded) {
        runner?.abort();
      }
    });

    try {
      const client = GeminiClientProvider.getClient();
      runner = new VoiceEvalService(client, model);
      const results = await runner.run(
        {
          onStatusUpdate: (status) => sendEvent({ type: 'status', status }),
          onQuestionStart: (question, index, total) =>
            sendEvent({ type: 'questionStart', question, index, total }),
          onTranscriptChunk: (chunk, ttftMs) =>
            sendEvent({ type: 'transcriptChunk', chunk, ttftMs }),
          onQuestionComplete: (result) =>
            sendEvent({ type: 'questionComplete', result }),
        },
        mode,
        model
      );
      sendEvent({ type: 'complete', results });
    } catch (err) {
      console.error('Error in /api/eval/run:', err);
      sendEvent({
        type: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // WebSocket upgrade handler for Gemini Live API proxy
  server.on('upgrade', (request, socket, head) => {
    const requestUrl = request.url || '';
    const pathname = requestUrl.split('?')[0];
    if (pathname === '/api/live') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        try {
          const client = GeminiClientProvider.getClient();
          new LiveSessionBridge(client, ws);
        } catch (err) {
          console.error('Failed to initialize LiveSessionBridge:', err);
          if (ws.readyState === 1) {
            ws.send(
              JSON.stringify({
                type: 'error',
                message:
                  err instanceof Error
                    ? err.message
                    : 'Server Gemini client initialization failed.',
              })
            );
            ws.close();
          }
        }
      });
    } else {
      socket.destroy();
    }
  });

  const distDir = path.join(process.cwd(), 'dist');
  const distIndexPath = path.join(distDir, 'index.html');
  const isDev =
    process.env.npm_lifecycle_event === 'dev' ||
    (process.env.NODE_ENV !== 'production' && !fs.existsSync(distIndexPath));

  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api/')) {
        next();
        return;
      }
      res.sendFile(distIndexPath);
    });
  }

  const PORT = 3000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
