import {
  EvalSummaryCalculator,
  type CategoryMetric,
  type EvalMode,
  type EvalRunSummary,
  type EvalRunnerCallbacks,
  type QuestionEvalResult,
} from './evalTypes';
import { LiveModelRegistry } from './liveModelConfig';

export type {
  EvalMode,
  CategoryMetric,
  EvalRunSummary,
  EvalRunnerCallbacks,
};

/**
 * Client-side runner that executes the Voice AI Evaluation Suite on the server
 * via SSE streaming and propagates real-time progress to the UI.
 */
export class VoiceEvalRunner {
  private selectedModel: string;

  constructor(selectedModel: string = LiveModelRegistry.getDefaultModel()) {
    this.selectedModel = selectedModel;
  }

  private handleSseChunk(
    chunk: string,
    callbacks: EvalRunnerCallbacks,
    state: { stepResult: QuestionEvalResult | null }
  ): void {
    const dataLine = chunk
      .split('\n')
      .find((line) => line.startsWith('data: '));
    if (!dataLine) return;

    const payload = JSON.parse(dataLine.slice(6));
    if (payload.type === 'status') {
      callbacks.onStatusUpdate(payload.status);
    } else if (payload.type === 'questionStart') {
      callbacks.onQuestionStart(
        payload.question,
        payload.index,
        payload.total
      );
    } else if (payload.type === 'transcriptChunk') {
      callbacks.onTranscriptChunk(payload.chunk, payload.ttftMs);
    } else if (payload.type === 'questionComplete') {
      state.stepResult = payload.result;
      callbacks.onQuestionComplete(payload.result);
    } else if (payload.type === 'stepComplete') {
      if (!state.stepResult && payload.result) {
        state.stepResult = payload.result;
        callbacks.onQuestionComplete(payload.result);
      }
    } else if (payload.type === 'error') {
      throw new Error(payload.error || 'Evaluation step failed on server');
    }
  }

  async run(
    callbacks: EvalRunnerCallbacks,
    mode: EvalMode = 'all',
    model?: string
  ): Promise<QuestionEvalResult[]> {
    const activeModel = model || this.selectedModel;
    this.selectedModel = activeModel;

    callbacks.onStatusUpdate('Loading context, analyzing images & connecting...');

    const startRes = await fetch('/api/eval/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, model: activeModel }),
    });

    if (!startRes.ok) {
      let errMsg = startRes.statusText;
      try {
        const errBody = (await startRes.json()) as { error?: string };
        if (errBody?.error) errMsg = errBody.error;
      } catch {
        // Ignore JSON parse error
      }
      throw new Error(`Failed to start evaluation: ${errMsg}`);
    }

    const { evalId, total } = (await startRes.json()) as {
      evalId: string;
      total: number;
    };

    if (!evalId || typeof total !== 'number') {
      throw new Error('Invalid evaluation session response from server.');
    }

    const finalResults: QuestionEvalResult[] = [];
    const decoder = new TextDecoder();

    try {
      for (let i = 0; i < total; i++) {
        const stepRes = await fetch('/api/eval/step', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ evalId, index: i }),
        });

        if (!stepRes.ok || !stepRes.body) {
          throw new Error(
            `Evaluation step ${i + 1}/${total} failed to start (${stepRes.status} ${stepRes.statusText})`
          );
        }

        const reader = stepRes.body.getReader();
        let buffer = '';
        const stepState: { stepResult: QuestionEvalResult | null } = {
          stepResult: null,
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const chunks = buffer.split('\n\n');
          buffer = chunks.pop() || '';

          for (const chunk of chunks) {
            this.handleSseChunk(chunk, callbacks, stepState);
          }
        }

        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const chunk of buffer.split('\n\n')) {
            if (chunk.trim()) {
              this.handleSseChunk(chunk, callbacks, stepState);
            }
          }
        }

        if (!stepState.stepResult) {
          throw new Error(
            `Evaluation interrupted at test ${i + 1}/${total} before receiving completion result.`
          );
        }

        finalResults.push(stepState.stepResult);
      }
    } finally {
      fetch('/api/eval/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ evalId }),
      }).catch(() => {});
    }

    if (finalResults.length !== total) {
      throw new Error(
        `Incomplete evaluation: completed ${finalResults.length} of ${total} tests.`
      );
    }

    callbacks.onStatusUpdate('Evaluation suite complete!');
    return finalResults;
  }

  static calculateSummary(
    results: QuestionEvalResult[],
    modelUsed: string = LiveModelRegistry.getDefaultModel()
  ): EvalRunSummary {
    return EvalSummaryCalculator.calculateSummary(results, modelUsed);
  }
}
