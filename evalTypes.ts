/**
 * Shared client-safe types and summary calculation utilities for Voice AI evaluation.
 */

export interface ImageInfo {
  fileName: string;
  mimeType: string;
  base64: string;
  context: string;
  aiContext: string;
  url: string;
}

export interface EvalQuestion {
  id: string;
  question: string;
  category: string;
  expectedFacts: string[];
  hallucinationTraps?: string[];
}

export interface EvalJudgeInput {
  question: string;
  category: string;
  answer: string;
  expectedFacts: string[];
  hallucinationTraps?: string[];
  biography: string;
  photoContexts: string;
}

export interface EvaluationScore {
  isPass: boolean;
  factualityScore: number;
  hasHallucination: boolean;
  toneScore: number;
  reasoning: string;
  missingFacts: string[];
  hallucinatedDetails: string[];
}

export interface TokenUsageMetrics {
  promptTokens: number;
  responseTokens: number;
  totalTokens: number;
  liveModelTokens?: {
    promptTokens: number;
    responseTokens: number;
    totalTokens: number;
  };
  judgeTokens?: {
    promptTokens: number;
    responseTokens: number;
    totalTokens: number;
  };
}

export interface EvalToolQuestion {
  id: string;
  question: string;
  category: string;
  expectedTool: 'showImage' | 'updateImageContext';
  expectedFileName: string;
  currentPhotoFileName: string;
  expectedKeywords?: string[];
}

export interface PhotoContextCatalogEntry {
  fileName: string;
  context: string;
  aiContext?: string;
}

export interface ToolVerificationResult {
  isPass: boolean;
  toolCalled: 'showImage' | 'updateImageContext' | null;
  calledArgs: Record<string, unknown>;
  expectedTool: 'showImage' | 'updateImageContext';
  expectedFileName: string;
  gradeReason: string;
  judgeTokens?: {
    promptTokens: number;
    responseTokens: number;
    totalTokens: number;
  };
}

export interface ToolEvalParams {
  spokenText: string;
  userPrompt: string;
  currentPhotoFileName: string;
  currentContext: string;
  availablePhotos: PhotoContextCatalogEntry[];
  expectedTool: 'showImage' | 'updateImageContext';
  expectedFileName: string;
  expectedKeywords?: string[];
}

export interface QuestionEvalResult {
  id: string;
  question: string;
  category: string;
  testType: 'qa' | 'tool';
  answer: string;
  expectedFacts: string[];
  score: EvaluationScore;
  latencyMs: number;
  ttftMs?: number;
  tokenUsage?: TokenUsageMetrics;
  toolResult?: ToolVerificationResult;
}

export interface JudgeEvaluationOutput {
  score: EvaluationScore;
  judgeTokens?: {
    promptTokens: number;
    responseTokens: number;
    totalTokens: number;
  };
}

export type EvalMode = 'all' | 'bio' | 'vqa' | 'relational' | 'negative' | 'tool';

export interface CategoryMetric {
  category: string;
  total: number;
  passed: number;
  passRatePercent: number;
  avgFactuality: number;
  hallucinationCount: number;
  avgLatencyMs: number;
  avgTtftMs: number;
  avgTokens: number;
}

export interface EvalRunSummary {
  modelUsed: string;
  totalQuestions: number;
  passedCount: number;
  passRatePercent: number;
  avgFactualityScore: number;
  hallucinationCount: number;
  avgLatencyMs: number;
  avgTtftMs: number;
  totalTokens: number;
  avgTokensPerCase: number;
  toolPassCount: number;
  toolTotalCount: number;
  toolAccuracyPercent: number;
  categoryBreakdown: Record<string, CategoryMetric>;
}

export interface EvalRunnerCallbacks {
  onStatusUpdate: (status: string) => void;
  onQuestionStart: (
    question: EvalQuestion | EvalToolQuestion,
    index: number,
    total: number
  ) => void;
  onTranscriptChunk: (chunk: string, ttftMs?: number) => void;
  onQuestionComplete: (result: QuestionEvalResult) => void;
}

