import { jest } from "@jest/globals";
import mongoose from "mongoose";
import {
  connectTestDB,
  disconnectTestDB,
  clearAllCollections,
} from "../setup.js";

const requestMessageAnalysisMock = jest.fn();

jest.unstable_mockModule("../../src/lib/mlService.js", () => ({
  default: jest.fn(),
  requestMessageAnalysis: requestMessageAnalysisMock,
}));

const { default: User } = await import("../../src/models/user.model.js");
const { default: Message } = await import("../../src/models/message.model.js");
const { default: Report } = await import("../../src/models/report.model.js");
const { moderateReportWorkflow } = await import(
  "../../src/mastra/workflows/moderate-report.js"
);
const { moderationAgent } = await import(
  "../../src/mastra/agents/moderation-agent.js"
);

const buildGroqChatResponse = (payload) =>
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
            content:
              typeof payload === "string" ? payload : JSON.stringify(payload),
          },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );

const buildGroqErrorResponse = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const buildJsonValidateFailedResponse = () =>
  buildGroqErrorResponse(400, {
    error: {
      message:
        "Failed to validate JSON. Please adjust your prompt. See 'failed_generation' for more details.",
      type: "invalid_request_error",
      code: "json_validate_failed",
    },
  });

const createUsers = async () => {
  const reporter = await User.create({
    email: "reporter@example.com",
    fullName: "Reporter Name",
    password: "secretpassword",
  });
  const reported = await User.create({
    email: "reported@example.com",
    fullName: "Reported Name",
    password: "secretpassword",
  });
  const other = await User.create({
    email: "other@example.com",
    fullName: "Other Name",
    password: "secretpassword",
  });

  return { reporter, reported, other };
};

const runWorkflow = async (reportId) => {
  const run = await moderateReportWorkflow.createRun();
  return run.start({ inputData: { reportId } });
};

let originalGroqApiKey;

beforeAll(async () => {
  await connectTestDB();
});

afterAll(async () => {
  await disconnectTestDB();
});

beforeEach(() => {
  originalGroqApiKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = "dummy-test-groq-key";
  requestMessageAnalysisMock.mockReset();
  requestMessageAnalysisMock.mockResolvedValue({
    toxic_score: 0.12,
    spam_score: 0.88,
    smart_replies: [],
  });
});

afterEach(async () => {
  if (originalGroqApiKey === undefined) {
    delete process.env.GROQ_API_KEY;
  } else {
    process.env.GROQ_API_KEY = originalGroqApiKey;
  }
  jest.restoreAllMocks();
  await clearAllCollections();
});

