import { LitElement, html, css } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import {
  EvalComparisonService,
  type ModelComparisonReport,
  type QuestionComparisonItem,
} from './evalCompareService';
import { EvalRunStore, type StoredEvalRun } from './evalStore';
import type { EvalMode, QuestionEvalResult } from './evalTypes';
import { LiveModelRegistry } from './liveModelConfig';
import { VoiceEvalRunner } from './voiceEvalRunner';

type QuestionFilter = 'all' | 'disagreements' | 'both-fail';

/**
 * GdmEvalCompare Web Component
 *
 * Dedicated side-by-side comparison panel for benchmarking and comparing
 * Gemini 2.5 Flash Native Audio vs Gemini 3.1 Flash Live across accuracy,
 * groundedness, tool calling, streaming TTFT latency, and token efficiency.
 */
@customElement('gdm-eval-compare')
export class GdmEvalCompare extends LitElement {
  @state() private isOpen = false;
  @state() private isRunning = false;
  @state() private status = 'Ready to compare';
  @state() private activeRunModel: string | null = null;
  @state() private currentQuestionText = '';
  @state() private currentTranscription = '';
  @state() private currentTtftMs: number | null = null;
  @state() private selectedMode: EvalMode = 'all';
  @state() private questionFilter: QuestionFilter = 'all';
  @state() private runs: Record<string, StoredEvalRun> = EvalRunStore.getRuns();
  @state() private switchedModelNotice: string | null = null;

  private unsubscribeStore: (() => void) | null = null;
  private unsubscribePanel: (() => void) | null = null;

