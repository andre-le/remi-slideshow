/**
 * Configuration and registry for supported Gemini Live audio models.
 * Enables zero-friction switching between Gemini 3.1 Flash Live and previous preview models.
 */

export interface LiveModelOption {
  id: string;
  name: string;
  generation: string;
  tag: string;
  description: string;
  isDefault?: boolean;
}

export class LiveModelRegistry {
  private static readonly models: LiveModelOption[] = [
    {
      id: 'gemini-2.5-flash-native-audio-preview-09-2025',
      name: 'Gemini 2.5 Flash Native Audio',
      generation: '2.5',
      tag: 'Stable Live Audio',
      description: 'Stable native audio streaming benchmark model for memory slideshow dialog.',
      isDefault: true,
    },
    {
      id: 'gemini-2.5-flash-native-audio-preview-12-2025',
      name: 'Gemini 2.5 Flash Live (12-2025)',
      generation: '2.5',
      tag: '12-2025 Preview',
      description: 'Updated 2.5 native audio conversational checkpoint with sub-second latency.',
    },
    {
      id: 'gemini-3.1-flash-live-preview',
      name: 'Gemini 3.1 Flash Live',
      generation: '3.1',
      tag: 'Experimental Live',
      description: 'Next-gen Gemini 3.1 native audio streaming model with advanced voice expressiveness.',
    },
  ];

  /**
   * Retrieves all supported Live audio models.
   */
  static getModels(): LiveModelOption[] {
    return [...this.models];
  }

  /**
   * Returns the designated default Live model identifier.
   */
  static getDefaultModel(): string {
    const defaultModel = this.models.find((m) => m.isDefault);
    return defaultModel ? defaultModel.id : this.models[0].id;
  }

  /**
   * Returns model metadata by ID with safe fallback.
   */
  static getModel(id: string): LiveModelOption {
    const found = this.models.find((m) => m.id === id);
    if (found) return found;
    return {
      id,
      name: id,
      generation: 'Custom',
      tag: 'Custom',
      description: 'Custom Live API model identifier',
    };
  }

  /**
   * Checks whether a model ID is registered.
   */
  static isValidModel(id: string): boolean {
    return this.models.some((m) => m.id === id);
  }
}
