import type { ImageInfo } from './evalTypes';
import { GeminiApiClient } from './liveApiClient';

export type { ImageInfo };

/**
 * Analyzes an image via the server-side Gemini endpoint to provide a concise description.
 */
export async function analyzeImage(
  mimeType: string,
  base64: string
): Promise<string> {
  try {
    return await GeminiApiClient.analyzeImage(mimeType, base64);
  } catch (err) {
    console.error('Image analysis failed:', err);
    return 'Error: AI analysis failed for this image.';
  }
}

/**
 * Converts a File object to a base64 string.
 */
export async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64String = (reader.result as string).split(',')[1];
      resolve(base64String);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/**
 * Fetches a URL and converts it to a base64 string and mimeType.
 */
export async function urlToBase64(
  url: string
): Promise<{ base64: string; mimeType: string }> {
  const response = await fetch(url);
  const blob = await response.blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64String = (reader.result as string).split(',')[1];
      resolve({ base64: base64String, mimeType: blob.type });
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}
