import { GoogleGenAI } from '@google/genai';

/**
 * Shared server-side Gemini client provider.
 */
export class GeminiClientProvider {
  private static instance: GoogleGenAI | null = null;

  static getClient(): GoogleGenAI {
    if (!this.instance) {
      const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
      if (!apiKey) {
        throw new Error('GEMINI_API_KEY is not configured on the server.');
      }
      this.instance = new GoogleGenAI({
        apiKey,
        apiVersion: 'v1beta',
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    }
    return this.instance;
  }
}
