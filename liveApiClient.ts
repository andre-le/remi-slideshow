import type { AudioPcmBlob } from './utils';

export interface LiveSessionCallbacks {
  onopen?: () => void;
  onmessage?: (message: {
    serverContent?: Record<string, unknown> | null;
    usageMetadata?: Record<string, unknown> | null;
  }) => void;
  onerror?: (err: { message: string }) => void;
  onclose?: (event: { reason: string }) => void;
}

/**
 * Browser-side client session that communicates with the server's /api/live WebSocket bridge.
 */
export class LiveApiClientSession {
  private ws: WebSocket;
  private isClosed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
  }

  static connect(params: {
    model: string;
    systemInstruction?: string | null;
    callbacks: LiveSessionCallbacks;
  }): Promise<LiveApiClientSession> {
    return new Promise((resolve, reject) => {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/api/live`;
      const ws = new WebSocket(wsUrl);
      const clientSession = new LiveApiClientSession(ws);
      let settled = false;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'init',
            model: params.model,
            systemInstruction: params.systemInstruction ?? null,
          })
        );
        if (!settled) {
          settled = true;
          resolve(clientSession);
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'open') {
            params.callbacks.onopen?.();
          } else if (msg.type === 'message') {
            params.callbacks.onmessage?.({
              serverContent: msg.serverContent ?? null,
              usageMetadata: msg.usageMetadata ?? null,
            });
          } else if (msg.type === 'error') {
            params.callbacks.onerror?.({
              message: msg.message || 'Live session error',
            });
          } else if (msg.type === 'close') {
            params.callbacks.onclose?.({ reason: msg.reason || '' });
          }
        } catch (err) {
          console.error('Failed to parse WebSocket message from server:', err);
        }
      };

      ws.onerror = () => {
        const errorMsg = 'WebSocket connection error with Live API server.';
        params.callbacks.onerror?.({ message: errorMsg });
        if (!settled) {
          settled = true;
          reject(new Error(errorMsg));
        }
      };

      ws.onclose = (event) => {
        clientSession.isClosed = true;
        params.callbacks.onclose?.({ reason: event.reason || '' });
      };
    });
  }

  sendRealtimeInput(payload: { media: AudioPcmBlob }): void {
    if (this.isClosed || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: 'realtimeInput',
        media: payload.media,
      })
    );
  }

  sendClientContent(payload: { turns: string }): void {
    if (this.isClosed || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(
      JSON.stringify({
        type: 'clientContent',
        turns: payload.turns,
      })
    );
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    try {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'close' }));
      }
      this.ws.close();
    } catch {
      // Ignore close errors
    }
  }
}

/**
 * Browser-side REST client for server-side Gemini endpoints.
 */
export class GeminiApiClient {
  static async analyzeImage(mimeType: string, base64: string): Promise<string> {
    const response = await fetch('/api/gemini/analyze-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mimeType, base64 }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Image analysis failed');
    }
    return data.text || 'Error: AI analysis failed for this image.';
  }

  static async askImages(
    prompt: string,
    images: Array<{
      fileName: string;
      context: string;
      aiContext: string;
      mimeType: string;
      base64: string;
    }>
  ): Promise<string> {
    const response = await fetch('/api/gemini/ask-images', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, images }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Failed to answer question');
    }
    return data.text || '';
  }

  static async evaluateContextAction(
    modelText: string,
    currentImage: { fileName: string; context: string },
    availableFileNames: string[]
  ): Promise<{
    functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
  }> {
    const response = await fetch('/api/gemini/context-action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelText, currentImage, availableFileNames }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Failed to evaluate context action');
    }
    return data;
  }
}
