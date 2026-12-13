import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI, Modality } from '@google/genai';
import type { LiveServerMessage, Session } from '@google/genai';
import type {
  EvalMode,
  EvalQuestion,
  EvalRunnerCallbacks,
  EvalToolQuestion,
  ImageInfo,
  QuestionEvalResult,
  TokenUsageMetrics,
} from '../evalTypes.ts';
import { generateSystemPrompt } from '../livePromptBuilder.ts';
import { LiveModelRegistry } from '../liveModelConfig.ts';
import { EvalJudgeService } from './EvalJudgeService.ts';
import { ImageAnalyzerService } from './ImageAnalyzerService.ts';
import { ToolCallVerifierService } from './ToolCallVerifierService.ts';

type EvalStepItem =
  | { kind: 'qa'; item: EvalQuestion }
  | { kind: 'tool'; item: EvalToolQuestion };

interface CachedPhotoEntry {
  aiContext: string;
  mimeType: string;
  base64: string;
}

interface TurnStreamState {
  currentTranscription: string;
  currentStartTime: number;
  currentTtftMs: number;
  firstChunkReceived: boolean;
  turnLiveUsage: {
    promptTokens: number;
    responseTokens: number;
    totalTokens: number;
  } | null;
  turnResolver:
    | ((result: { text: string; ttftMs: number; latencyMs: number }) => void)
    | null;
  turnRejecter: ((error: Error) => void) | null;
  onTranscriptChunk: ((chunk: string, ttftMs?: number) => void) | null;
  onStatusUpdate: ((status: string) => void) | null;
}

interface EvalSessionHandle {
  id: string;
  model: string;
  mode: EvalMode;
  biography: string;
  enrichedPhotos: ImageInfo[];
  formattedPhotoContexts: string;
  systemInstruction: string;
  steps: EvalStepItem[];
  session: Session | null;
  isSessionOpen: boolean;
  aborted: boolean;
  turnState: TurnStreamState;
  createdAt: number;
}

/**
 * Server-side Voice AI Evaluation Suite runner.
 * Supports both stepped per-question execution (immune to proxy timeouts)
 * and full single-stream runs, with automatic Live session reconnection.
 */
export class VoiceEvalService {
  private static photoCache = new Map<string, CachedPhotoEntry>();
  private static activeHandles = new Map<string, EvalSessionHandle>();

  private client: GoogleGenAI;
  private imageAnalyzer: ImageAnalyzerService;
  private judge: EvalJudgeService;
  private toolVerifier: ToolCallVerifierService;
  private selectedModel: string;
  private aborted = false;
  private activeEvalId: string | null = null;

  constructor(
    client: GoogleGenAI,
    selectedModel: string = LiveModelRegistry.getDefaultModel()
  ) {
    this.client = client;
    this.imageAnalyzer = new ImageAnalyzerService(client);
    this.judge = new EvalJudgeService(client, 'gemini-3.1-flash-lite');
    this.toolVerifier = new ToolCallVerifierService(client, 'gemini-3.1-flash-lite');
    this.selectedModel = selectedModel;
  }

  abort(): void {
    this.aborted = true;
    if (this.activeEvalId) {
      this.finishSession(this.activeEvalId);
      this.activeEvalId = null;
    }
  }

  private getMimeType(fileName: string): string {
    const ext = path.extname(fileName).toLowerCase();
    if (ext === '.png') return 'image/png';
    if (ext === '.webp') return 'image/webp';
    if (ext === '.gif') return 'image/gif';
    return 'image/jpeg';
  }

