import { jest } from "@jest/globals";
import request from "supertest";
import {
  connectTestDB,
  disconnectTestDB,
  clearAllCollections,
} from "../setup.js";
import { cleanupRedis } from "../teardown.js";
import { createTestUser, generateTestToken } from "../utils/testHelpers.js";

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
  requestMessageAnalysis: jest.fn(async () => ({
    toxic_score: 0.05,
    spam_score: 0.02,
    smart_replies: [],
  })),
}));

const { app } = await import("../../src/index.js");
const { default: User } = await import("../../src/models/user.model.js");
const { default: Message } = await import("../../src/models/message.model.js");
const { default: Report } = await import("../../src/models/report.model.js");
const { getUserReportHistoryTool } = await import(
  "../../src/mastra/tools/get-user-report-history.js"
);

beforeAll(async () => {
  await connectTestDB();
});

afterAll(async () => {
  await disconnectTestDB();
  await cleanupRedis();
});

afterEach(async () => {
  await clearAllCollections();
});

describe("PATCH /api/reports/:id/delete-message - deletedMessageSender", () => {
  it("sets deletedMessageSender on all reports for the message without changing reportedUser, and counts message_deleted only for the sender", async () => {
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
    const sender = await User.create(
      await createTestUser({
        email: "sender@test.com",
        fullName: "Sender User",
        role: "user",
      })
    );
    const wrongUser = await User.create(
      await createTestUser({
        email: "wrong@test.com",
        fullName: "Wrong User",
        role: "user",
      })
    );

    const message = await Message.create({
      senderId: sender._id,
      receiverId: reporter._id,
      text: "Message that will be deleted",
    });

    const report1 = await Report.create({
      reporter: reporter._id,
      reportedMessage: message._id,
      reason: "First message-only report",
    });
    const report2 = await Report.create({
      reporter: reporter._id,
      reportedMessage: message._id,
      reason: "Second message-only report",
    });
    const wrongUserReport = await Report.create({
      reporter: reporter._id,
      reportedUser: wrongUser._id,
      reportedMessage: message._id,
      reason: "Report naming the wrong user",
    });

    const adminToken = generateTestToken(admin._id.toString());

    // Delete via the report that mistakenly names wrongUser so its actionTaken
    // becomes message_deleted while deletedMessageSender is sender._id.
    const res = await request(app)
      .patch(`/api/reports/${wrongUserReport._id}/delete-message`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(200);
    expect(await Message.findById(message._id).lean()).toBeNull();

    const reloaded1 = await Report.findById(report1._id).lean();
    const reloaded2 = await Report.findById(report2._id).lean();
    const reloadedWrong = await Report.findById(wrongUserReport._id).lean();

    expect(reloaded1.reportedUser).toBeUndefined();
    expect(reloaded2.reportedUser).toBeUndefined();
    expect(reloadedWrong.reportedUser.toString()).toBe(wrongUser._id.toString());

    expect(reloaded1.deletedMessageSender.toString()).toBe(
      sender._id.toString()
    );
    expect(reloaded2.deletedMessageSender.toString()).toBe(
      sender._id.toString()
    );
    expect(reloadedWrong.deletedMessageSender.toString()).toBe(
      sender._id.toString()
    );
    expect(reloadedWrong.status).toBe("resolved");
    expect(reloadedWrong.actionTaken).toBe("message_deleted");

    // Sender's history still includes both message-only reports via deletedMessageSender.
    const senderHistory = await getUserReportHistoryTool.execute({
      reportedUserId: sender._id.toString(),
    });
    expect(senderHistory.available).toBe(true);
    expect(senderHistory.totalReports).toBe(2);
    expect(senderHistory.countsByStatus).toEqual({
      pending: 2,
      reviewed: 0,
      resolved: 0,
      rejected: 0,
    });
    expect(senderHistory.countsByAction).toEqual({
      none: 2,
      message_deleted: 0,
      user_banned: 0,
    });

    // Wrong user's history includes the report, but counts message_deleted as none
    // in both countsByAction and recentReports because deletedMessageSender != wrongUser.
    const wrongUserHistory = await getUserReportHistoryTool.execute({
      reportedUserId: wrongUser._id.toString(),
    });
    expect(wrongUserHistory.available).toBe(true);
    expect(wrongUserHistory.totalReports).toBe(1);
    expect(wrongUserHistory.countsByStatus).toEqual({
      pending: 0,
      reviewed: 0,
      resolved: 1,
      rejected: 0,
    });
    expect(wrongUserHistory.countsByAction).toEqual({
      none: 1,
      message_deleted: 0,
      user_banned: 0,
    });
    expect(wrongUserHistory.recentReports).toHaveLength(1);
    expect(wrongUserHistory.recentReports[0].actionTaken).toBe("none");
  });

  it("counts message_deleted for the sender when resolved via the sender's message-only report", async () => {
    const admin = await User.create(
      await createTestUser({
        email: "admin2@test.com",
        fullName: "Admin Two",
        role: "admin",
      })
    );
    const reporter = await User.create(
      await createTestUser({
        email: "reporter2@test.com",
        fullName: "Reporter Two",
        role: "user",
      })
    );
    const sender = await User.create(
      await createTestUser({
        email: "sender2@test.com",
        fullName: "Sender Two",
        role: "user",
      })
    );
    const message = await Message.create({
      senderId: sender._id,
      receiverId: reporter._id,
      text: "Another message to delete",
    });
    const report = await Report.create({
      reporter: reporter._id,
      reportedMessage: message._id,
      reason: "Spam message",
    });

    const adminToken = generateTestToken(admin._id.toString());
    const res = await request(app)
      .patch(`/api/reports/${report._id}/delete-message`)
      .set("Authorization", `Bearer ${adminToken}`);

    expect(res.statusCode).toBe(200);

    const history = await getUserReportHistoryTool.execute({
      reportedUserId: sender._id.toString(),
    });
    expect(history.available).toBe(true);
    expect(history.totalReports).toBe(1);
    expect(history.countsByAction).toEqual({
      none: 0,
      message_deleted: 1,
      user_banned: 0,
    });
    expect(history.recentReports[0].actionTaken).toBe("message_deleted");
  });
});
