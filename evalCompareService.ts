import type { QuestionEvalResult } from './evalTypes';
import type { StoredEvalRun } from './evalStore';
import { LiveModelRegistry } from './liveModelConfig';

export type ComparisonWinner = 'left' | 'right' | 'tie';
export type OverallVerdict = ComparisonWinner | 'incomplete';

export interface MetricComparisonRow {
  label: string;
  leftDisplay: string;
  rightDisplay: string;
  deltaDisplay: string;
  winner: ComparisonWinner;
  higherIsBetter: boolean;
}

export interface CategoryComparisonRow {
  category: string;
  leftPassRate: number;
  rightPassRate: number;
  leftPassedTotal: string;
  rightPassedTotal: string;
  leftFactuality: number;
  rightFactuality: number;
  leftTtftMs: number;
  rightTtftMs: number;
  leftHallucinations: number;
  rightHallucinations: number;
  winner: ComparisonWinner;
}

export interface QuestionComparisonItem {
  id: string;
  question: string;
  category: string;
  testType: 'qa' | 'tool';
  left: QuestionEvalResult | null;
  right: QuestionEvalResult | null;
  outcome: 'both-pass' | 'left-only' | 'right-only' | 'both-fail' | 'single';
}

export interface ModelComparisonReport {
  leftModelId: string;
  rightModelId: string;
  leftModelName: string;
  rightModelName: string;
  modeMismatch: boolean;
  countMismatch: boolean;
  isComparable: boolean;
  overallWinner: OverallVerdict;
  headline: string;
  reasons: string[];
  metrics: MetricComparisonRow[];
  categories: CategoryComparisonRow[];
  questions: QuestionComparisonItem[];
}

/**
 * Service class that compares two evaluated Gemini Live models (2.5 vs 3.1)
 * across accuracy, groundedness, tool execution, streaming TTFT latency, and token cost.
 */
export class EvalComparisonService {
  static readonly MODEL_2_5 = 'gemini-2.5-flash-native-audio-preview-09-2025';
  static readonly MODEL_3_1 = 'gemini-3.1-flash-live-preview';

