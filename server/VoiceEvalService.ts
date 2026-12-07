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

/**
 * Server-side Voice AI Evaluation Suite runner.
 */
export class VoiceEvalService {
  private client: GoogleGenAI;
  private imageAnalyzer: ImageAnalyzerService;
  private judge: EvalJudgeService;
  private toolVerifier: ToolCallVerifierService;
  private session: Session | null = null;
  private selectedModel: string;
  private aborted = false;

  constructor(
    client: GoogleGenAI,
    selectedModel: string = LiveModelRegistry.getDefaultModel()
  ) {
    this.client = client;
    this.imageAnalyzer = new ImageAnalyzerService(client);
    this.judge = new EvalJudgeService(client, 'gemini-3.7-flash');
    this.toolVerifier = new ToolCallVerifierService(client, 'gemini-3.7-flash');
    this.selectedModel = selectedModel;
  }

  abort(): void {
    this.aborted = true;
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // Ignore close error
      }
      this.session = null;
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
          model: 'gemini-3.8-flash',
          contents: prompt,
        }),
        this.client.models.countTokens({
          model: 'gemini-3.8-flash',
          contents: answer || ' ',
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

  async run(
    callbacks: EvalRunnerCallbacks,
    mode: EvalMode = 'all',
    model?: string
  ): Promise<QuestionEvalResult[]> {
    if (model) {
      this.selectedModel = model;
    }
    const results: QuestionEvalResult[] = [];

    try {
      callbacks.onStatusUpdate('Loading context and dataset...');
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
      let toolQuestions: EvalToolQuestion[] =
        contextData.evalToolQuestions || [];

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

      callbacks.onStatusUpdate(
        `Analyzing ${photos.length} evaluation images with Gemini Vision...`
      );
      const enrichedPhotos: ImageInfo[] = await Promise.all(
        photos.map(async (p) => {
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

      if (this.aborted) return results;

      const formattedPhotoContexts = enrichedPhotos
        .map(
          (info) =>
            `Image "${info.fileName}": User context: ${info.context} | AI vision: ${info.aiContext}`
        )
        .join('\n');

      const systemInstruction =
        generateSystemPrompt(enrichedPhotos, biography) ||
        'You are a helpful memory companion.';

      callbacks.onStatusUpdate(
        `Connecting to Gemini Live API (${this.selectedModel})...`
      );
      let currentTranscription = '';
      let currentStartTime = 0;
      let currentTtftMs = 0;
      let firstChunkReceived = false;
      let turnLiveUsage: {
        promptTokens: number;
        responseTokens: number;
        totalTokens: number;
      } | null = null;
      let turnResolver:
        | ((result: {
            text: string;
            ttftMs: number;
            latencyMs: number;
          }) => void)
        | null = null;
      let turnRejecter: ((error: Error) => void) | null = null;

      this.session = await this.client.live.connect({
        model: this.selectedModel,
        callbacks: {
          onopen: () => {
            console.log(
              `Eval Gemini Live session opened with model: ${this.selectedModel}`
            );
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
              turnLiveUsage = {
                promptTokens: u.promptTokenCount || 0,
                responseTokens: u.responseTokenCount || 0,
                totalTokens: u.totalTokenCount || 0,
              };
            }

            if (!serverContent) return;

            if (serverContent.outputTranscription?.text) {
              const textChunk = serverContent.outputTranscription.text;
              if (!firstChunkReceived && currentStartTime > 0) {
                currentTtftMs = Math.round(performance.now() - currentStartTime);
                firstChunkReceived = true;
              }
              currentTranscription += textChunk;
              callbacks.onTranscriptChunk(textChunk, currentTtftMs);
            }

            if (serverContent.turnComplete) {
              const totalLatencyMs =
                currentStartTime > 0
                  ? Math.round(performance.now() - currentStartTime)
                  : 0;
              const finalTtftMs = firstChunkReceived
                ? currentTtftMs
                : totalLatencyMs;
              if (turnResolver) {
                turnResolver({
                  text: currentTranscription.trim(),
                  ttftMs: finalTtftMs,
                  latencyMs: totalLatencyMs,
                });
                turnResolver = null;
                turnRejecter = null;
              }
              currentTranscription = '';
              firstChunkReceived = false;
            }
          },
          onerror: (err: unknown) => {
            const errMsg =
              err && typeof err === 'object' && 'message' in err
                ? String((err as { message: unknown }).message)
                : String(err);
            console.error('Eval Live Session error:', errMsg);
            callbacks.onStatusUpdate(`Session error: ${errMsg}`);
            if (turnRejecter) {
              turnRejecter(new Error(errMsg));
              turnRejecter = null;
              turnResolver = null;
            }
          },
          onclose: () => {
            console.log('Eval Live session closed.');
          },
        },
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Orus' } },
          },
          systemInstruction,
          outputAudioTranscription: {},
        },
      });

      if (qaQuestions.length > 0) {
        const totalQA = qaQuestions.length;
        for (let i = 0; i < totalQA; i++) {
          if (this.aborted) break;
          const q = qaQuestions[i];
          callbacks.onQuestionStart(q, i, totalQA);
          callbacks.onStatusUpdate(
            `Asking Q&A (${i + 1}/${totalQA}) [${q.category}]: "${q.question}"`
          );

          currentTranscription = '';
          firstChunkReceived = false;
          currentTtftMs = 0;
          turnLiveUsage = null;
          currentStartTime = performance.now();

          const turnPromise = new Promise<{
            text: string;
            ttftMs: number;
            latencyMs: number;
          }>((resolve, reject) => {
            turnResolver = resolve;
            turnRejecter = reject;

            setTimeout(() => {
              if (turnResolver) {
                const totalLatencyMs =
                  currentStartTime > 0
                    ? Math.round(performance.now() - currentStartTime)
                    : 0;
                resolve({
                  text: currentTranscription.trim(),
                  ttftMs: firstChunkReceived ? currentTtftMs : totalLatencyMs,
                  latencyMs: totalLatencyMs,
                });
                turnResolver = null;
                turnRejecter = null;
              }
            }, 25000);
          });

          this.session.sendClientContent({
            turns: [{ role: 'user', parts: [{ text: q.question }] }],
          });

          let spokenAnswer = '';
          let ttftMs = 0;
          let latencyMs = 0;
          try {
            const turnRes = await turnPromise;
            spokenAnswer = turnRes.text;
            ttftMs = turnRes.ttftMs;
            latencyMs = turnRes.latencyMs;
          } catch (turnErr) {
            console.warn(`Turn error on Q&A ${i + 1}:`, turnErr);
            spokenAnswer =
              currentTranscription.trim() ||
              '[No spoken response received due to session error]';
            latencyMs = Math.round(performance.now() - currentStartTime);
          }

          if (this.aborted) break;

          callbacks.onStatusUpdate(
            `Grading answer for question ${i + 1} with LLM Judge (Gemini 3.7)...`
          );
          const judgeOutput = await this.judge.evaluateAnswer({
            question: q.question,
            category: q.category,
            answer: spokenAnswer,
            expectedFacts: q.expectedFacts,
            hallucinationTraps: q.hallucinationTraps,
            biography,
            photoContexts: formattedPhotoContexts,
          });

          const liveModelTokens = await this.getLiveTurnTokens(
            q.question,
            spokenAnswer,
            turnLiveUsage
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

          results.push(result);
          callbacks.onQuestionComplete(result);
        }
      }

      if (toolQuestions.length > 0 && !this.aborted) {
        const totalTools = toolQuestions.length;
        for (let i = 0; i < totalTools; i++) {
          if (this.aborted) break;
          const t = toolQuestions[i];
          callbacks.onQuestionStart(t, i, totalTools);
          callbacks.onStatusUpdate(
            `Testing Tool Trigger (${i + 1}/${totalTools}): "${t.question}"`
          );

          currentTranscription = '';
          firstChunkReceived = false;
          currentTtftMs = 0;
          turnLiveUsage = null;
          currentStartTime = performance.now();

          const turnPromise = new Promise<{
            text: string;
            ttftMs: number;
            latencyMs: number;
          }>((resolve, reject) => {
            turnResolver = resolve;
            turnRejecter = reject;

            setTimeout(() => {
              if (turnResolver) {
                const totalLatencyMs =
                  currentStartTime > 0
                    ? Math.round(performance.now() - currentStartTime)
                    : 0;
                resolve({
                  text: currentTranscription.trim(),
                  ttftMs: firstChunkReceived ? currentTtftMs : totalLatencyMs,
                  latencyMs: totalLatencyMs,
                });
                turnResolver = null;
                turnRejecter = null;
              }
            }, 25000);
          });

          const promptWithContext = t.currentPhotoFileName
            ? `[The photo "${t.currentPhotoFileName}" is currently displayed on screen.] User asks: ${t.question}`
            : t.question;

          this.session.sendClientContent({
            turns: [{ role: 'user', parts: [{ text: promptWithContext }] }],
          });

          let spokenAnswer = '';
          let ttftMs = 0;
          let latencyMs = 0;
          try {
            const turnRes = await turnPromise;
            spokenAnswer = turnRes.text;
            ttftMs = turnRes.ttftMs;
            latencyMs = turnRes.latencyMs;
          } catch (turnErr) {
            console.warn(`Turn error on tool question ${i + 1}:`, turnErr);
            spokenAnswer =
              currentTranscription.trim() ||
              '[No spoken response received due to session error]';
            latencyMs = Math.round(performance.now() - currentStartTime);
          }

          if (this.aborted) break;

          callbacks.onStatusUpdate(
            `Verifying Tool Execution for: "${t.expectedTool}"...`
          );
          const targetPhotoInfo = enrichedPhotos.find(
            (p) => p.fileName === t.currentPhotoFileName
          );
          const currentContext = targetPhotoInfo?.context || '';

          const toolResult = await this.toolVerifier.evaluateToolCall({
            spokenText: spokenAnswer,
            userPrompt: t.question,
            currentPhotoFileName: t.currentPhotoFileName,
            currentContext,
            availablePhotos: enrichedPhotos,
            expectedTool: t.expectedTool,
            expectedFileName: t.expectedFileName,
            expectedKeywords: t.expectedKeywords,
          });

          const liveModelTokens = await this.getLiveTurnTokens(
            promptWithContext,
            spokenAnswer,
            turnLiveUsage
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

          results.push(result);
          callbacks.onQuestionComplete(result);
        }
      }

      callbacks.onStatusUpdate('Evaluation suite complete!');
      return results;
    } finally {
      if (this.session) {
        try {
          this.session.close();
        } catch {
          // ignore close error
        }
        this.session = null;
      }
    }
  }
}
