import { jest } from "@jest/globals";
import mongoose from "mongoose";
import request from "supertest";
import {
  connectTestDB,
  disconnectTestDB,
  clearAllCollections,
} from "../setup.js";
import { cleanupRedis } from "../teardown.js";
import { createTestUser, generateTestToken } from "../utils/testHelpers.js";

const requestMessageAnalysisMock = jest.fn();

jest.unstable_mockModule("../../src/lib/sendEmail.js", () => ({
  sendWelcomeEmail: jest.fn(),
  sendOtpEmail: jest.fn(),
  sendVerificationOtpEmail: jest.fn(),
}));

jest.unstable_mockModule("../../src/lib/mlService.js", () => ({
  default: jest.fn(async () => ({
    toxic_score: 0.05,
    spam_score: 0.02,
    smart_replies: [],
  })),
  requestMessageAnalysis: requestMessageAnalysisMock,
}));

const { app } = await import("../../src/index.js");
const { default: User } = await import("../../src/models/user.model.js");
const { default: Message } = await import("../../src/models/message.model.js");
const { default: Report } = await import("../../src/models/report.model.js");
const { moderateReportWorkflow } = await import(
  "../../src/mastra/workflows/moderate-report.js"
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

const createFixtures = async () => {
  const admin = await User.create(
    await createTestUser({
      email: "admin@test.com",
      fullName: "Admin User",
      role: "admin",
    })
  );
  const reporter = await User.create(
    await createTestUser({
      email: "reporter@test.com",
      fullName: "Reporter User",
      role: "user",
    })
  );
  const reported = await User.create(
    await createTestUser({
      email: "reported@test.com",
      fullName: "Reported User",
      role: "user",
    })
  );
  const message = await Message.create({
    senderId: reported._id,
    receiverId: reporter._id,
    text: "Buy cheap coins right now!",
  });
  const report = await Report.create({
    reporter: reporter._id,
    reportedUser: reported._id,
    reportedMessage: message._id,
    reason: "Spam link",
  });

  return {
    admin,
    reporter,
    reported,
    message,
    report,
    adminToken: generateTestToken(admin._id.toString()),
    userToken: generateTestToken(reporter._id.toString()),
  };
};

let originalGroqApiKey;
let originalNodeEnv;

beforeAll(async () => {
  await connectTestDB();
});

afterAll(async () => {
  await disconnectTestDB();
  await cleanupRedis();
});

beforeEach(() => {
  originalGroqApiKey = process.env.GROQ_API_KEY;
  originalNodeEnv = process.env.NODE_ENV;
  process.env.GROQ_API_KEY = "dummy-test-groq-key";
  requestMessageAnalysisMock.mockReset();
  requestMessageAnalysisMock.mockResolvedValue({
    toxic_score: 0.1,
    spam_score: 0.9,
    smart_replies: [],
  });
});

afterEach(async () => {
  if (originalGroqApiKey === undefined) {
    delete process.env.GROQ_API_KEY;
  } else {
    process.env.GROQ_API_KEY = originalGroqApiKey;
  }
  process.env.NODE_ENV = originalNodeEnv;
  jest.restoreAllMocks();
  await clearAllCollections();
});

describe("POST /api/reports/:id/analyze", () => {
  it("returns 401 when unauthenticated", async () => {
    const { report } = await createFixtures();

    const res = await request(app).post(`/api/reports/${report._id}/analyze`);

    expect(res.statusCode).toBe(401);
  });

  it("returns 403 for a non-admin user", async () => {
    const { report, userToken } = await createFixtures();

    const res = await request(app)
      .post(`/api/reports/${report._id}/analyze`)
      .set("Authorization", `Bearer ${userToken}`);

    expect(res.statusCode).toBe(403);
  });

  it("returns 200 with admin-only fields and leaves the database unchanged", async () => {
    const { report, message, reported, adminToken } = await createFixtures();

    const llmOutput = {
      recommendation: "delete_message",
      severity: "high",
      reasons: ["High spam score of 0.9 on the current message."],
      confidence: 0.88,
    };

    jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(buildGroqChatResponse(llmOutput));

    const res = await request(app)
      .post(`/api/reports/${report._id}/analyze`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      "guardrailsApplied",
      "hasReportedMessage",
      "messageStatus",
      "mlAnalysis",
      "recommendation",
      "reportHistory",
      "reportId",
    ]);
    expect(res.body).toEqual({
      reportId: report._id.toString(),
      hasReportedMessage: true,
      messageStatus: "present_text",
      mlAnalysis: {
        available: true,
        toxicScore: 0.1,
        spamScore: 0.9,
      },
      reportHistory: {
        available: true,
        totalReports: 0,
        countsByStatus: { pending: 0, reviewed: 0, resolved: 0, rejected: 0 },
        countsByAction: { none: 0, message_deleted: 0, user_banned: 0 },
        recentReports: [],
      },
      recommendation: llmOutput,
      guardrailsApplied: [],
    });

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain("reporter@test.com");
    expect(serialized).not.toContain("reported@test.com");
    expect(serialized).not.toContain("Reporter User");
    expect(serialized).not.toContain("Reported User");

    const reloadedReport = await Report.findById(report._id).lean();
    const reloadedMessage = await Message.findById(message._id).lean();
    const reloadedUser = await User.findById(reported._id).lean();
    expect(reloadedReport.status).toBe("pending");
    expect(reloadedReport.actionTaken).toBe("none");
    expect(reloadedMessage).not.toBeNull();
    expect(reloadedUser.isBanned).toBe(false);
  });

  it("preserves nullable severity and confidence when a guardrail overrides", async () => {
    const { report, adminToken } = await createFixtures();

    jest.spyOn(console, "error").mockImplementation(() => {});
    requestMessageAnalysisMock.mockRejectedValueOnce(new Error("ML outage"));
    jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      buildGroqChatResponse({
        recommendation: "dismiss",
        severity: "low",
        reasons: ["Looks safe."],
        confidence: 0.95,
      })
    );

    const res = await request(app)
      .post(`/api/reports/${report._id}/analyze`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(200);
    expect(res.body.mlAnalysis).toEqual({
      available: false,
      toxicScore: null,
      spamScore: null,
    });
    expect(res.body.guardrailsApplied).toEqual(["ml_unavailable"]);
    expect(res.body.recommendation.recommendation).toBe("review");
    expect(res.body.recommendation.severity).toBeNull();
    expect(res.body.recommendation.confidence).toBeNull();
  });

  it("returns 400 for invalid_id", async () => {
    const { adminToken } = await createFixtures();

    const res = await request(app)
      .post("/api/reports/not-a-valid-id/analyze")
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ message: "Invalid report ID format" });
  });

  it("returns 404 for not_found", async () => {
    const { adminToken } = await createFixtures();
    const missingId = new mongoose.Types.ObjectId().toString();

    const res = await request(app)
      .post(`/api/reports/${missingId}/analyze`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ message: "Report not found" });
  });

  it("returns 502 for llm_error", async () => {
    const { report, adminToken } = await createFixtures();

    jest.spyOn(console, "error").mockImplementation(() => {});
    jest
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("Groq down"));

    const res = await request(app)
      .post(`/api/reports/${report._id}/analyze`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({
      message: "Moderation recommendation unavailable",
    });
  });

  it("returns 500 for database_error", async () => {
    const { report, adminToken } = await createFixtures();

    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(Report, "findById").mockImplementationOnce(() => ({
      select: () => ({
        lean: async () => {
          throw new Error("Sensitive Mongo connection string");
        },
      }),
    }));

    const res = await request(app)
      .post(`/api/reports/${report._id}/analyze`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: "Failed to load report" });
    expect(JSON.stringify(res.body)).not.toContain("Sensitive Mongo");
  });

  it("returns 500 without exposing internal errors on unexpected workflow failure", async () => {
    const { report, adminToken } = await createFixtures();

    jest.spyOn(console, "error").mockImplementation(() => {});
    jest
      .spyOn(moderateReportWorkflow, "createRun")
      .mockRejectedValueOnce(new Error("Internal secret stack trace"));

    const res = await request(app)
      .post(`/api/reports/${report._id}/analyze`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: "Internal Server Error" });
    expect(JSON.stringify(res.body)).not.toContain("Internal secret");

    jest.spyOn(moderateReportWorkflow, "createRun").mockResolvedValueOnce({
      start: async () => ({
        status: "failed",
        error: new Error("Another internal secret"),
      }),
    });

    const failedRes = await request(app)
      .post(`/api/reports/${report._id}/analyze`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(failedRes.statusCode).toBe(500);
    expect(failedRes.body).toEqual({ message: "Internal Server Error" });
    expect(JSON.stringify(failedRes.body)).not.toContain("Another internal");
  });

  it("returns 429 when rate limit is exceeded", async () => {
    const { report, adminToken } = await createFixtures();

    jest.spyOn(moderateReportWorkflow, "createRun").mockResolvedValue({
      start: async () => ({
        status: "success",
        result: {
          status: "not_found",
          reportId: report._id.toString(),
          error: "Report not found",
        },
      }),
    });

    process.env.NODE_ENV = "production";
    try {
      for (let i = 0; i < 10; i++) {
        const res = await request(app)
          .post(`/api/reports/${report._id}/analyze`)
          .set("Authorization", `Bearer ${adminToken}`);
        expect(res.statusCode).toBe(404);
      }

      const limitedRes = await request(app)
        .post(`/api/reports/${report._id}/analyze`)
        .set("Authorization", `Bearer ${adminToken}`);

      expect(limitedRes.statusCode).toBe(429);
      expect(limitedRes.body).toEqual({
        message: "Too many report analysis requests. Please try again shortly.",
      });
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

