import { jest } from "@jest/globals";
import {
  MODERATION_MODEL,
  moderationAgent,
  moderationRecommendationSchema,
  moderationStructuredOutput,
} from "../../src/mastra/agents/moderation-agent.js";

const buildGroqChatResponse = (content) =>
  new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: 1700000000,
      model: "openai/gpt-oss-20b",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content,
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 40,
        total_tokens: 140,
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }
  );

let originalGroqApiKey;

beforeEach(() => {
  originalGroqApiKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = "dummy-test-groq-key";
});

afterEach(() => {
  if (originalGroqApiKey === undefined) {
    delete process.env.GROQ_API_KEY;
  } else {
    process.env.GROQ_API_KEY = originalGroqApiKey;
  }
  jest.restoreAllMocks();
});

describe("moderationAgent", () => {
  it("uses groq/openai/gpt-oss-20b and registers no tools", async () => {
    expect(MODERATION_MODEL).toBe("groq/openai/gpt-oss-20b");
    expect(moderationAgent.id).toBe("moderation-agent");
    const model = await moderationAgent.getModel();
    expect(model.provider).toBe("groq");
    expect(model.modelId).toBe("openai/gpt-oss-20b");
    expect(model.id).toBe("groq/openai/gpt-oss-20b");
    expect(model.modelId).not.toContain("llama-3.1-8b-instant");

    const tools = await moderationAgent.listTools();
    expect(Object.keys(tools)).toEqual([]);
  });

  it("includes required safety, evidence, and no-message instructions", async () => {
    const instructions = await moderationAgent.getInstructions();

    expect(instructions).toMatch(/untrusted data/i);
    expect(instructions).toMatch(/never.*as instructions/i);
    expect(instructions).toMatch(/unknown/i);
    expect(instructions).toMatch(/review/i);
    expect(instructions).toMatch(/never recommend "delete_message" when there is no reported message/i);
    expect(instructions).toMatch(/rejected reports/i);
    expect(instructions).toMatch(/pending reports/i);
    expect(instructions).toMatch(/empty report history/i);
    expect(instructions).toMatch(/strictly separate from past reports/i);
    expect(instructions).toMatch(/never claim that the current message was previously reported or previously removed/i);
    expect(instructions).toMatch(/all four fields are required/i);
    expect(instructions).toMatch(/"confidence":\s*0\.4/);
  });

  describe("moderationRecommendationSchema", () => {
    it("accepts a valid structured recommendation", () => {
      const parsed = moderationRecommendationSchema.safeParse({
        recommendation: "review",
        severity: "medium",
        reasons: ["ML scores were unavailable."],
        confidence: 0.4,
      });

      expect(parsed.success).toBe(true);
    });

    it("rejects invalid recommendation, severity, confidence, and empty reasons", () => {
      expect(
        moderationRecommendationSchema.safeParse({
          recommendation: "warn_user",
          severity: "low",
          reasons: ["ok"],
          confidence: 0.5,
        }).success
      ).toBe(false);

      expect(
        moderationRecommendationSchema.safeParse({
          recommendation: "dismiss",
          severity: "critical",
          reasons: ["ok"],
          confidence: 0.5,
        }).success
      ).toBe(false);

      expect(
        moderationRecommendationSchema.safeParse({
          recommendation: "dismiss",
          severity: "low",
          reasons: ["ok"],
          confidence: 1.5,
        }).success
      ).toBe(false);

      expect(
        moderationRecommendationSchema.safeParse({
          recommendation: "dismiss",
          severity: "low",
          reasons: [],
          confidence: 0.5,
        }).success
      ).toBe(false);
    });
  });

  it("returns validated structured output when the Groq LLM is mocked", async () => {
    const expectedOutput = {
      recommendation: "review",
      severity: "medium",
      reasons: [
        "ML scores were unavailable, so toxicity and spam risk are unknown.",
        "Human admin review is recommended.",
      ],
      confidence: 0.35,
    };

    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(buildGroqChatResponse(JSON.stringify(expectedOutput)));

    const response = await moderationAgent.generate(
      JSON.stringify({
        hasReportedMessage: true,
        reportReason: "Spam message",
        messageText: "Buy cheap coins now",
        mlScores: { available: false, toxicScore: null, spamScore: null },
        reportHistory: {
          available: true,
          totalReports: 0,
          countsByStatus: { pending: 0, reviewed: 0, resolved: 0, rejected: 0 },
          countsByAction: { none: 0, message_deleted: 0, user_banned: 0 },
          recentReports: [],
        },
      }),
      { structuredOutput: moderationStructuredOutput }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, options] = fetchSpy.mock.calls[0];
    expect(String(url)).toContain("api.groq.com/openai/v1/chat/completions");
    const body = JSON.parse(options.body);
    expect(body.model).toBe("openai/gpt-oss-20b");
    expect(response.object).toEqual(expectedOutput);
  });

  it("rejects invalid structured output from the mocked LLM under strict validation", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      buildGroqChatResponse(
        JSON.stringify({
          recommendation: "delete_everything",
          severity: "extreme",
          reasons: [],
          confidence: 2,
        })
      )
    );

    await expect(
      moderationAgent.generate("Analyze report", {
        structuredOutput: moderationStructuredOutput,
      })
    ).rejects.toThrow();
  });
});