  static compare(leftRun: StoredEvalRun, rightRun: StoredEvalRun): ModelComparisonReport {
    const leftName = LiveModelRegistry.getModel(leftRun.modelId).name;
    const rightName = LiveModelRegistry.getModel(rightRun.modelId).name;
    const sA = leftRun.summary;
    const sB = rightRun.summary;

    const metrics: MetricComparisonRow[] = [
      this.buildMetricRow(
        'Pass Rate',
        sA.passRatePercent,
        sB.passRatePercent,
        (v) => `${v}%`,
        (d) => `${d > 0 ? '+' : ''}${d}%`,
        true
      ),
      this.buildMetricRow(
        'Avg Factuality',
        sA.avgFactualityScore,
        sB.avgFactualityScore,
        (v) => `${v} / 5`,
        (d) => `${d > 0 ? '+' : ''}${d.toFixed(1)}`,
        true
      ),
      this.buildMetricRow(
        'Hallucinations',
        sA.hallucinationCount,
        sB.hallucinationCount,
        (v) => `${v}`,
        (d) => `${d > 0 ? '+' : ''}${d}`,
        false
      ),
      ...(sA.toolTotalCount > 0 || sB.toolTotalCount > 0
        ? [
            this.buildMetricRow(
              'Tool Accuracy',
              sA.toolAccuracyPercent,
              sB.toolAccuracyPercent,
              (v) => `${v}%`,
              (d) => `${d > 0 ? '+' : ''}${d}%`,
              true
            ),
          ]
        : []),
      this.buildMetricRow(
        'Avg TTFT',
        sA.avgTtftMs,
        sB.avgTtftMs,
        (v) => `${v}ms`,
        (d) => `${d > 0 ? '+' : ''}${d}ms`,
        false
      ),
      this.buildMetricRow(
        'Avg Turn Latency',
        sA.avgLatencyMs,
        sB.avgLatencyMs,
        (v) => `${(v / 1000).toFixed(2)}s`,
        (d) => `${d > 0 ? '+' : ''}${(d / 1000).toFixed(2)}s`,
        false
      ),
      this.buildMetricRow(
        'Avg Tokens / Case',
        sA.avgTokensPerCase,
        sB.avgTokensPerCase,
        (v) => v.toLocaleString(),
        (d) => `${d > 0 ? '+' : ''}${Math.round(d).toLocaleString()}`,
        false
      ),
    ];

    const allCategories = Array.from(
      new Set([
        ...Object.keys(sA.categoryBreakdown || {}),
        ...Object.keys(sB.categoryBreakdown || {}),
      ])
    );

    const categories: CategoryComparisonRow[] = allCategories.map((cat) => {
      const mA = sA.categoryBreakdown[cat];
      const mB = sB.categoryBreakdown[cat];
      const leftPass = mA?.passRatePercent ?? 0;
      const rightPass = mB?.passRatePercent ?? 0;
      const leftFact = mA?.avgFactuality ?? 0;
      const rightFact = mB?.avgFactuality ?? 0;
      const leftTtft = mA?.avgTtftMs ?? 0;
      const rightTtft = mB?.avgTtftMs ?? 0;

      let winner: ComparisonWinner = 'tie';
      if (mA && mB) {
        if (leftPass !== rightPass) {
          winner = leftPass > rightPass ? 'left' : 'right';
        } else if (leftFact !== rightFact) {
          winner = leftFact > rightFact ? 'left' : 'right';
        } else if (leftTtft !== rightTtft) {
          winner = leftTtft < rightTtft ? 'left' : 'right';
        }
      }

      return {
        category: cat,
        leftPassRate: leftPass,
        rightPassRate: rightPass,
        leftPassedTotal: mA ? `${mA.passed}/${mA.total}` : '—',
        rightPassedTotal: mB ? `${mB.passed}/${mB.total}` : '—',
        leftFactuality: leftFact,
        rightFactuality: rightFact,
        leftTtftMs: leftTtft,
        rightTtftMs: rightTtft,
        leftHallucinations: mA?.hallucinationCount ?? 0,
        rightHallucinations: mB?.hallucinationCount ?? 0,
        winner,
      };
    });

    const mapA = new Map(leftRun.results.map((r) => [r.id, r]));
    const mapB = new Map(rightRun.results.map((r) => [r.id, r]));
    const allIds = Array.from(new Set([...mapA.keys(), ...mapB.keys()]));

    const questions: QuestionComparisonItem[] = allIds.map((id) => {
      const left = mapA.get(id) || null;
      const right = mapB.get(id) || null;
      const ref = left || right!;
      let outcome: QuestionComparisonItem['outcome'] = 'single';
      if (left && right) {
        if (left.score.isPass && right.score.isPass) outcome = 'both-pass';
        else if (left.score.isPass && !right.score.isPass) outcome = 'left-only';
        else if (!left.score.isPass && right.score.isPass) outcome = 'right-only';
        else outcome = 'both-fail';
      }
      return {
        id,
        question: ref.question,
        category: ref.category,
        testType: ref.testType,
        left,
        right,
        outcome,
      };
    });

    const modeMismatch = leftRun.mode !== rightRun.mode;
    const countMismatch =
      leftRun.results.length !== rightRun.results.length ||
      leftRun.results.length === 0 ||
      rightRun.results.length === 0;
    const commonIds = allIds.filter((id) => mapA.has(id) && mapB.has(id));
    const hasSameQuestions =
      leftRun.results.length > 0 &&
      rightRun.results.length > 0 &&
      commonIds.length === leftRun.results.length &&
      commonIds.length === rightRun.results.length;
    const isComparable = !modeMismatch && !countMismatch && hasSameQuestions;

    const recommendation = this.computeRecommendation(
      leftRun,
      rightRun,
      leftName,
      rightName,
      isComparable,
      questions
    );

    return {
      leftModelId: leftRun.modelId,
      rightModelId: rightRun.modelId,
      leftModelName: leftName,
      rightModelName: rightName,
      modeMismatch,
      countMismatch,
      isComparable,
      overallWinner: recommendation.winner,
      headline: recommendation.headline,
      reasons: recommendation.reasons,
      metrics,
      categories,
      questions,
    };
  }

  private static buildMetricRow(
    label: string,
    leftVal: number,
    rightVal: number,
    format: (val: number) => string,
    formatDelta: (delta: number) => string,
    higherIsBetter: boolean
  ): MetricComparisonRow {
    const delta = Number((rightVal - leftVal).toFixed(2));
    let winner: ComparisonWinner = 'tie';
    if (leftVal !== rightVal) {
      if (higherIsBetter) {
        winner = rightVal > leftVal ? 'right' : 'left';
      } else {
        winner = rightVal < leftVal ? 'right' : 'left';
      }
    }

    return {
      label,
      leftDisplay: format(leftVal),
      rightDisplay: format(rightVal),
      deltaDisplay: delta === 0 ? '0' : `${formatDelta(delta)} (3.1 vs 2.5)`,
      winner,
      higherIsBetter,
    };
  }

