import { GoogleGenAI, Type } from '@google/genai';

export interface AskImagePayload {
  fileName: string;
  context: string;
  aiContext: string;
  mimeType: string;
  base64: string;
}

export interface ContextActionResult {
  functionCalls: Array<{
    name: string;
    args: Record<string, unknown>;
  }>;
}

/**
 * Server-side service handling image analysis, multimodal Q&A, and context action routing.
 */
export class ImageAnalyzerService {
  private client: GoogleGenAI;

  constructor(client: GoogleGenAI) {
    this.client = client;
  }

  async analyzeImage(mimeType: string, base64: string): Promise<string> {
    try {
      const analysisResponse = await this.client.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: {
          parts: [
            {
              text: 'Analyze and describe this image in a single, concise sentence for extra context in a voice conversation.',
            },
            {
              inlineData: {
                mimeType,
                data: base64,
              },
            },
          ],
        },
        config: {
          abortSignal: AbortSignal.timeout(20000),
        },
      });
      return analysisResponse.text || 'Error: AI analysis failed for this image.';
    } catch (err) {
      console.error('Image analysis failed:', err);
      return 'Error: AI analysis failed for this image.';
    }
  }

  async askAboutImages(prompt: string, images: AskImagePayload[]): Promise<string> {
    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

    parts.push({
      text: "You are an AI assistant. Use the following images and their provided contexts (both from the user and from a previous AI analysis) to answer the user's question.",
    });

    for (const info of images) {
      parts.push({
        text: `Context for image "${info.fileName}":\n- User-provided context: ${info.context}\n- AI analysis of the image: ${info.aiContext}`,
      });
      parts.push({
        inlineData: {
          mimeType: info.mimeType,
          data: info.base64,
        },
      });
    }

    parts.push({ text: `User's question: ${prompt}` });

    const response = await this.client.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: { parts },
    });

    return response.text || '';
  }

  async evaluateContextAction(
    modelText: string,
    currentImage: { fileName: string; context: string },
    availableFileNames: string[]
  ): Promise<ContextActionResult> {
    const tool = {
      functionDeclarations: [
        {
          name: 'updateImageContext',
          description: 'Updates the user-provided context for a specific image file.',
          parameters: {
            type: Type.OBJECT,
            properties: {
              fileName: {
                type: Type.STRING,
                description: 'The file name of the image to update.',
              },
              newContext: {
                type: Type.STRING,
                description:
                  'The new, updated context for the image, incorporating information from the conversation.',
              },
            },
            required: ['fileName', 'newContext'],
          },
        },
        {
          name: 'showImage',
          description:
            'Displays a specific image on the screen by its file name in response to a user request.',
          parameters: {
            type: Type.OBJECT,
            properties: {
              fileName: {
                type: Type.STRING,
                description: 'The file name of the image to display.',
              },
            },
            required: ['fileName'],
          },
        },
      ],
    };

    const availableImageFileNames = JSON.stringify(availableFileNames);
    const systemInstruction = `You are a function-calling AI that analyzes text to determine if an action should be taken. You have two functions available: 'updateImageContext' and 'showImage'.

1.  **'updateImageContext'**: Call this function if the input text explicitly states that context for an image will be updated. The text will typically start with "Okay, I'll update the context...".
    *   \`fileName\`: Use the file name of the image currently being discussed, which is "${currentImage.fileName}".
    *   \`newContext\`: Extract the new, updated context from the input text. The existing context is: "${currentImage.context}".

2.  **'showImage'**: Call this function if the input text indicates a request to show a specific photo (e.g., "Sure, here is the photo of the sunset.").
    *   \`fileName\`: From the list of available images, choose the file name that best matches the description in the input text.
    *   Available image files: ${availableImageFileNames}.

Analyze the input text and call the appropriate function with the correct arguments if an action is indicated. If not, do not call any function.`;

    const response = await this.client.models.generateContent({
      model: 'gemini-3.8-flash',
      contents: modelText,
      config: {
        systemInstruction,
        tools: [tool],
      },
    });

    const calls = (response.functionCalls || []).map((call) => ({
      name: call.name || '',
      args: (call.args as Record<string, unknown>) || {},
    }));

    return { functionCalls: calls };
  }
}