describe("moderateReportWorkflow", () => {
  it("runs both tools and the agent, sends no PII/IDs, and leaves DB unchanged", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Check out this spam offer!",
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: "Spam promotion",
    });

    const llmOutput = {
      recommendation: "delete_message",
      severity: "high",
      reasons: ["High spam score of 0.88 on the current message."],
      confidence: 0.85,
    };

    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(buildGroqChatResponse(llmOutput));

    const runResult = await runWorkflow(report._id.toString());

    expect(runResult.status).toBe("success");
    expect(runResult.result.status).toBe("ok");
    expect(runResult.result.messageStatus).toBe("present_text");
    expect(runResult.result.hasReportedMessage).toBe(true);
    expect(runResult.result.guardrailsApplied).toEqual([]);
    expect(runResult.result.recommendation).toEqual(llmOutput);
    expect(runResult.result.mlAnalysis).toEqual({
      available: true,
      toxicScore: 0.12,
      spamScore: 0.88,
      error: null,
    });
    expect(runResult.result.reportHistory.available).toBe(true);
    expect(runResult.result.reportHistory.totalReports).toBe(0);

    // Ensure no PII or IDs were sent to the LLM
    const sentBody = fetchSpy.mock.calls[0][1].body;
    expect(sentBody).not.toContain("Reporter Name");
    expect(sentBody).not.toContain("Reported Name");
    expect(sentBody).not.toContain("reporter@example.com");
    expect(sentBody).not.toContain("reported@example.com");
    expect(sentBody).not.toContain(reporter._id.toString());
    expect(sentBody).not.toContain(reported._id.toString());
    expect(sentBody).not.toContain(message._id.toString());
    expect(sentBody).not.toContain(report._id.toString());

    // Ensure DB was not modified
    const reloadedReport = await Report.findById(report._id).lean();
    const reloadedMessage = await Message.findById(message._id).lean();
    const reloadedUser = await User.findById(reported._id).lean();
    expect(reloadedReport.status).toBe("pending");
    expect(reloadedReport.actionTaken).toBe("none");
    expect(reloadedMessage).not.toBeNull();
    expect(reloadedUser.isBanned).toBe(false);
  });

  it("redacts emails and caps reportReason (300) and messageText (2000)", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: `Email leak@example.com ${"a".repeat(2200)}`,
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: `Contact victim@example.org ${"r".repeat(400)}`,
    });

    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "review",
          severity: "medium",
          reasons: ["Needs manual review."],
          confidence: 0.5,
        })
      );

    await runWorkflow(report._id.toString());

    const requestJson = JSON.parse(fetchSpy.mock.calls[0][1].body);
    const userMessage = requestJson.messages.find((m) => m.role === "user");
    const promptData = JSON.parse(userMessage.content);

    expect(promptData.reportReason).toContain("[redacted-email]");
    expect(promptData.reportReason).not.toContain("victim@example.org");
    expect(promptData.reportReason.length).toBe(300);

    expect(promptData.messageText).toContain("[redacted-email]");
    expect(promptData.messageText).not.toContain("leak@example.com");
    expect(promptData.messageText.length).toBe(2000);
  });

  it("handles invalid ID, not found, and database errors without calling ML or LLM", async () => {
    const fetchSpy = jest.spyOn(globalThis, "fetch");

    const invalidResult = await runWorkflow("not-a-valid-id");
    expect(invalidResult.result).toEqual({
      status: "invalid_id",
      reportId: "not-a-valid-id",
      error: "Invalid report ID format",
    });
    expect(invalidResult.result.recommendation).toBeUndefined();

    const missingId = new mongoose.Types.ObjectId().toString();
    const notFoundResult = await runWorkflow(missingId);
    expect(notFoundResult.result).toEqual({
      status: "not_found",
      reportId: missingId,
      error: "Report not found",
    });
    expect(notFoundResult.result.recommendation).toBeUndefined();

    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(Report, "findById").mockImplementationOnce(() => ({
      select: () => ({
        lean: async () => {
          throw new Error("DB connection lost");
        },
      }),
    }));

    const dbErrorResult = await runWorkflow(missingId);
    expect(dbErrorResult.result).toEqual({
      status: "database_error",
      reportId: missingId,
      error: "Failed to load report",
    });
    expect(dbErrorResult.result.recommendation).toBeUndefined();

    expect(requestMessageAnalysisMock).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("forces review with no_reported_message and strips model reasons/confidence when report has no message", async () => {
    const { reporter, reported } = await createUsers();
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reason: "Suspicious account behavior",
    });

    jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      buildGroqChatResponse({
        recommendation: "delete_message",
        severity: "high",
        reasons: ["Model argues to delete message."],
        confidence: 0.95,
      })
    );

    const runResult = await runWorkflow(report._id.toString());

    expect(requestMessageAnalysisMock).not.toHaveBeenCalled();
    expect(runResult.result.status).toBe("ok");
    expect(runResult.result.messageStatus).toBe("none");
    expect(runResult.result.hasReportedMessage).toBe(false);
    expect(runResult.result.guardrailsApplied).toContain("no_reported_message");
    expect(runResult.result.guardrailsApplied).toContain("no_existing_message");
    expect(runResult.result.recommendation.recommendation).toBe("review");
    expect(runResult.result.recommendation.severity).toBeNull();
    expect(runResult.result.recommendation.confidence).toBeNull();
    expect(runResult.result.recommendation.reasons).not.toContain(
      "Model argues to delete message."
    );
  });

  it("forces review with sender_mismatch and excludes mismatched message text from ML and LLM", async () => {
    const { reporter, reported, other } = await createUsers();
    const otherUsersMessage = await Message.create({
      senderId: other._id,
      receiverId: reporter._id,
      text: "SECRET_OTHER_USER_MESSAGE_DO_NOT_SEND",
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: otherUsersMessage._id,
      reason: "Mismatched report",
    });

    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      buildGroqChatResponse({
        recommendation: "ban_user",
        severity: "high",
        reasons: ["Model argues to ban user."],
        confidence: 0.92,
      })
    );

    const runResult = await runWorkflow(report._id.toString());

    expect(requestMessageAnalysisMock).not.toHaveBeenCalled();
    const sentBody = fetchSpy.mock.calls[0][1].body;
    expect(sentBody).not.toContain("SECRET_OTHER_USER_MESSAGE_DO_NOT_SEND");

    expect(runResult.result.status).toBe("ok");
    expect(runResult.result.messageStatus).toBe("sender_mismatch");
    expect(runResult.result.guardrailsApplied).toContain("sender_mismatch");
    expect(runResult.result.recommendation.recommendation).toBe("review");
    expect(runResult.result.recommendation.severity).toBeNull();
    expect(runResult.result.recommendation.confidence).toBeNull();
    expect(runResult.result.recommendation.reasons).not.toContain(
      "Model argues to ban user."
    );
  });

  it("forces review for hard-deleted and soft-deleted messages", async () => {
    const { reporter, reported } = await createUsers();
    const deletedMsgId = new mongoose.Types.ObjectId();
    const hardDeletedReport = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: deletedMsgId,
      reason: "Already deleted",
    });

    const softDeletedMsg = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Should not be inspected",
      deletedForEveryone: true,
    });
    const softDeletedReport = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: softDeletedMsg._id,
      reason: "Deleted for everyone",
    });

    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "delete_message",
          severity: "medium",
          reasons: ["Delete it."],
          confidence: 0.8,
        })
      )
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "dismiss",
          severity: "low",
          reasons: ["Dismiss it."],
          confidence: 0.7,
        })
      );

    const hardRes = await runWorkflow(hardDeletedReport._id.toString());
    const softRes = await runWorkflow(softDeletedReport._id.toString());

    expect(requestMessageAnalysisMock).not.toHaveBeenCalled();
    expect(fetchSpy.mock.calls[1][1].body).not.toContain(
      "Should not be inspected"
    );

    for (const res of [hardRes, softRes]) {
      expect(res.result.status).toBe("ok");
      expect(res.result.messageStatus).toBe("deleted");
      expect(res.result.hasReportedMessage).toBe(false);
      expect(res.result.guardrailsApplied).toContain("deleted_message");
      expect(res.result.recommendation.recommendation).toBe("review");
      expect(res.result.recommendation.severity).toBeNull();
      expect(res.result.recommendation.confidence).toBeNull();
    }
    expect(hardRes.result.guardrailsApplied).toContain("no_existing_message");
  });

  it("forces review for media-only and text+media messages without leaking URLs or filenames", async () => {
    const { reporter, reported } = await createUsers();
    const imageOnly = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      image: "https://cdn.example.com/private-image.png",
    });
    const fileAndText = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Check the attachment",
      file: {
        url: "https://cdn.example.com/secret.pdf",
        name: "secret-doc.pdf",
        type: "application/pdf",
        size: 1234,
      },
    });
    const imageReport = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: imageOnly._id,
      reason: "Inappropriate image",
    });
    const fileReport = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: fileAndText._id,
      reason: "Suspicious PDF",
    });

    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "dismiss",
          severity: "low",
          reasons: ["Looks safe."],
          confidence: 0.9,
        })
      )
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "dismiss",
          severity: "low",
          reasons: ["Text looks fine."],
          confidence: 0.9,
        })
      );

    const imageRes = await runWorkflow(imageReport._id.toString());
    const fileRes = await runWorkflow(fileReport._id.toString());

    expect(imageRes.result.messageStatus).toBe("present_no_text");
    expect(imageRes.result.guardrailsApplied).toContain("unseen_content");
    expect(imageRes.result.recommendation.recommendation).toBe("review");
    expect(imageRes.result.recommendation.severity).toBeNull();
    expect(imageRes.result.recommendation.confidence).toBeNull();
    expect(imageRes.result.recommendation.reasons).not.toContain("Looks safe.");

    expect(fileRes.result.messageStatus).toBe("present_with_unseen_media");
    expect(fileRes.result.guardrailsApplied).toContain("unseen_content");
    expect(fileRes.result.recommendation.recommendation).toBe("review");
    expect(fileRes.result.recommendation.severity).toBeNull();
    expect(fileRes.result.recommendation.confidence).toBeNull();

    const combinedBody = fetchSpy.mock.calls.map((c) => c[1].body).join(" ");
    expect(combinedBody).not.toContain("private-image.png");
    expect(combinedBody).not.toContain("secret.pdf");
    expect(combinedBody).not.toContain("secret-doc.pdf");
  });

  it("forces review with ml_unavailable and history_unavailable and clears model reasons/confidence", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Hello world",
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: "Reported message",
    });

    jest.spyOn(console, "error").mockImplementation(() => {});
    requestMessageAnalysisMock.mockRejectedValueOnce(new Error("ML down"));
    jest
      .spyOn(Report, "aggregate")
      .mockRejectedValueOnce(new Error("Aggregate failed"));

    jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      buildGroqChatResponse({
        recommendation: "dismiss",
        severity: "low",
        reasons: ["Model thought it was safe."],
        confidence: 0.99,
      })
    );

    const runResult = await runWorkflow(report._id.toString());

    expect(runResult.result.status).toBe("ok");
    expect(runResult.result.mlAnalysis.available).toBe(false);
    expect(runResult.result.reportHistory.available).toBe(false);
    expect(runResult.result.guardrailsApplied).toEqual([
      "ml_unavailable",
      "history_unavailable",
    ]);
    expect(runResult.result.recommendation.recommendation).toBe("review");
    expect(runResult.result.recommendation.severity).toBeNull();
    expect(runResult.result.recommendation.confidence).toBeNull();
    expect(runResult.result.recommendation.reasons).not.toContain(
      "Model thought it was safe."
    );
  });

  it("returns llm_error without inventing a recommendation on LLM failure or invalid output", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Some message",
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: "Spam",
    });

    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("Groq outage"))
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "invalid_action",
          severity: "extreme",
          reasons: [],
          confidence: 5,
        })
      )
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "invalid_action",
          severity: "extreme",
          reasons: [],
          confidence: 5,
        })
      );

    const failRes = await runWorkflow(report._id.toString());
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const invalidRes = await runWorkflow(report._id.toString());
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    for (const res of [failRes, invalidRes]) {
      expect(res.result).toEqual({
        status: "llm_error",
        reportId: report._id.toString(),
        error: "Moderation recommendation unavailable",
      });
      expect(res.result.recommendation).toBeUndefined();
    }
  });

  it("retries once on Groq json_validate_failed and succeeds on the second attempt", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Suspicious promo message",
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: "Spam",
    });

    const validOutput = {
      recommendation: "delete_message",
      severity: "high",
      reasons: ["High spam score on the current message."],
      confidence: 0.87,
    };

    jest.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(buildJsonValidateFailedResponse())
      .mockResolvedValueOnce(buildGroqChatResponse(validOutput));

    const res = await runWorkflow(report._id.toString());

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(res.result.status).toBe("ok");
    expect(res.result.recommendation).toEqual(validOutput);
  });

  it("retries once when schema validation fails twice and returns llm_error", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Suspicious promo message",
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: "Spam",
    });

    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(buildJsonValidateFailedResponse())
      .mockResolvedValueOnce(buildJsonValidateFailedResponse());

    const res = await runWorkflow(report._id.toString());

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(res.result).toEqual({
      status: "llm_error",
      reportId: report._id.toString(),
      error: "Moderation recommendation unavailable",
    });
    expect(res.result.recommendation).toBeUndefined();
  });

  it("does not retry on 401 or 429 errors", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Suspicious promo message",
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: "Spam",
    });

    jest.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        buildGroqErrorResponse(401, {
          error: { message: "Invalid API Key", type: "invalid_request_error" },
        })
      );

    const generateSpy = jest.spyOn(moderationAgent, "generate");

    const authRes = await runWorkflow(report._id.toString());
    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(authRes.result.status).toBe("llm_error");
    expect(authRes.result.recommendation).toBeUndefined();

    // Mock generate directly for 429 because @mastra/core internally retries
    // HTTP 429 via p-retry regardless of maxRetries: 0.
    const rateLimitError = new Error("Rate limit exceeded");
    rateLimitError.statusCode = 429;
    generateSpy.mockRejectedValueOnce(rateLimitError);

    const rateRes = await runWorkflow(report._id.toString());
    expect(generateSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(rateRes.result.status).toBe("llm_error");
    expect(rateRes.result.recommendation).toBeUndefined();
  });

  it("handles a long current reason without '@' and redacts an email crossing the 300-char cut", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "Normal message",
    });
    const noAtReport = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: "r".repeat(50000),
    });
    const crossingReport = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: `${"c".repeat(294)} victim@example.org`,
    });

    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "review",
          severity: "low",
          reasons: ["Manual review."],
          confidence: 0.5,
        })
      )
      .mockResolvedValueOnce(
        buildGroqChatResponse({
          recommendation: "review",
          severity: "low",
          reasons: ["Manual review."],
          confidence: 0.5,
        })
      );

    await runWorkflow(noAtReport._id.toString());
    await runWorkflow(crossingReport._id.toString());

    const noAtPrompt = JSON.parse(
      JSON.parse(fetchSpy.mock.calls[0][1].body).messages.find(
        (m) => m.role === "user"
      ).content
    );
    expect(noAtPrompt.reportReason).toBe("r".repeat(300));

    const crossingPrompt = JSON.parse(
      JSON.parse(fetchSpy.mock.calls[1][1].body).messages.find(
        (m) => m.role === "user"
      ).content
    );
    expect(crossingPrompt.reportReason.length).toBe(300);
    expect(crossingPrompt.reportReason).not.toContain("victim");
    expect(crossingPrompt.reportReason).not.toContain("example.org");
    expect(crossingPrompt.reportReason).not.toContain("@");
    expect(crossingPrompt.reportReason).toBe(`${"c".repeat(294)} [reda`);
  });

  it("forces review with truncated_content and null severity/confidence when message text exceeds 2000 chars", async () => {
    const { reporter, reported } = await createUsers();
    const message = await Message.create({
      senderId: reported._id,
      receiverId: reporter._id,
      text: "x".repeat(2500),
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedUser: reported._id,
      reportedMessage: message._id,
      reason: "Very long message",
    });

    const fetchSpy = jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      buildGroqChatResponse({
        recommendation: "dismiss",
        severity: "low",
        reasons: ["Model thought it was fine."],
        confidence: 0.9,
      })
    );

    const res = await runWorkflow(report._id.toString());

    const promptData = JSON.parse(
      JSON.parse(fetchSpy.mock.calls[0][1].body).messages.find(
        (m) => m.role === "user"
      ).content
    );
    expect(promptData.messageText.length).toBe(2000);

    expect(res.result.status).toBe("ok");
    expect(res.result.guardrailsApplied).toContain("truncated_content");
    expect(res.result.recommendation.recommendation).toBe("review");
    expect(res.result.recommendation.severity).toBeNull();
    expect(res.result.recommendation.confidence).toBeNull();
    expect(res.result.recommendation.reasons).not.toContain(
      "Model thought it was fine."
    );
    expect(res.result.recommendation.reasons[0]).toMatch(/truncated/i);
  });
});