  private async getLiveTurnTokens(
    prompt: string,
    answer: string,
    liveUsage: {
      promptTokens: number;
      responseTokens: number;
      totalTokens: number;
    } | null
  ): Promise<{
    promptTokens: number;
    responseTokens: number;
    totalTokens: number;
  }> {
    if (liveUsage && liveUsage.totalTokens > 0) {
      return liveUsage;
    }
    try {
      const [promptCount, answerCount] = await Promise.all([
        this.client.models.countTokens({
          model: 'gemini-3.1-flash-lite',
          contents: prompt,
          config: { abortSignal: AbortSignal.timeout(8000) },
        }),
        this.client.models.countTokens({
          model: 'gemini-3.1-flash-lite',
          contents: answer || ' ',
          config: { abortSignal: AbortSignal.timeout(8000) },
        }),
      ]);
      const promptTokens =
        promptCount.totalTokens || Math.ceil(prompt.length / 4);
      const responseTokens =
        answerCount.totalTokens || Math.ceil((answer || '').length / 4);
      return {
        promptTokens,
        responseTokens,
        totalTokens: promptTokens + responseTokens,
      };
    } catch {
      const promptTokens = Math.max(1, Math.ceil(prompt.length / 4));
      const responseTokens = Math.max(1, Math.ceil((answer || '').length / 4));
      return {
        promptTokens,
        responseTokens,
        totalTokens: promptTokens + responseTokens,
      };
    }
  }

  private cleanupExpiredSessions(): void {
    const now = Date.now();
    for (const [id, handle] of VoiceEvalService.activeHandles.entries()) {
      if (now - handle.createdAt > 15 * 60 * 1000) {
        this.finishSession(id);
      }
    }
  }