  private static computeRecommendation(
    leftRun: StoredEvalRun,
    rightRun: StoredEvalRun,
    leftName: string,
    rightName: string,
    isComparable: boolean,
    questions: QuestionComparisonItem[]
  ): { winner: OverallVerdict; headline: string; reasons: string[] } {
    const sA = leftRun.summary;
    const sB = rightRun.summary;
    const reasons: string[] = [];

    if (!isComparable) {
      reasons.push(
        `${leftName} evaluated ${leftRun.results.length} test${leftRun.results.length === 1 ? '' : 's'} (suite: ${leftRun.mode}), whereas ${rightName} evaluated ${rightRun.results.length} test${rightRun.results.length === 1 ? '' : 's'} (suite: ${rightRun.mode}).`
      );
      const overlapping = questions.filter((q) => q.left && q.right);
      if (overlapping.length > 0) {
        const leftPassed = overlapping.filter((q) => q.left!.score.isPass).length;
        const rightPassed = overlapping.filter((q) => q.right!.score.isPass).length;
        const leftPct = Math.round((leftPassed / overlapping.length) * 100);
        const rightPct = Math.round((rightPassed / overlapping.length) * 100);
        reasons.push(
          `On the ${overlapping.length} shared test${overlapping.length === 1 ? '' : 's'}: ${leftName} passed ${leftPassed}/${overlapping.length} (${leftPct}%) vs ${rightName} ${rightPassed}/${overlapping.length} (${rightPct}%).`
        );
      }
      reasons.push(
        'Cannot declare an overall winner from mismatched or incomplete runs. Re-run Head-to-Head Comparison for an apples-to-apples benchmark.'
      );
      return {
        winner: 'incomplete',
        headline: 'Comparison Incomplete — Unequal Suites or Test Counts',
        reasons,
      };
    }

    // Primary axis: Pass Rate, then Hallucinations, then Factuality, then TTFT latency
    let winner: ComparisonWinner = 'tie';

    if (sA.passRatePercent !== sB.passRatePercent) {
      winner = sB.passRatePercent > sA.passRatePercent ? 'right' : 'left';
      const diff = Math.abs(sB.passRatePercent - sA.passRatePercent);
      const leadName = winner === 'right' ? rightName : leftName;
      reasons.push(`${leadName} achieved a +${diff}% higher overall pass rate.`);
    } else if (sA.hallucinationCount !== sB.hallucinationCount) {
      winner = sB.hallucinationCount < sA.hallucinationCount ? 'right' : 'left';
      const diff = Math.abs(sB.hallucinationCount - sA.hallucinationCount);
      const leadName = winner === 'right' ? rightName : leftName;
      reasons.push(`${leadName} produced ${diff} fewer hallucination${diff === 1 ? '' : 's'}.`);
    } else if (sA.avgFactualityScore !== sB.avgFactualityScore) {
      winner = sB.avgFactualityScore > sA.avgFactualityScore ? 'right' : 'left';
      const leadName = winner === 'right' ? rightName : leftName;
      reasons.push(
        `${leadName} scored higher on factuality (${Math.max(sA.avgFactualityScore, sB.avgFactualityScore)}/5 vs ${Math.min(sA.avgFactualityScore, sB.avgFactualityScore)}/5).`
      );
    } else if (sA.avgTtftMs !== sB.avgTtftMs) {
      winner = sB.avgTtftMs < sA.avgTtftMs ? 'right' : 'left';
      const leadName = winner === 'right' ? rightName : leftName;
      const diff = Math.abs(sB.avgTtftMs - sA.avgTtftMs);
      reasons.push(`Both models matched on accuracy, and ${leadName} was ${diff}ms faster to first transcript.`);
    }

    // Add secondary trade-off insights
    if (sA.avgTtftMs !== sB.avgTtftMs) {
      const fasterName = sB.avgTtftMs < sA.avgTtftMs ? rightName : leftName;
      const diff = Math.abs(sB.avgTtftMs - sA.avgTtftMs);
      if (diff >= 50) {
        reasons.push(`Latency: ${fasterName} responded ${diff}ms faster on average TTFT.`);
      }
    }

    if (sA.toolTotalCount > 0 && sB.toolTotalCount > 0 && sA.toolAccuracyPercent !== sB.toolAccuracyPercent) {
      const betterToolName = sB.toolAccuracyPercent > sA.toolAccuracyPercent ? rightName : leftName;
      reasons.push(
        `Tool Calling: ${betterToolName} led on tool execution (${Math.max(sA.toolAccuracyPercent, sB.toolAccuracyPercent)}% vs ${Math.min(sA.toolAccuracyPercent, sB.toolAccuracyPercent)}%).`
      );
    }

    if (sA.avgTokensPerCase > 0 && sB.avgTokensPerCase > 0 && sA.avgTokensPerCase !== sB.avgTokensPerCase) {
      const leanerName = sB.avgTokensPerCase < sA.avgTokensPerCase ? rightName : leftName;
      const diff = Math.abs(sB.avgTokensPerCase - sA.avgTokensPerCase);
      reasons.push(`Efficiency: ${leanerName} used ~${diff.toLocaleString()} fewer tokens per test case.`);
    }

    const headline =
      winner === 'right'
        ? `Recommended: ${rightName} (3.1)`
        : winner === 'left'
        ? `Recommended: ${leftName} (2.5)`
        : 'Tie: Both models performed evenly overall';

    return { winner, headline, reasons };
  }

  static downloadComparisonJson(report: ModelComparisonReport): void {
    const jsonString = JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        reportTitle: 'Gemini 2.5 vs 3.1 Live Model Comparison Report',
        ...report,
      },
      null,
      2
    );
    const blob = new Blob([jsonString], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const dateFormatted = new Date().toISOString().replace(/[:.]/g, '-');
    const a = document.createElement('a');
    a.href = url;
    a.download = `voice-eval-compare-2.5-vs-3.1-${dateFormatted}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }
}