export class EvalSummaryCalculator {
  static calculateSummary(
    results: QuestionEvalResult[],
    modelUsed: string
  ): EvalRunSummary {
    if (results.length === 0) {
      return {
        modelUsed,
        totalQuestions: 0,
        passedCount: 0,
        passRatePercent: 0,
        avgFactualityScore: 0,
        hallucinationCount: 0,
        avgLatencyMs: 0,
        avgTtftMs: 0,
        totalTokens: 0,
        avgTokensPerCase: 0,
        toolPassCount: 0,
        toolTotalCount: 0,
        toolAccuracyPercent: 0,
        categoryBreakdown: {},
      };
    }

    const totalQuestions = results.length;
    const passedCount = results.filter((r) => r.score.isPass).length;
    const passRatePercent = Math.round((passedCount / totalQuestions) * 100);

    const qaResults = results.filter((r) => r.testType === 'qa');
    const totalFactuality = qaResults.reduce(
      (acc, r) => acc + r.score.factualityScore,
      0
    );
    const avgFactualityScore =
      qaResults.length > 0
        ? Number((totalFactuality / qaResults.length).toFixed(1))
        : 0;
    const hallucinationCount = qaResults.filter(
      (r) => r.score.hasHallucination
    ).length;

    const toolResults = results.filter((r) => r.testType === 'tool');
    const toolTotalCount = toolResults.length;
    const toolPassCount = toolResults.filter((r) => r.toolResult?.isPass).length;
    const toolAccuracyPercent =
      toolTotalCount > 0 ? Math.round((toolPassCount / toolTotalCount) * 100) : 0;

    const totalLatency = results.reduce((acc, r) => acc + r.latencyMs, 0);
    const avgLatencyMs = Math.round(totalLatency / totalQuestions);

    const totalTtft = results.reduce(
      (acc, r) => acc + (r.ttftMs !== undefined ? r.ttftMs : r.latencyMs),
      0
    );
    const avgTtftMs = Math.round(totalTtft / totalQuestions);

    const totalTokens = results.reduce(
      (acc, r) => acc + (r.tokenUsage?.totalTokens || 0),
      0
    );
    const avgTokensPerCase = Math.round(totalTokens / totalQuestions);

    const categoryBreakdown: Record<string, CategoryMetric> = {};
    for (const r of results) {
      const cat = r.category;
      if (!categoryBreakdown[cat]) {
        categoryBreakdown[cat] = {
          category: cat,
          total: 0,
          passed: 0,
          passRatePercent: 0,
          avgFactuality: 0,
          hallucinationCount: 0,
          avgLatencyMs: 0,
          avgTtftMs: 0,
          avgTokens: 0,
        };
      }
      categoryBreakdown[cat].total += 1;
      if (r.score.isPass) {
        categoryBreakdown[cat].passed += 1;
      }
      if (r.score.hasHallucination) {
        categoryBreakdown[cat].hallucinationCount += 1;
      }
    }

    for (const cat of Object.keys(categoryBreakdown)) {
      const metric = categoryBreakdown[cat];
      metric.passRatePercent = Math.round((metric.passed / metric.total) * 100);
      const catResults = results.filter((r) => r.category === cat);
      const catFactualityTotal = catResults.reduce(
        (acc, r) => acc + r.score.factualityScore,
        0
      );
      metric.avgFactuality = Number(
        (catFactualityTotal / metric.total).toFixed(1)
      );

      const catLatencyTotal = catResults.reduce(
        (acc, r) => acc + r.latencyMs,
        0
      );
      metric.avgLatencyMs = Math.round(catLatencyTotal / metric.total);

      const catTtftTotal = catResults.reduce(
        (acc, r) => acc + (r.ttftMs !== undefined ? r.ttftMs : r.latencyMs),
        0
      );
      metric.avgTtftMs = Math.round(catTtftTotal / metric.total);

      const catTokensTotal = catResults.reduce(
        (acc, r) => acc + (r.tokenUsage?.totalTokens || 0),
        0
      );
      metric.avgTokens = Math.round(catTokensTotal / metric.total);
    }

    return {
      modelUsed,
      totalQuestions,
      passedCount,
      passRatePercent,
      avgFactualityScore,
      hallucinationCount,
      avgLatencyMs,
      avgTtftMs,
      totalTokens,
      avgTokensPerCase,
      toolPassCount,
      toolTotalCount,
      toolAccuracyPercent,
      categoryBreakdown,
    };
  }
}