  static styles = css`
    :host {
      display: block;
      position: fixed;
      top: 20px;
      right: 74px;
      z-index: 1001;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    }

    .toggle-btn {
      position: absolute;
      top: 0;
      right: 0;
      background: linear-gradient(135deg, #7c3aed, #4f46e5);
      color: white;
      border: 1px solid rgba(255, 255, 255, 0.22);
      border-radius: 50%;
      width: 44px;
      height: 44px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
      font-size: 18px;
      transition: transform 0.2s ease, background 0.2s ease;
    }

    .toggle-btn:hover {
      transform: scale(1.05);
      background: linear-gradient(135deg, #8b5cf6, #6366f1);
    }

    .panel {
      position: relative;
      top: 52px;
      right: -54px;
      width: min(820px, calc(100vw - 40px));
      max-height: calc(100vh - 90px);
      padding: 22px;
      color: #f3f4f6;
      background: rgba(16, 16, 24, 0.97);
      border: 1px solid rgba(255, 255, 255, 0.12);
      border-radius: 16px;
      box-shadow: 0 22px 54px rgba(0, 0, 0, 0.78);
      overflow-y: auto;
      backdrop-filter: blur(20px);
      box-sizing: border-box;
    }

    .panel-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 14px;
      padding-bottom: 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      flex-wrap: wrap;
    }

    .panel-title {
      font-size: 18px;
      font-weight: 700;
      color: #ffffff;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .status-badge {
      display: inline-block;
      font-size: 11px;
      padding: 4px 10px;
      border-radius: 9999px;
      background: rgba(139, 92, 246, 0.14);
      color: #ddd6fe;
      border: 1px solid rgba(139, 92, 246, 0.35);
      max-width: 340px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .section-label {
      font-size: 11px;
      font-weight: 600;
      color: #9ca3af;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 6px;
    }

    .mode-selector {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(115px, 1fr));
      gap: 6px;
      margin-bottom: 12px;
    }

    .mode-btn {
      padding: 7px 9px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.03);
      color: #9ca3af;
      cursor: pointer;
      transition: all 0.2s ease;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
    }

    .mode-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.08);
      color: #ffffff;
    }

    .mode-btn.active {
      background: rgba(124, 58, 237, 0.22);
      border-color: #8b5cf6;
      color: #ffffff;
      box-shadow: 0 0 12px rgba(139, 92, 246, 0.28);
    }

    .mode-btn .mode-count {
      font-size: 10px;
      color: #c4b5fd;
    }

    .controls-row {
      display: flex;
      gap: 8px;
      align-items: center;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }

    .run-compare-btn {
      flex: 1;
      min-width: 240px;
      padding: 11px 18px;
      background: linear-gradient(135deg, #7c3aed, #4f46e5);
      color: #ffffff;
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-radius: 8px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 700;
      transition: transform 0.15s ease, background 0.2s ease;
      box-shadow: 0 4px 14px rgba(124, 58, 237, 0.35);
    }

    .run-compare-btn:hover:not(:disabled) {
      transform: translateY(-1px);
      background: linear-gradient(135deg, #8b5cf6, #6366f1);
    }

    .run-compare-btn:disabled {
      background: #374151;
      color: #9ca3af;
      cursor: not-allowed;
      box-shadow: none;
      transform: none;
    }

    .secondary-btn {
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      background: rgba(255, 255, 255, 0.05);
      color: #e5e7eb;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease;
    }

    .secondary-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.12);
    }

    .secondary-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .model-status-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 10px;
      margin-bottom: 14px;
    }

    .model-status-card {
      padding: 12px;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.08);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .model-status-card.winner-card {
      border-color: rgba(16, 185, 129, 0.55);
      background: rgba(16, 185, 129, 0.07);
    }

    .model-status-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }

    .model-status-name {
      font-size: 13px;
      font-weight: 700;
      color: #ffffff;
    }

    .gen-pill {
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 9999px;
      background: rgba(59, 130, 246, 0.18);
      color: #93c5fd;
      border: 1px solid rgba(59, 130, 246, 0.35);
    }

    .gen-pill.v3 {
      background: rgba(139, 92, 246, 0.2);
      color: #ddd6fe;
      border-color: rgba(139, 92, 246, 0.4);
    }

    .model-status-meta {
      font-size: 11px;
      color: #9ca3af;
    }

    .model-card-actions {
      display: flex;
      gap: 6px;
      margin-top: 2px;
      flex-wrap: wrap;
    }

    .mini-btn {
      padding: 5px 9px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      background: rgba(255, 255, 255, 0.06);
      color: #e5e7eb;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }

    .mini-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.14);
    }

    .mini-btn.use-btn {
      border-color: rgba(16, 185, 129, 0.45);
      background: rgba(16, 185, 129, 0.14);
      color: #6ee7b7;
    }

    .mini-btn.use-btn:hover {
      background: rgba(16, 185, 129, 0.25);
    }

    .mini-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .live-stream-box {
      margin-bottom: 14px;
      padding: 10px 12px;
      border-radius: 8px;
      background: rgba(124, 58, 237, 0.12);
      border: 1px solid rgba(139, 92, 246, 0.35);
      font-size: 12px;
      color: #ddd6fe;
    }

    .verdict-card {
      padding: 14px 16px;
      border-radius: 12px;
      background: linear-gradient(135deg, rgba(16, 185, 129, 0.14), rgba(37, 99, 235, 0.1));
      border: 1px solid rgba(16, 185, 129, 0.38);
      margin-bottom: 14px;
    }

    .verdict-card.tie {
      background: linear-gradient(135deg, rgba(59, 130, 246, 0.14), rgba(139, 92, 246, 0.12));
      border-color: rgba(96, 165, 250, 0.38);
    }

    .verdict-card.incomplete {
      background: linear-gradient(135deg, rgba(245, 158, 11, 0.16), rgba(217, 119, 6, 0.1));
      border-color: rgba(245, 158, 11, 0.45);
    }

    .verdict-headline {
      font-size: 15px;
      font-weight: 700;
      color: #ffffff;
      margin-bottom: 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .verdict-reasons {
      margin: 0;
      padding-left: 18px;
      font-size: 12px;
      color: #e5e7eb;
      line-height: 1.5;
    }

    .mismatch-banner {
      margin-bottom: 12px;
      padding: 8px 12px;
      border-radius: 8px;
      background: rgba(245, 158, 11, 0.12);
      border: 1px solid rgba(245, 158, 11, 0.35);
      color: #fcd34d;
      font-size: 11px;
    }

    .compare-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 14px;
      background: rgba(255, 255, 255, 0.025);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 10px;
      overflow: hidden;
      font-size: 12px;
    }

    .compare-table th,
    .compare-table td {
      padding: 9px 10px;
      text-align: left;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    }

    .compare-table th {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.4px;
      color: #9ca3af;
      background: rgba(255, 255, 255, 0.03);
    }

    .winner-cell {
      color: #34d399;
      font-weight: 700;
    }

    .winner-pill {
      display: inline-block;
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 9999px;
    }

    .winner-pill.left {
      background: rgba(59, 130, 246, 0.2);
      color: #93c5fd;
      border: 1px solid rgba(59, 130, 246, 0.4);
    }

    .winner-pill.right {
      background: rgba(139, 92, 246, 0.22);
      color: #ddd6fe;
      border: 1px solid rgba(139, 92, 246, 0.45);
    }

    .winner-pill.tie {
      background: rgba(255, 255, 255, 0.08);
      color: #9ca3af;
      border: 1px solid rgba(255, 255, 255, 0.14);
    }

    .category-compare-card {
      padding: 12px;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.025);
      border: 1px solid rgba(255, 255, 255, 0.08);
      margin-bottom: 14px;
    }

    .cat-row {
      padding: 8px 0;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
    }

    .cat-row:last-child {
      border-bottom: none;
    }

    .cat-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
      font-size: 12px;
      font-weight: 600;
    }

    .dual-bars {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      font-size: 11px;
    }

    .bar-track {
      width: 100%;
      height: 6px;
      background: rgba(255, 255, 255, 0.08);
      border-radius: 9999px;
      overflow: hidden;
      margin: 4px 0;
    }

    .bar-fill-25 {
      height: 100%;
      background: linear-gradient(90deg, #2563eb, #60a5fa);
      border-radius: 9999px;
    }

    .bar-fill-31 {
      height: 100%;
      background: linear-gradient(90deg, #7c3aed, #c4b5fd);
      border-radius: 9999px;
    }

    .filter-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 8px;
      flex-wrap: wrap;
    }

    .filter-tabs {
      display: flex;
      gap: 6px;
    }

    .filter-tab {
      padding: 4px 10px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      background: rgba(255, 255, 255, 0.04);
      color: #9ca3af;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }

    .filter-tab.active {
      background: rgba(124, 58, 237, 0.22);
      border-color: #8b5cf6;
      color: #ffffff;
    }

    .question-diff-card {
      padding: 12px;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.025);
      border: 1px solid rgba(255, 255, 255, 0.08);
      margin-bottom: 10px;
    }

    .question-diff-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;
      font-size: 11px;
      flex-wrap: wrap;
    }

    .question-diff-prompt {
      font-size: 13px;
      font-weight: 600;
      color: #ffffff;
      margin-bottom: 8px;
    }

    .side-by-side {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }

    .response-pane {
      padding: 9px 10px;
      border-radius: 8px;
      background: rgba(0, 0, 0, 0.3);
      border: 1px solid rgba(255, 255, 255, 0.07);
      font-size: 11px;
      line-height: 1.45;
    }

    .pane-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 5px;
      font-weight: 700;
    }

    .pass-badge {
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 10px;
      font-weight: 700;
    }

    .pass-badge.pass {
      background: rgba(16, 185, 129, 0.2);
      color: #34d399;
      border: 1px solid rgba(16, 185, 129, 0.4);
    }

    .pass-badge.fail {
      background: rgba(239, 68, 68, 0.2);
      color: #f87171;
      border: 1px solid rgba(239, 68, 68, 0.4);
    }

    .empty-state {
      padding: 20px;
      border-radius: 10px;
      background: rgba(255, 255, 255, 0.025);
      border: 1px dashed rgba(255, 255, 255, 0.15);
      text-align: center;
      font-size: 12px;
      color: #9ca3af;
      line-height: 1.5;
    }

    @media (max-width: 680px) {
      .model-status-grid,
      .dual-bars,
      .side-by-side {
        grid-template-columns: 1fr;
      }
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.runs = EvalRunStore.getRuns();
    this.unsubscribeStore = EvalRunStore.subscribe((updatedRuns) => {
      this.runs = updatedRuns;
    });
    this.unsubscribePanel = EvalRunStore.subscribePanelSwitch((openedPanel) => {
      if (openedPanel !== 'compare') {
        this.isOpen = false;
      }
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubscribeStore?.();
    this.unsubscribePanel?.();
  }

  private toggleOpen() {
    this.isOpen = !this.isOpen;
    if (this.isOpen) {
      EvalRunStore.notifyPanelOpened('compare');
    }
  }

  private async runSingleModel(modelId: string, runPrefix = '') {
    const modelName = LiveModelRegistry.getModel(modelId).name;
    const prefix = runPrefix ? `${runPrefix} ` : '';
    this.activeRunModel = modelId;
    this.currentQuestionText = '';
    this.currentTranscription = '';
    this.currentTtftMs = null;
    this.status = `${prefix}Starting ${modelName}...`;

    let progressTag = '';
    const runner = new VoiceEvalRunner(modelId);
    const results: QuestionEvalResult[] = await runner.run(
      {
        onStatusUpdate: (s) => {
          this.status = `${prefix}[${modelName}${progressTag}] ${s}`;
        },
        onQuestionStart: (q, index, total) => {
          progressTag = ` • Q ${index + 1}/${total}`;
          this.currentQuestionText = q.question;
          this.currentTranscription = '';
          this.currentTtftMs = null;
        },
        onTranscriptChunk: (chunk, ttftMs) => {
          this.currentTranscription += chunk;
          if (ttftMs !== undefined) {
            this.currentTtftMs = ttftMs;
          }
        },
        onQuestionComplete: (result) => {
          this.currentQuestionText = '';
          this.currentTranscription = '';
          this.currentTtftMs = null;
          void result;
        },
      },
      this.selectedMode,
      modelId
    );

    if (results.length > 0) {
      const summary = VoiceEvalRunner.calculateSummary(results, modelId);
      EvalRunStore.saveRun({
        modelId,
        mode: this.selectedMode,
        completedAt: new Date().toISOString(),
        summary,
        results,
      });
    }
  }

  private async runHeadToHead() {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      await this.runSingleModel(EvalComparisonService.MODEL_2_5, '[1/2]');
      await this.runSingleModel(EvalComparisonService.MODEL_3_1, '[2/2]');
      this.status = 'Comparison complete!';
    } catch (err) {
      console.error('Head-to-head comparison failed:', err);
      this.status = `Comparison failed: ${(err as Error).message || err}`;
    } finally {
      this.isRunning = false;
      this.activeRunModel = null;
      this.currentQuestionText = '';
      this.currentTranscription = '';
      this.currentTtftMs = null;
    }
  }

  private async runOnly(modelId: string) {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      await this.runSingleModel(modelId);
      this.status = `${LiveModelRegistry.getModel(modelId).name} updated`;
    } catch (err) {
      console.error('Single model run failed:', err);
      this.status = `Run failed: ${(err as Error).message || err}`;
    } finally {
      this.isRunning = false;
      this.activeRunModel = null;
      this.currentQuestionText = '';
      this.currentTranscription = '';
      this.currentTtftMs = null;
    }
  }

  private useModelInVoiceChat(modelId: string) {
    const app = document.querySelector('gdm-app') as
      | (HTMLElement & { switchModel?: (id: string) => Promise<void> })
      | null;
    if (app?.switchModel) {
      void app.switchModel(modelId);
      this.switchedModelNotice = LiveModelRegistry.getModel(modelId).name;
      setTimeout(() => {
        this.switchedModelNotice = null;
      }, 2500);
    }
  }

  private filterQuestions(items: QuestionComparisonItem[]): QuestionComparisonItem[] {
    if (this.questionFilter === 'disagreements') {
      return items.filter(
        (item) => item.outcome === 'left-only' || item.outcome === 'right-only'
      );
    }
    if (this.questionFilter === 'both-fail') {
      return items.filter((item) => item.outcome === 'both-fail');
    }
    return items;
  }

  private renderModelStatusCard(
    modelId: string,
    generationLabel: string,
    run: StoredEvalRun | null,
    isWinner: boolean
  ) {
    const model = LiveModelRegistry.getModel(modelId);
    const isRunningThis = this.isRunning && this.activeRunModel === modelId;
    return html`
      <div class="model-status-card ${isWinner ? 'winner-card' : ''}">
        <div class="model-status-top">
          <span class="model-status-name">
            ${model.generation === '3.1' ? '🚀' : '⚡'} ${model.name}
            ${isWinner ? ' 🏆' : ''}
          </span>
          <span class="gen-pill ${model.generation === '3.1' ? 'v3' : ''}">
            ${generationLabel}
          </span>
        </div>
        <div class="model-status-meta">
          ${isRunningThis
            ? '⏳ Currently evaluating...'
            : run
            ? `Suite: ${run.mode} • ${run.results.length} tests • ${run.summary.passRatePercent}% pass • ${run.summary.avgTtftMs}ms TTFT`
            : 'No saved evaluation yet — run below or in 📊 panel.'}
        </div>
        <div class="model-card-actions">
          <button
            class="mini-btn"
            @click=${() => this.runOnly(modelId)}
            ?disabled=${this.isRunning}
          >
            ${run ? `↻ Re-run ${generationLabel}` : `▶ Run ${generationLabel}`}
          </button>
          <button
            class="mini-btn use-btn"
            @click=${() => this.useModelInVoiceChat(modelId)}
          >
            🎙️ Use in Voice Chat
          </button>
        </div>
      </div>
    `;
  }

  private renderReport(report: ModelComparisonReport) {
    const filteredQuestions = this.filterQuestions(report.questions);
    const disagreementCount = report.questions.filter(
      (q) => q.outcome === 'left-only' || q.outcome === 'right-only'
    ).length;
    const bothFailCount = report.questions.filter(
      (q) => q.outcome === 'both-fail'
    ).length;

    return html`
      ${!report.isComparable || report.modeMismatch || report.countMismatch
        ? html`
            <div class="mismatch-banner">
              ⚠️ The saved runs cover unequal suites or test counts. Click <strong>Run Head-to-Head Comparison</strong> above for a direct apples-to-apples benchmark on the same suite.
            </div>
          `
        : ''}

