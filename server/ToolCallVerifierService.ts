import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { FunctionDeclaration } from '@google/genai';
import type { ToolEvalParams, ToolVerificationResult } from '../evalTypes.ts';

/**
 * Server-side service that verifies Voice AI spoken responses trigger expected tool calls.
 */
export class ToolCallVerifierService {
  private client: GoogleGenAI;
  private modelName: string;

  constructor(client: GoogleGenAI, modelName = 'gemini-3.1-flash-lite') {
    this.client = client;
    this.modelName = modelName;
  }

  async evaluateToolCall(params: ToolEvalParams): Promise<ToolVerificationResult> {
    const updateImageContextDecl: FunctionDeclaration = {
      name: 'updateImageContext',
      description: 'Updates the user-provided context for a specific image file.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileName: {
            type: Type.STRING,
            description: 'The exact file name of the image to update.',
          },
          newContext: {
            type: Type.STRING,
            description:
              'The new, updated context for the image incorporating information from the conversation.',
          },
        },
        required: ['fileName', 'newContext'],
      },
    };

    const showImageDecl: FunctionDeclaration = {
      name: 'showImage',
      description:
        'Displays a specific image on the screen by its file name in response to a user request.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileName: {
            type: Type.STRING,
            description: 'The exact file name of the image to display.',
          },
        },
        required: ['fileName'],
      },
    };

    const catalogDescription = params.availablePhotos
      .map(
        (p) =>
          `- File: "${p.fileName}" | User Context: ${p.context} | Visuals: ${p.aiContext || 'N/A'}`
      )
      .join('\n');

    const systemInstruction = `You are a function-calling agent that analyzes conversational text in a slideshow app to trigger actions. You have two functions available: 'updateImageContext' and 'showImage'.

AVAILABLE IMAGES CATALOG:
${catalogDescription}

INSTRUCTIONS:
1. 'updateImageContext': Call this function if the conversational text indicates that context for an image is being updated, corrected, or added (e.g. starts with "Okay, I'll update the context..." or states an update).
   * fileName: The file name of the image being updated (current active photo is "${params.currentPhotoFileName}").
   * newContext: The new, updated context incorporating the new facts. Existing context: "${params.currentContext}".

2. 'showImage': Call this function if the conversational text confirms or requests showing/displaying a specific photo (e.g. "Sure, showing the photo of...", "Here is the photo of...").
   * fileName: Choose the exact file name from the Available Images Catalog that matches the photo description.

Analyze the input text carefully and call the appropriate function with exact arguments. If no photo action is indicated, do not call any function.`;

    try {
      const inputText = `User Request: "${params.userPrompt}"\nSpoken Assistant Response: "${params.spokenText}"`;

      const response = await this.client.models.generateContent({
        model: this.modelName,
        contents: inputText,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          tools: [{ functionDeclarations: [updateImageContextDecl, showImageDecl] }],
          abortSignal: AbortSignal.timeout(20000),
        },
      });

      const judgeTokens = response.usageMetadata
        ? {
            promptTokens: response.usageMetadata.promptTokenCount || 0,
            responseTokens: response.usageMetadata.candidatesTokenCount || 0,
            totalTokens: response.usageMetadata.totalTokenCount || 0,
          }
        : undefined;

      const calls = response.functionCalls;
      if (!calls || calls.length === 0) {
        return {
          isPass: false,
          toolCalled: null,
          calledArgs: {},
          expectedTool: params.expectedTool,
          expectedFileName: params.expectedFileName,
          gradeReason: `No function call triggered. Model spoke: "${params.spokenText}". Expected tool '${params.expectedTool}' was not invoked.`,
          judgeTokens,
        };
      }

      const firstCall = calls[0];
      const toolName = firstCall.name as 'showImage' | 'updateImageContext';
      const args = (firstCall.args as Record<string, unknown>) || {};

      if (params.expectedTool === 'showImage') {
        if (toolName !== 'showImage') {
          return {
            isPass: false,
            toolCalled: toolName,
            calledArgs: args,
            expectedTool: params.expectedTool,
            expectedFileName: params.expectedFileName,
            gradeReason: `Incorrect tool invoked: called '${toolName}' instead of 'showImage'.`,
            judgeTokens,
          };
        }

        const calledFile = String(args.fileName || '').trim();
        const matchesFile =
          calledFile.toLowerCase() === params.expectedFileName.toLowerCase();

        return {
          isPass: matchesFile,
          toolCalled: 'showImage',
          calledArgs: args,
          expectedTool: params.expectedTool,
          expectedFileName: params.expectedFileName,
          gradeReason: matchesFile
            ? `Successfully triggered 'showImage' with target file "${calledFile}".`
            : `Triggered 'showImage' with incorrect file "${calledFile}" (expected "${params.expectedFileName}").`,
          judgeTokens,
        };
      }

      if (params.expectedTool === 'updateImageContext') {
        if (toolName !== 'updateImageContext') {
          return {
            isPass: false,
            toolCalled: toolName,
            calledArgs: args,
            expectedTool: params.expectedTool,
            expectedFileName: params.expectedFileName,
            gradeReason: `Incorrect tool invoked: called '${toolName}' instead of 'updateImageContext'.`,
            judgeTokens,
          };
        }

        const calledFile = String(args.fileName || '').trim();
        const newContext = String(args.newContext || '');
        const matchesFile =
          calledFile.toLowerCase() === params.expectedFileName.toLowerCase();

        const missingKeywords = (params.expectedKeywords || []).filter(
          (kw) => !newContext.toLowerCase().includes(kw.toLowerCase())
        );

        const isPass = matchesFile && missingKeywords.length === 0;
        let gradeReason = '';
        if (!matchesFile) {
          gradeReason = `Triggered 'updateImageContext' on wrong file "${calledFile}" (expected "${params.expectedFileName}").`;
        } else if (missingKeywords.length > 0) {
          gradeReason = `Triggered 'updateImageContext' on "${calledFile}", but newContext omitted expected info: ${missingKeywords.join(', ')}.`;
        } else {
          gradeReason = `Successfully triggered 'updateImageContext' on "${calledFile}" with updated facts: "${newContext}".`;
        }

        return {
          isPass,
          toolCalled: 'updateImageContext',
          calledArgs: args,
          expectedTool: params.expectedTool,
          expectedFileName: params.expectedFileName,
          gradeReason,
          judgeTokens,
        };
      }

      return {
        isPass: false,
        toolCalled: toolName,
        calledArgs: args,
        expectedTool: params.expectedTool,
        expectedFileName: params.expectedFileName,
        gradeReason: `Unhandled tool evaluation for '${params.expectedTool}'.`,
        judgeTokens,
      };
    } catch (err) {
      console.error('ToolCallVerifier error:', err);
      return {
        isPass: false,
        toolCalled: null,
        calledArgs: {},
        expectedTool: params.expectedTool,
        expectedFileName: params.expectedFileName,
        gradeReason: `Tool verification failed with error: ${(err as Error).message}`,
      };
    }
  }
}
