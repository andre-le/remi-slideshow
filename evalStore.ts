import type { EvalMode, EvalRunSummary, QuestionEvalResult } from './evalTypes';
import { LiveModelRegistry } from './liveModelConfig';

export interface StoredEvalRun {
  modelId: string;
  mode: EvalMode;
  completedAt: string;
  summary: EvalRunSummary;
  results: QuestionEvalResult[];
}

type StoreListener = (runs: Record<string, StoredEvalRun>) => void;
type PanelListener = (openedPanel: 'eval' | 'compare') => void;

const STORAGE_KEY = 'remi_eval_runs_v1';

/**
 * Shared client store for caching evaluation runs per model across panels
 * and coordinating floating panel visibility.
 */
export class EvalRunStore {
  private static runs: Record<string, StoredEvalRun> = EvalRunStore.loadFromStorage();
  private static listeners = new Set<StoreListener>();
  private static panelListeners = new Set<PanelListener>();

  private static loadFromStorage(): Record<string, StoredEvalRun> {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as Record<string, StoredEvalRun>;
      const validRuns: Record<string, StoredEvalRun> = {};
      for (const [modelId, run] of Object.entries(parsed)) {
        if (LiveModelRegistry.isValidModel(modelId) && run?.summary && Array.isArray(run?.results)) {
          validRuns[modelId] = run;
        }
      }
      return validRuns;
    } catch {
      return {};
    }
  }

  private static persistToStorage(): void {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.runs));
    } catch {
      // Ignore storage quota errors
    }
  }

  static getRuns(): Record<string, StoredEvalRun> {
    return { ...this.runs };
  }

  static getRun(modelId: string): StoredEvalRun | null {
    return this.runs[modelId] || null;
  }

  static saveRun(run: StoredEvalRun): void {
    if (!LiveModelRegistry.isValidModel(run.modelId)) return;
    this.runs = {
      ...this.runs,
      [run.modelId]: run,
    };
    this.persistToStorage();
    const snapshot = this.getRuns();
    this.listeners.forEach((listener) => listener(snapshot));
  }

  static clearRuns(): void {
    this.runs = {};
    this.persistToStorage();
    this.listeners.forEach((listener) => listener({}));
  }

  static subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  static notifyPanelOpened(panel: 'eval' | 'compare'): void {
    this.panelListeners.forEach((listener) => listener(panel));
  }

  static subscribePanelSwitch(listener: PanelListener): () => void {
    this.panelListeners.add(listener);
    return () => {
      this.panelListeners.delete(listener);
    };
  }
}
