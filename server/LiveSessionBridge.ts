import { GoogleGenAI, Modality } from '@google/genai';
import type { LiveServerMessage, Session } from '@google/genai';
import type { WebSocket } from 'ws';

interface ClientLiveInitPayload {
  type: 'init';
  model: string;
  systemInstruction?: string | null;
}

interface ClientLiveRealtimePayload {
  type: 'realtimeInput';
  media: {
    data: string;
    mimeType: string;
  };
}

interface ClientLiveContentPayload {
  type: 'clientContent';
  turns: string | Array<{ role?: string; parts: Array<{ text: string }> }>;
}

interface ClientLiveClosePayload {
  type: 'close';
}

type ClientLiveMessage =
  | ClientLiveInitPayload
  | ClientLiveRealtimePayload
  | ClientLiveContentPayload
  | ClientLiveClosePayload;

/**
 * Bridges a browser WebSocket connection to a server-side Gemini Live API session.
 */
export class LiveSessionBridge {
  private client: GoogleGenAI;
  private clientWs: WebSocket;
  private session: Session | null = null;
  private sessionPromise: Promise<Session> | null = null;
  private isClosed = false;

  constructor(client: GoogleGenAI, clientWs: WebSocket) {
    this.client = client;
    this.clientWs = clientWs;
    this.attachWebSocketListeners();
  }

  private sendToClient(payload: Record<string, unknown>): void {
    if (this.clientWs.readyState === 1) {
      this.clientWs.send(JSON.stringify(payload));
    }
  }

  private attachWebSocketListeners(): void {
    this.clientWs.on('message', async (rawData) => {
      try {
        const msg = JSON.parse(rawData.toString()) as ClientLiveMessage;
        if (msg.type === 'init') {
          await this.handleInit(msg.model, msg.systemInstruction);
        } else if (msg.type === 'realtimeInput') {
          await this.handleRealtimeInput(msg.media);
        } else if (msg.type === 'clientContent') {
          await this.handleClientContent(msg.turns);
        } else if (msg.type === 'close') {
          this.closeLiveSession();
        }
      } catch (err) {
        console.error('LiveSessionBridge message error:', err);
        this.sendToClient({
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });

    this.clientWs.on('close', () => {
      this.isClosed = true;
      this.closeLiveSession();
    });

    this.clientWs.on('error', (err) => {
      console.error('Client WebSocket error:', err);
      this.isClosed = true;
      this.closeLiveSession();
    });
  }

  private async handleInit(
    model: string,
    systemInstruction?: string | null
  ): Promise<void> {
    this.closeLiveSession();

    const config: Record<string, unknown> = {
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Orus' } },
      },
      outputAudioTranscription: {},
    };

    if (systemInstruction) {
      config.systemInstruction = systemInstruction;
    }

    try {
      this.sessionPromise = this.client.live.connect({
        model,
        config,
        callbacks: {
          onopen: () => {
            if (!this.isClosed) {
              this.sendToClient({ type: 'open' });
            }
          },
          onmessage: (message: LiveServerMessage) => {
            if (this.isClosed) return;
            this.sendToClient({
              type: 'message',
              serverContent: message.serverContent || null,
              usageMetadata: (message as unknown as Record<string, unknown>).usageMetadata || null,
            });
          },
          onerror: (err: unknown) => {
            const errMessage =
              err && typeof err === 'object' && 'message' in err
                ? String((err as { message: unknown }).message)
                : String(err);
            console.error('Gemini Live session error:', errMessage);
            this.sendToClient({ type: 'error', message: errMessage });
          },
          onclose: (event: unknown) => {
            const reason =
              event && typeof event === 'object' && 'reason' in event
                ? String((event as { reason: unknown }).reason)
                : '';
            this.sendToClient({ type: 'close', reason });
          },
        },
      });

      this.session = await this.sessionPromise;
      if (this.isClosed) {
        this.closeLiveSession();
      }
    } catch (err) {
      console.error('Failed to connect Gemini Live session:', err);
      this.sendToClient({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleRealtimeInput(media: {
    data: string;
    mimeType: string;
  }): Promise<void> {
    if (!this.sessionPromise || !media?.data) return;
    const session = await this.sessionPromise;
    if (this.isClosed) return;
    session.sendRealtimeInput({
      audio: {
        data: media.data,
        mimeType: media.mimeType || 'audio/pcm;rate=16000',
      },
    });
  }

  private async handleClientContent(
    turns: string | Array<{ role?: string; parts: Array<{ text: string }> }>
  ): Promise<void> {
    if (!this.sessionPromise) return;
    const session = await this.sessionPromise;
    if (this.isClosed) return;

    const normalizedTurns =
      typeof turns === 'string'
        ? [{ role: 'user', parts: [{ text: turns }] }]
        : turns.map((turn) => ({
            role: turn.role || 'user',
            parts: turn.parts,
          }));

    session.sendClientContent({ turns: normalizedTurns });
  }

  private closeLiveSession(): void {
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // Ignore close errors
      }
      this.session = null;
    }
    this.sessionPromise = null;
  }
}