  private async connectLiveSession(handle: EvalSessionHandle): Promise<void> {
    if (handle.session) {
      try {
        handle.session.close();
      } catch {
        // Ignore close error
      }
      handle.session = null;
      handle.isSessionOpen = false;
    }

    const turnState = handle.turnState;
    let openResolve: (() => void) | null = null;
    const openPromise = new Promise<void>((resolve) => {
      const openTimer = setTimeout(() => {
        if (openResolve) {
          console.warn(`Eval Live open timeout (${handle.model})`);
          openResolve = null;
          resolve();
        }
      }, 15000);
      openResolve = () => {
        clearTimeout(openTimer);
        resolve();
      };
    });

    handle.session = await this.client.live.connect({
      model: handle.model,
      callbacks: {
        onopen: () => {
          handle.isSessionOpen = true;
          console.log(`Eval Gemini Live session opened with model: ${handle.model}`);
          openResolve?.();
          openResolve = null;
        },
        onmessage: async (message: LiveServerMessage) => {
          const serverContent = message.serverContent as
            | {
                outputTranscription?: { text?: string };
                turnComplete?: boolean;
              }
            | undefined;
          const msgAny = message as unknown as {
            usageMetadata?: {
              promptTokenCount?: number;
              responseTokenCount?: number;
              totalTokenCount?: number;
            };
          };
          if (msgAny.usageMetadata) {
            const u = msgAny.usageMetadata;
            turnState.turnLiveUsage = {
              promptTokens: u.promptTokenCount || 0,
              responseTokens: u.responseTokenCount || 0,
              totalTokens: u.totalTokenCount || 0,
            };
          }

          if (!serverContent) return;

          if (serverContent.outputTranscription?.text) {
            const textChunk = serverContent.outputTranscription.text;
            if (!turnState.firstChunkReceived && turnState.currentStartTime > 0) {
              turnState.currentTtftMs = Math.round(
                performance.now() - turnState.currentStartTime
              );
              turnState.firstChunkReceived = true;
            }
            turnState.currentTranscription += textChunk;
            turnState.onTranscriptChunk?.(textChunk, turnState.currentTtftMs);
          }

          if (serverContent.turnComplete) {
            const totalLatencyMs =
              turnState.currentStartTime > 0
                ? Math.round(performance.now() - turnState.currentStartTime)
                : 0;
            const finalTtftMs = turnState.firstChunkReceived
              ? turnState.currentTtftMs
              : totalLatencyMs;
            if (turnState.turnResolver) {
              turnState.turnResolver({
                text: turnState.currentTranscription.trim(),
                ttftMs: finalTtftMs,
                latencyMs: totalLatencyMs,
              });
              turnState.turnResolver = null;
              turnState.turnRejecter = null;
            }
            turnState.currentTranscription = '';
            turnState.firstChunkReceived = false;
          }
        },
        onerror: (err: unknown) => {
          const errMsg =
            err && typeof err === 'object' && 'message' in err
              ? String((err as { message: unknown }).message)
              : String(err);
          console.error('Eval Live Session error:', errMsg);
          handle.isSessionOpen = false;
          turnState.onStatusUpdate?.(`Session error: ${errMsg}`);
          if (turnState.turnRejecter) {
            turnState.turnRejecter(new Error(errMsg));
            turnState.turnRejecter = null;
            turnState.turnResolver = null;
          }
          openResolve?.();
          openResolve = null;
        },
        onclose: () => {
          console.log('Eval Live session closed.');
          handle.isSessionOpen = false;
          handle.session = null;
          if (turnState.turnResolver && turnState.currentTranscription.trim()) {
            const totalLatencyMs =
              turnState.currentStartTime > 0
                ? Math.round(performance.now() - turnState.currentStartTime)
                : 0;
            turnState.turnResolver({
              text: turnState.currentTranscription.trim(),
              ttftMs: turnState.firstChunkReceived
                ? turnState.currentTtftMs
                : totalLatencyMs,
              latencyMs: totalLatencyMs,
            });
            turnState.turnResolver = null;
            turnState.turnRejecter = null;
          } else if (turnState.turnRejecter) {
            turnState.turnRejecter(new Error('Live session closed before turn completed'));
            turnState.turnRejecter = null;
            turnState.turnResolver = null;
          }
          openResolve?.();
          openResolve = null;
        },
      },
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Orus' } },
        },
        systemInstruction: handle.systemInstruction,
        outputAudioTranscription: {},
      },
    });

    await openPromise;
    if (!handle.isSessionOpen) {
      throw new Error(`Live session failed to stay open for model ${handle.model}`);
    }
  }

  /**
   * Initializes a stepped evaluation session on the server and returns metadata for all steps.
   */
  async startSession(
    mode: EvalMode = 'all',
    model?: string,
    onStatusUpdate?: (status: string) => void
  ): Promise<{
    evalId: string;
    questions: Array<EvalQuestion | EvalToolQuestion>;
    total: number;
  }> {
    this.cleanupExpiredSessions();
    const activeModel = model || this.selectedModel;
    this.selectedModel = activeModel;

    onStatusUpdate?.('Loading context and dataset...');
    const evalInputDir = path.join(process.cwd(), 'public', 'eval_input');
    const contextRaw = await fs.readFile(
      path.join(evalInputDir, 'context.json'),
      'utf-8'
    );
    const contextData = JSON.parse(contextRaw);

    const biography: string = contextData.biography || '';
    const photos: { fileName: string; context: string }[] =
      contextData.photos || [];
    let qaQuestions: EvalQuestion[] = contextData.evalQuestions || [];
    let toolQuestions: EvalToolQuestion[] = contextData.evalToolQuestions || [];

    if (mode === 'bio') {
      qaQuestions = qaQuestions.filter(
        (q) => q.category === 'Biographical Recall'
      );
      toolQuestions = [];
    } else if (mode === 'vqa') {
      qaQuestions = qaQuestions.filter(
        (q) => q.category === 'Visual Question Answering (VQA)'
      );
      toolQuestions = [];
    } else if (mode === 'relational') {
      qaQuestions = qaQuestions.filter(
        (q) => q.category === 'Temporal & Relational Multi-Hop Reasoning'
      );
      toolQuestions = [];
    } else if (mode === 'negative') {
      qaQuestions = qaQuestions.filter(
        (q) => q.category === 'Negative / Out-of-Bounds Resistance'
      );
      toolQuestions = [];
    } else if (mode === 'tool') {
      qaQuestions = [];
    }

    onStatusUpdate?.(
      `Analyzing ${photos.length} evaluation images with Gemini Vision...`
    );
    const enrichedPhotos: ImageInfo[] = await Promise.all(
      photos.map(async (p) => {
        const cached = VoiceEvalService.photoCache.get(p.fileName);
        if (cached) {
          return {
            fileName: p.fileName,
            context: p.context,
            aiContext: cached.aiContext,
            mimeType: cached.mimeType,
            base64: cached.base64,
            url: `/eval_input/${p.fileName}`,
          };
        }
        try {
          const imageBuffer = await fs.readFile(
            path.join(evalInputDir, p.fileName)
          );
          const base64 = imageBuffer.toString('base64');
          const mimeType = this.getMimeType(p.fileName);
          const aiContext = await this.imageAnalyzer.analyzeImage(
            mimeType,
            base64
          );
          if (
            aiContext &&
            !aiContext.startsWith('Error:') &&
            aiContext !== 'Photo analysis unavailable.'
          ) {
            VoiceEvalService.photoCache.set(p.fileName, {
              aiContext,
              mimeType,
              base64,
            });
          }
          return {
            fileName: p.fileName,
            context: p.context,
            aiContext,
            mimeType,
            base64,
            url: `/eval_input/${p.fileName}`,
          };
        } catch (err) {
          console.error(`Failed to analyze image ${p.fileName}:`, err);
          return {
            fileName: p.fileName,
            context: p.context,
            aiContext: 'Photo analysis unavailable.',
            mimeType: 'image/jpeg',
            base64: '',
            url: `/eval_input/${p.fileName}`,
          };
        }
      })
    );

    const formattedPhotoContexts = enrichedPhotos
      .map(
        (info) =>
          `Image "${info.fileName}": User context: ${info.context} | AI vision: ${info.aiContext}`
      )
      .join('\n');

    const systemInstruction =
      generateSystemPrompt(enrichedPhotos, biography) ||
      'You are a helpful memory companion.';

    const steps: EvalStepItem[] = [
      ...qaQuestions.map((item) => ({ kind: 'qa' as const, item })),
      ...toolQuestions.map((item) => ({ kind: 'tool' as const, item })),
    ];

    const evalId = crypto.randomUUID();
    const handle: EvalSessionHandle = {
      id: evalId,
      model: activeModel,
      mode,
      biography,
      enrichedPhotos,
      formattedPhotoContexts,
      systemInstruction,
      steps,
      session: null,
      isSessionOpen: false,
      aborted: false,
      createdAt: Date.now(),
      turnState: {
        currentTranscription: '',
        currentStartTime: 0,
        currentTtftMs: 0,
        firstChunkReceived: false,
        turnLiveUsage: null,
        turnResolver: null,
        turnRejecter: null,
        onTranscriptChunk: null,
        onStatusUpdate: onStatusUpdate || null,
      },
    };

    onStatusUpdate?.(`Connecting to Gemini Live API (${activeModel})...`);
    await this.connectLiveSession(handle);
    VoiceEvalService.activeHandles.set(evalId, handle);

    return {
      evalId,
      questions: steps.map((s) => s.item),
      total: steps.length,
    };
  }

  /**
   * Executes a single evaluation question step by index, automatically reconnecting
   * the Live session if it closed between turns.
   */
  async runStep(
    evalId: string,
    index: number,
    callbacks: EvalRunnerCallbacks
  ): Promise<QuestionEvalResult> {
    const handle = VoiceEvalService.activeHandles.get(evalId);
    if (!handle) {
      throw new Error('Evaluation session not found or expired.');
    }
    const step = handle.steps[index];
    if (!step) {
      throw new Error(`Invalid evaluation step index: ${index}`);
    }

    handle.turnState.onTranscriptChunk = callbacks.onTranscriptChunk;
    handle.turnState.onStatusUpdate = callbacks.onStatusUpdate;

    // Ensure Live session is open (reconnect seamlessly if it closed between turns)
    if (!handle.session || !handle.isSessionOpen) {
      callbacks.onStatusUpdate(
        `Reconnecting to Gemini Live API (${handle.model})...`
      );
      await this.connectLiveSession(handle);
    }

    const total = handle.steps.length;
    callbacks.onQuestionStart(step.item, index, total);

    const turnState = handle.turnState;
    turnState.currentTranscription = '';
    turnState.firstChunkReceived = false;
    turnState.currentTtftMs = 0;
    turnState.turnLiveUsage = null;
    turnState.currentStartTime = performance.now();

    const executeTurn = async (promptText: string) => {
      const turnPromise = new Promise<{
        text: string;
        ttftMs: number;
        latencyMs: number;
      }>((resolve, reject) => {
        const turnTimeout = setTimeout(() => {
          if (turnState.turnResolver) {
            const totalLatencyMs =
              turnState.currentStartTime > 0
                ? Math.round(performance.now() - turnState.currentStartTime)
                : 0;
            resolve({
              text: turnState.currentTranscription.trim(),
              ttftMs: turnState.firstChunkReceived
                ? turnState.currentTtftMs
                : totalLatencyMs,
              latencyMs: totalLatencyMs,
            });
            turnState.turnResolver = null;
            turnState.turnRejecter = null;
          }
        }, 25000);

        turnState.turnResolver = (result) => {
          clearTimeout(turnTimeout);
          resolve(result);
        };
        turnState.turnRejecter = (err) => {
          clearTimeout(turnTimeout);
          reject(err);
        };
      });

      handle.session!.sendClientContent({
        turns: [{ role: 'user', parts: [{ text: promptText }] }],
      });

      return turnPromise;
    };

    if (step.kind === 'qa') {
      const q = step.item;
      callbacks.onStatusUpdate(
        `Asking Q&A (${index + 1}/${total}) [${q.category}]: "${q.question}"`
      );

      let spokenAnswer = '';
      let ttftMs = 0;
      let latencyMs = 0;
      try {
        const turnRes = await executeTurn(q.question);
        spokenAnswer = turnRes.text;
        ttftMs = turnRes.ttftMs;
        latencyMs = turnRes.latencyMs;
      } catch (turnErr) {
        console.warn(`Turn error on Q&A ${index + 1}, retrying on fresh session:`, turnErr);
        // Retry once with a fresh Live session if the socket dropped mid-turn
        if (!handle.aborted) {
          try {
            await this.connectLiveSession(handle);
            turnState.currentTranscription = '';
            turnState.firstChunkReceived = false;
            turnState.currentTtftMs = 0;
            turnState.turnLiveUsage = null;
            turnState.currentStartTime = performance.now();
            const retryRes = await executeTurn(q.question);
            spokenAnswer = retryRes.text;
            ttftMs = retryRes.ttftMs;
            latencyMs = retryRes.latencyMs;
          } catch (retryErr) {
            console.warn(`Retry failed on Q&A ${index + 1}:`, retryErr);
            spokenAnswer =
              turnState.currentTranscription.trim() ||
              '[No spoken response received due to session error]';
            latencyMs = Math.round(
              performance.now() - turnState.currentStartTime
            );
          }
        }
      }

      callbacks.onStatusUpdate(
        `Grading answer (${index + 1}/${total}) with LLM Judge...`
      );
      const judgeOutput = await this.judge.evaluateAnswer({
        question: q.question,
        category: q.category,
        answer: spokenAnswer,
        expectedFacts: q.expectedFacts,
        hallucinationTraps: q.hallucinationTraps,
        biography: handle.biography,
        photoContexts: handle.formattedPhotoContexts,
      });

      const liveModelTokens = await this.getLiveTurnTokens(
        q.question,
        spokenAnswer,
        turnState.turnLiveUsage
      );
      const judgeTokens = judgeOutput.judgeTokens;
      const totalPrompt =
        liveModelTokens.promptTokens + (judgeTokens?.promptTokens || 0);
      const totalResponse =
        liveModelTokens.responseTokens + (judgeTokens?.responseTokens || 0);

      const tokenUsage: TokenUsageMetrics = {
        promptTokens: totalPrompt,
        responseTokens: totalResponse,
        totalTokens: totalPrompt + totalResponse,
        liveModelTokens,
        judgeTokens,
      };

      const result: QuestionEvalResult = {
        id: q.id,
        question: q.question,
        category: q.category,
        testType: 'qa',
        answer: spokenAnswer,
        expectedFacts: q.expectedFacts,
        score: judgeOutput.score,
        latencyMs,
        ttftMs,
        tokenUsage,
      };
      callbacks.onQuestionComplete(result);
      return result;
    }

    // Tool Calling question
    const t = step.item;
    callbacks.onStatusUpdate(
      `Testing Tool Trigger (${index + 1}/${total}): "${t.question}"`
    );

    const promptWithContext = t.currentPhotoFileName
      ? `[The photo "${t.currentPhotoFileName}" is currently displayed on screen.] User asks: ${t.question}`
      : t.question;

    let spokenAnswer = '';
    let ttftMs = 0;
    let latencyMs = 0;
    try {
      const turnRes = await executeTurn(promptWithContext);
      spokenAnswer = turnRes.text;
      ttftMs = turnRes.ttftMs;
      latencyMs = turnRes.latencyMs;
    } catch (turnErr) {
      console.warn(`Turn error on tool ${index + 1}, retrying on fresh session:`, turnErr);
      if (!handle.aborted) {
        try {
          await this.connectLiveSession(handle);
          turnState.currentTranscription = '';
          turnState.firstChunkReceived = false;
          turnState.currentTtftMs = 0;
          turnState.turnLiveUsage = null;
          turnState.currentStartTime = performance.now();
          const retryRes = await executeTurn(promptWithContext);
          spokenAnswer = retryRes.text;
          ttftMs = retryRes.ttftMs;
          latencyMs = retryRes.latencyMs;
        } catch (retryErr) {
          console.warn(`Retry failed on tool ${index + 1}:`, retryErr);
          spokenAnswer =
            turnState.currentTranscription.trim() ||
            '[No spoken response received due to session error]';
          latencyMs = Math.round(performance.now() - turnState.currentStartTime);
        }
      }
    }

    callbacks.onStatusUpdate(
      `Verifying Tool Execution (${index + 1}/${total}): "${t.expectedTool}"...`
    );
    const targetPhotoInfo = handle.enrichedPhotos.find(
      (p) => p.fileName === t.currentPhotoFileName
    );
    const currentContext = targetPhotoInfo?.context || '';

    const toolResult = await this.toolVerifier.evaluateToolCall({
      spokenText: spokenAnswer,
      userPrompt: t.question,
      currentPhotoFileName: t.currentPhotoFileName,
      currentContext,
      availablePhotos: handle.enrichedPhotos,
      expectedTool: t.expectedTool,
      expectedFileName: t.expectedFileName,
      expectedKeywords: t.expectedKeywords,
    });

    const liveModelTokens = await this.getLiveTurnTokens(
      promptWithContext,
      spokenAnswer,
      turnState.turnLiveUsage
    );
    const judgeTokens = toolResult.judgeTokens;
    const totalPrompt =
      liveModelTokens.promptTokens + (judgeTokens?.promptTokens || 0);
    const totalResponse =
      liveModelTokens.responseTokens + (judgeTokens?.responseTokens || 0);

    const tokenUsage: TokenUsageMetrics = {
      promptTokens: totalPrompt,
      responseTokens: totalResponse,
      totalTokens: totalPrompt + totalResponse,
      liveModelTokens,
      judgeTokens,
    };

    const result: QuestionEvalResult = {
      id: t.id,
      question: t.question,
      category: t.category,
      testType: 'tool',
      answer: spokenAnswer,
      expectedFacts: [
        `Expected Tool: ${t.expectedTool}`,
        `Expected File: ${t.expectedFileName}`,
      ],
      score: {
        isPass: toolResult.isPass,
        factualityScore: toolResult.isPass ? 5 : 1,
        hasHallucination: false,
        toneScore: spokenAnswer ? 4 : 1,
        reasoning: toolResult.gradeReason,
        missingFacts: toolResult.isPass
          ? []
          : [`Failed to invoke ${t.expectedTool} on ${t.expectedFileName}`],
        hallucinatedDetails: [],
      },
      latencyMs,
      ttftMs,
      tokenUsage,
      toolResult,
    };
    callbacks.onQuestionComplete(result);
    return result;
  }

  finishSession(evalId: string): void {
    const handle = VoiceEvalService.activeHandles.get(evalId);
    if (!handle) return;
    handle.aborted = true;
    if (handle.session) {
      try {
        handle.session.close();
      } catch {
        // Ignore close error
      }
      handle.session = null;
    }
    handle.isSessionOpen = false;
    VoiceEvalService.activeHandles.delete(evalId);
  }

  async run(
    callbacks: EvalRunnerCallbacks,
    mode: EvalMode = 'all',
    model?: string
  ): Promise<QuestionEvalResult[]> {
    const results: QuestionEvalResult[] = [];
    const { evalId, total } = await this.startSession(
      mode,
      model,
      callbacks.onStatusUpdate
    );
    this.activeEvalId = evalId;
    try {
      for (let i = 0; i < total; i++) {
        if (this.aborted) break;
        const result = await this.runStep(evalId, i, callbacks);
        results.push(result);
      }
      callbacks.onStatusUpdate('Evaluation suite complete!');
      return results;
    } finally {
      this.finishSession(evalId);
      this.activeEvalId = null;
    }
  }
}
