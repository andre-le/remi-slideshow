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

  async run(
    callbacks: EvalRunnerCallbacks,
    mode: EvalMode = 'all',
    model?: string
  ): Promise<QuestionEvalResult[]> {
    const activeModel = model || this.selectedModel;
    this.selectedModel = activeModel;

    const response = await fetch('/api/eval/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, model: activeModel }),
    });

    if (!response.ok || !response.body) {
      throw new Error(`Failed to start evaluation: ${response.statusText}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalResults: QuestionEvalResult[] = [];

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n\n');
      buffer = lines.pop() || '';

      for (const chunk of lines) {
        const dataLine = chunk
          .split('\n')
          .find((line) => line.startsWith('data: '));
        if (!dataLine) continue;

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
          finalResults = [...finalResults, payload.result];
          callbacks.onQuestionComplete(payload.result);
        } else if (payload.type === 'complete') {
          if (Array.isArray(payload.results)) {
            finalResults = payload.results;
          }
        } else if (payload.type === 'error') {
          throw new Error(payload.error || 'Evaluation failed on server');
        }
      }
    }

    return finalResults;
  }

  static calculateSummary(
    results: QuestionEvalResult[],
    modelUsed: string = LiveModelRegistry.getDefaultModel()
  ): EvalRunSummary {
    return EvalSummaryCalculator.calculateSummary(results, modelUsed);
  }
}