      <!-- Overall Recommendation -->
      <div
        class="verdict-card ${report.overallWinner === 'incomplete'
          ? 'incomplete'
          : report.overallWinner === 'tie'
          ? 'tie'
          : ''}"
      >
        <div class="verdict-headline">
          <span>
            ${report.overallWinner === 'incomplete'
              ? '⚠️'
              : report.overallWinner === 'tie'
              ? '🤝'
              : '🏆'}
            ${report.headline}
          </span>
          <button
            class="mini-btn"
            @click=${() => EvalComparisonService.downloadComparisonJson(report)}
            title="Export head-to-head comparison JSON"
          >
            📥 Export Comparison
          </button>
        </div>
        <ul class="verdict-reasons">
          ${report.reasons.map((reason) => html`<li>${reason}</li>`)}
        </ul>
      </div>

      <!-- Side-by-Side Metric Table -->
      <div class="section-label">Key Metrics Comparison</div>
      <table class="compare-table">
        <thead>
          <tr>
            <th>Metric</th>
            <th>⚡ Gemini 2.5</th>
            <th>🚀 Gemini 3.1</th>
            <th>Winner</th>
          </tr>
        </thead>
        <tbody>
          ${report.metrics.map(
            (m) => html`
              <tr>
                <td><strong>${m.label}</strong></td>
                <td class="${m.winner === 'left' ? 'winner-cell' : ''}">
                  ${m.leftDisplay}
                </td>
                <td class="${m.winner === 'right' ? 'winner-cell' : ''}">
                  ${m.rightDisplay}
                </td>
                <td>
                  <span class="winner-pill ${m.winner}">
                    ${m.winner === 'left'
                      ? '2.5 Leads'
                      : m.winner === 'right'
                      ? '3.1 Leads'
                      : 'Tie'}
                  </span>
                </td>
              </tr>
            `
          )}
        </tbody>
      </table>

      <!-- Category Breakdown -->
      ${report.categories.length > 0
        ? html`
            <div class="section-label">Category-by-Category Comparison</div>
            <div class="category-compare-card">
              ${report.categories.map(
                (cat) => html`
                  <div class="cat-row">
                    <div class="cat-header">
                      <span>${cat.category}</span>
                      <span class="winner-pill ${cat.winner}">
                        ${cat.winner === 'left'
                          ? '2.5 Better'
                          : cat.winner === 'right'
                          ? '3.1 Better'
                          : 'Even'}
                      </span>
                    </div>
                    <div class="dual-bars">
                      <div>
                        <div style="display:flex; justify-content:space-between; color:#93c5fd;">
                          <span>2.5: <strong>${cat.leftPassRate}%</strong> (${cat.leftPassedTotal})</span>
                          <span>${cat.leftTtftMs}ms TTFT</span>
                        </div>
                        <div class="bar-track">
                          <div class="bar-fill-25" style="width:${cat.leftPassRate}%"></div>
                        </div>
                      </div>
                      <div>
                        <div style="display:flex; justify-content:space-between; color:#ddd6fe;">
                          <span>3.1: <strong>${cat.rightPassRate}%</strong> (${cat.rightPassedTotal})</span>
                          <span>${cat.rightTtftMs}ms TTFT</span>
                        </div>
                        <div class="bar-track">
                          <div class="bar-fill-31" style="width:${cat.rightPassRate}%"></div>
                        </div>
                      </div>
                    </div>
                  </div>
                `
              )}
            </div>
          `
        : ''}

      <!-- Per-Question Side-by-Side Breakdown -->
      <div class="filter-bar">
        <div class="section-label" style="margin:0;">
          Per-Question Breakdown (${filteredQuestions.length})
        </div>
        <div class="filter-tabs">
          <button
            class="filter-tab ${this.questionFilter === 'all' ? 'active' : ''}"
            @click=${() => (this.questionFilter = 'all')}
          >
            All (${report.questions.length})
          </button>
          <button
            class="filter-tab ${this.questionFilter === 'disagreements' ? 'active' : ''}"
            @click=${() => (this.questionFilter = 'disagreements')}
          >
            Disagreements (${disagreementCount})
          </button>
          <button
            class="filter-tab ${this.questionFilter === 'both-fail' ? 'active' : ''}"
            @click=${() => (this.questionFilter = 'both-fail')}
          >
            Both Failed (${bothFailCount})
          </button>
        </div>
      </div>

      ${filteredQuestions.map(
        (q) => html`
          <div class="question-diff-card">
            <div class="question-diff-header">
              <span style="color:#9ca3af; font-weight:600;">${q.category}</span>
              <span class="winner-pill ${
                q.outcome === 'left-only'
                  ? 'left'
                  : q.outcome === 'right-only'
                  ? 'right'
                  : 'tie'
              }">
                ${q.outcome === 'both-pass'
                  ? 'Both Passed'
                  : q.outcome === 'left-only'
                  ? '2.5 Passed / 3.1 Failed'
                  : q.outcome === 'right-only'
                  ? '3.1 Passed / 2.5 Failed'
                  : q.outcome === 'single'
                  ? 'Single Run Only'
                  : 'Both Failed'}
              </span>
            </div>
            <div class="question-diff-prompt">"${q.question}"</div>
            <div class="side-by-side">
              <div class="response-pane">
                <div class="pane-header">
                  <span style="color:#93c5fd;">⚡ Gemini 2.5</span>
                  ${q.left
                    ? html`
                        <span>
                          <span style="color:#38bdf8; margin-right:6px;">
                            ${q.left.ttftMs ?? q.left.latencyMs}ms
                          </span>
                          <span class="pass-badge ${q.left.score.isPass ? 'pass' : 'fail'}">
                            ${q.left.score.isPass ? 'PASS' : 'FAIL'}
                          </span>
                        </span>
                      `
                    : html`<span style="color:#6b7280;">N/A</span>`}
                </div>
                ${q.left
                  ? html`
                      <div style="color:#e5e7eb; margin-bottom:5px;">
                        ${q.left.answer || '(No speech transcribed)'}
                      </div>
                      <div style="color:#9ca3af; font-size:10px;">
                        Judge: ${q.left.score.reasoning}
                      </div>
                    `
                  : html`<div style="color:#6b7280;">Not run in this suite</div>`}
              </div>

              <div class="response-pane">
                <div class="pane-header">
                  <span style="color:#ddd6fe;">🚀 Gemini 3.1</span>
                  ${q.right
                    ? html`
                        <span>
                          <span style="color:#38bdf8; margin-right:6px;">
                            ${q.right.ttftMs ?? q.right.latencyMs}ms
                          </span>
                          <span class="pass-badge ${q.right.score.isPass ? 'pass' : 'fail'}">
                            ${q.right.score.isPass ? 'PASS' : 'FAIL'}
                          </span>
                        </span>
                      `
                    : html`<span style="color:#6b7280;">N/A</span>`}
                </div>
                ${q.right
                  ? html`
                      <div style="color:#e5e7eb; margin-bottom:5px;">
                        ${q.right.answer || '(No speech transcribed)'}
                      </div>
                      <div style="color:#9ca3af; font-size:10px;">
                        Judge: ${q.right.score.reasoning}
                      </div>
                    `
                  : html`<div style="color:#6b7280;">Not run in this suite</div>`}
              </div>
            </div>
          </div>
        `
      )}
    `;
  }

  render() {
    const run25 = this.runs[EvalComparisonService.MODEL_2_5] || null;
    const run31 = this.runs[EvalComparisonService.MODEL_3_1] || null;
    const report =
      run25 && run31 ? EvalComparisonService.compare(run25, run31) : null;

    return html`
      <button
        class="toggle-btn"
        @click=${this.toggleOpen}
        title="Compare Gemini 2.5 vs 3.1 Evaluations"
      >
        ${this.isOpen ? '✕' : '⚖️'}
      </button>

      ${this.isOpen
        ? html`
            <div class="panel">
              <div class="panel-header">
                <div class="panel-title">
                  <span>⚖️</span> Compare Evals: Gemini 2.5 vs 3.1
                </div>
                <span class="status-badge" title=${this.status}>
                  ${this.switchedModelNotice
                    ? `Switched Voice Chat to ${this.switchedModelNotice}`
                    : this.status}
                </span>
              </div>

              <div class="section-label">Select Benchmark Suite:</div>
              <div class="mode-selector">
                <button
                  class="mode-btn ${this.selectedMode === 'all' ? 'active' : ''}"
                  @click=${() => (this.selectedMode = 'all')}
                  ?disabled=${this.isRunning}
                >
                  <span>🌐 All Suites</span>
                  <span class="mode-count">19 Tests</span>
                </button>
                <button
                  class="mode-btn ${this.selectedMode === 'bio' ? 'active' : ''}"
                  @click=${() => (this.selectedMode = 'bio')}
                  ?disabled=${this.isRunning}
                >
                  <span>👤 Bio</span>
                  <span class="mode-count">3 Tests</span>
                </button>
                <button
                  class="mode-btn ${this.selectedMode === 'vqa' ? 'active' : ''}"
                  @click=${() => (this.selectedMode = 'vqa')}
                  ?disabled=${this.isRunning}
                >
                  <span>🖼️ VQA</span>
                  <span class="mode-count">4 Tests</span>
                </button>
                <button
                  class="mode-btn ${this.selectedMode === 'relational' ? 'active' : ''}"
                  @click=${() => (this.selectedMode = 'relational')}
                  ?disabled=${this.isRunning}
                >
                  <span>⏳ Multi-Hop</span>
                  <span class="mode-count">3 Tests</span>
                </button>
                <button
                  class="mode-btn ${this.selectedMode === 'negative' ? 'active' : ''}"
                  @click=${() => (this.selectedMode = 'negative')}
                  ?disabled=${this.isRunning}
                >
                  <span>🛡️ Negative</span>
                  <span class="mode-count">3 Tests</span>
                </button>
                <button
                  class="mode-btn ${this.selectedMode === 'tool' ? 'active' : ''}"
                  @click=${() => (this.selectedMode = 'tool')}
                  ?disabled=${this.isRunning}
                >
                  <span>🔧 Tools</span>
                  <span class="mode-count">6 Tests</span>
                </button>
              </div>

              <div class="controls-row">
                <button
                  class="run-compare-btn"
                  @click=${this.runHeadToHead}
                  ?disabled=${this.isRunning}
                >
                  ${this.isRunning
                    ? `⏳ Running ${LiveModelRegistry.getModel(this.activeRunModel || '').name}...`
                    : `⚖️ Run Head-to-Head Comparison (2.5 vs 3.1)`}
                </button>
                <button
                  class="secondary-btn"
                  @click=${() => EvalRunStore.clearRuns()}
                  ?disabled=${this.isRunning || (!run25 && !run31)}
                >
                  🗑️ Clear
                </button>
              </div>

              ${this.currentQuestionText
                ? html`
                    <div class="live-stream-box">
                      <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
                        <strong>🎤 ${LiveModelRegistry.getModel(this.activeRunModel || '').name}: "${this.currentQuestionText}"</strong>
                        ${this.currentTtftMs !== null
                          ? html`<span>⚡ TTFT: ${this.currentTtftMs}ms</span>`
                          : ''}
                      </div>
                      <div style="font-style:italic;">
                        ${this.currentTranscription || 'Waiting for audio transcript...'}
                      </div>
                    </div>
                  `
                : ''}

              <div class="model-status-grid">
                ${this.renderModelStatusCard(
                  EvalComparisonService.MODEL_2_5,
                  '2.5',
                  run25,
                  report?.overallWinner === 'left'
                )}
                ${this.renderModelStatusCard(
                  EvalComparisonService.MODEL_3_1,
                  '3.1',
                  run31,
                  report?.overallWinner === 'right'
                )}
              </div>

              ${report
                ? this.renderReport(report)
                : html`
                    <div class="empty-state">
                      Run <strong>Head-to-Head Comparison</strong> above (or evaluate both Gemini 2.5 and Gemini 3.1 individually) to view side-by-side accuracy, TTFT latency, category breakdowns, per-question diffs, and a model recommendation.
                    </div>
                  `}
            </div>
          `
        : ''}
    `;
  }
}
