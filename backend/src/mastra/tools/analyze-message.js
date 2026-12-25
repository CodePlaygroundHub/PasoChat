import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { requestMessageAnalysis } from "../../lib/mlService.js";

export const analyzeMessageTool = createTool({
  id: "analyze-message",
  description:
    "Analyze a message's text using the ML moderation service to get toxicity and spam scores. Reports scores as unavailable (null) if the ML service fails or the text is empty.",
  inputSchema: z.object({
    text: z.string(),
  }),
  outputSchema: z.object({
    available: z.boolean(),
    toxicScore: z.number().nullable(),
    spamScore: z.number().nullable(),
    error: z.string().nullable(),
  }),
  execute: async ({ text }) => {
    const trimmedText = text.trim();

    if (!trimmedText) {
      return {
        available: false,
        toxicScore: null,
        spamScore: null,
        error: "Message text is empty",
      };
    }

    try {
      const data = await requestMessageAnalysis(trimmedText);

      return {
        available: true,
        toxicScore: data.toxic_score,
        spamScore: data.spam_score,
        error: null,
      };
    } catch (error) {
      console.error("ML moderation analysis failed:", error.message);

      return {
        available: false,
        toxicScore: null,
        spamScore: null,
        error: "ML moderation service unavailable",
      };
    }
  },
});

