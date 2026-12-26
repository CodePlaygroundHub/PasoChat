import { jest } from "@jest/globals";
import mongoose from "mongoose";
import {
  connectTestDB,
  disconnectTestDB,
  clearAllCollections,
} from "../setup.js";
import User from "../../src/models/user.model.js";
import Message from "../../src/models/message.model.js";
import Report from "../../src/models/report.model.js";
import { getUserReportHistoryTool } from "../../src/mastra/tools/get-user-report-history.js";

const createUsers = async () => {
  const reporter = await User.create({
    email: "reporter@example.com",
    fullName: "Reporter Person",
    password: "hashedpassword",
  });
  const target = await User.create({
    email: "target@example.com",
    fullName: "Target Person",
    password: "hashedpassword",
  });
  const other = await User.create({
    email: "other@example.com",
    fullName: "Other Person",
    password: "hashedpassword",
  });

  return { reporter, target, other };
};

beforeAll(async () => {
  await connectTestDB();
});

afterAll(async () => {
  await disconnectTestDB();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await clearAllCollections();
});

describe("getUserReportHistoryTool", () => {
  it("returns empty history with available=true when user has no past reports", async () => {
    const { target } = await createUsers();

    const result = await getUserReportHistoryTool.execute({
      reportedUserId: target._id.toString(),
    });

    expect(result).toEqual({
      available: true,
      totalReports: 0,
      countsByStatus: {
        pending: 0,
        reviewed: 0,
        resolved: 0,
        rejected: 0,
      },
      countsByAction: {
        none: 0,
        message_deleted: 0,
        user_banned: 0,
      },
      recentReports: [],
      error: null,
    });
  });

  it("covers message-only reports, counts by status/action, caps at 10, omits PII, redacts emails, and truncates reasons", async () => {
    const { reporter, target, other } = await createUsers();

    const msg1 = await Message.create({
      senderId: target._id,
      receiverId: reporter._id,
      text: "First offending message",
    });
    const msg2 = await Message.create({
      senderId: target._id,
      receiverId: reporter._id,
      text: "Second offending message",
    });
    const otherMsg = await Message.create({
      senderId: other._id,
      receiverId: reporter._id,
      text: "Unrelated message",
    });

    const baseTime = new Date("2026-01-01T00:00:00.000Z").getTime();

    // 10 older direct reports
    for (let i = 0; i < 10; i++) {
      await Report.create({
        reporter: reporter._id,
        reportedUser: target._id,
        reason: `Direct report ${i}`,
        status: i % 2 === 0 ? "pending" : "resolved",
        actionTaken: i === 1 ? "user_banned" : "none",
        createdAt: new Date(baseTime + i * 1000),
      });
    }

    // Report with BOTH reportedUser and reportedMessage (should count once)
    await Report.create({
      reporter: reporter._id,
      reportedUser: target._id,
      reportedMessage: msg1._id,
      reason: "Both user and message",
      status: "reviewed",
      actionTaken: "none",
      createdAt: new Date(baseTime + 20000),
    });

    // Newest report: message-only with email and >300 chars reason
    const longReason = `Contact me at spammer.test+1@evil-domain.org immediately. ${"x".repeat(320)}`;
    const currentMessageOnlyReport = await Report.create({
      reporter: reporter._id,
      reportedMessage: msg2._id,
      deletedMessageSender: target._id,
      reason: longReason,
      status: "resolved",
      actionTaken: "message_deleted",
      createdAt: new Date(baseTime + 30000),
    });

    // Report for a different user (must not be counted)
    await Report.create({
      reporter: reporter._id,
      reportedMessage: otherMsg._id,
      reason: "Other user report",
      status: "pending",
      actionTaken: "none",
      createdAt: new Date(baseTime + 40000),
    });

    // Query using ONLY reportedMessageId (simulating a message-only report)
    const result = await getUserReportHistoryTool.execute({
      reportedUserId: null,
      reportedMessageId: currentMessageOnlyReport.reportedMessage.toString(),
    });

    expect(result.available).toBe(true);
    expect(result.error).toBeNull();
    expect(result.totalReports).toBe(12);
    expect(result.countsByStatus).toEqual({
      pending: 5,
      reviewed: 1,
      resolved: 6,
      rejected: 0,
    });
    expect(result.countsByAction).toEqual({
      none: 10,
      message_deleted: 1,
      user_banned: 1,
    });
    expect(result.recentReports).toHaveLength(10);

    const newest = result.recentReports[0];
    expect(Object.keys(newest).sort()).toEqual([
      "actionTaken",
      "date",
      "reason",
      "status",
    ]);
    expect(newest.reason.length).toBeLessThanOrEqual(300);
    expect(newest.reason).toContain("[redacted-email]");
    expect(newest.reason).not.toContain("spammer.test+1@evil-domain.org");
    expect(newest.status).toBe("resolved");
    expect(newest.actionTaken).toBe("message_deleted");
    expect(newest.date).toBe(new Date(baseTime + 30000).toISOString());

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("Reporter Person");
    expect(serialized).not.toContain("reporter@example.com");
    expect(serialized).not.toContain("Target Person");
    expect(serialized).not.toContain("target@example.com");
  });

  it("excludes the current report from counts and recentReports", async () => {
    const { reporter, target } = await createUsers();

    const msg = await Message.create({
      senderId: target._id,
      receiverId: reporter._id,
      text: "Offending message",
    });

    const pastReport = await Report.create({
      reporter: reporter._id,
      reportedMessage: msg._id,
      reason: "Earlier message-only report",
      status: "reviewed",
      actionTaken: "none",
    });

    const currentReport = await Report.create({
      reporter: reporter._id,
      reportedUser: target._id,
      reason: "Current report being analyzed",
      status: "pending",
      actionTaken: "none",
    });

    const result = await getUserReportHistoryTool.execute({
      reportedUserId: target._id.toString(),
      excludeReportId: currentReport._id.toString(),
    });

    expect(result.available).toBe(true);
    expect(result.totalReports).toBe(1);
    expect(result.countsByStatus).toEqual({
      pending: 0,
      reviewed: 1,
      resolved: 0,
      rejected: 0,
    });
    expect(result.recentReports).toHaveLength(1);
    expect(result.recentReports[0].reason).toBe(pastReport.reason);
  });

  it("returns available=false when only reportedMessageId is provided and the message does not exist", async () => {
    const missingMessageId = new mongoose.Types.ObjectId().toString();

    const result = await getUserReportHistoryTool.execute({
      reportedUserId: null,
      reportedMessageId: missingMessageId,
    });

    expect(result).toEqual({
      available: false,
      totalReports: null,
      countsByStatus: null,
      countsByAction: null,
      recentReports: null,
      error: "Unable to resolve reported user from message",
    });
  });

  it("returns available=false and null fields on database error (never looks like no history)", async () => {
    const { target } = await createUsers();
    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    jest
      .spyOn(Report, "aggregate")
      .mockRejectedValueOnce(new Error("Simulated database failure"));

    const result = await getUserReportHistoryTool.execute({
      reportedUserId: target._id.toString(),
    });

    expect(result).toEqual({
      available: false,
      totalReports: null,
      countsByStatus: null,
      countsByAction: null,
      recentReports: null,
      error: "Failed to fetch report history",
    });
    expect(consoleSpy).toHaveBeenCalledWith(
      "Failed to fetch report history:",
      "Simulated database failure"
    );
  });

  it("handles a long historical reason without '@' and redacts an email crossing the 300-char cut", async () => {
    const { reporter, target } = await createUsers();

    await Report.create({
      reporter: reporter._id,
      reportedUser: target._id,
      reason: "a".repeat(50000),
      status: "pending",
      actionTaken: "none",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });

    await Report.create({
      reporter: reporter._id,
      reportedUser: target._id,
      reason: `${"h".repeat(294)} history@example.org`,
      status: "pending",
      actionTaken: "none",
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    });

    const result = await getUserReportHistoryTool.execute({
      reportedUserId: target._id.toString(),
    });

    expect(result.available).toBe(true);
    expect(result.recentReports).toHaveLength(2);

    const crossingReason = result.recentReports[0].reason;
    expect(crossingReason.length).toBe(300);
    expect(crossingReason).not.toContain("history");
    expect(crossingReason).not.toContain("example.org");
    expect(crossingReason).not.toContain("@");
    expect(crossingReason).toBe(`${"h".repeat(294)} [reda`);

    const longNoAtReason = result.recentReports[1].reason;
    expect(longNoAtReason).toBe("a".repeat(300));
  });

  it("includes message-only deletedMessageSender reports and treats message_deleted as none when sender does not match", async () => {
    const { reporter, target, other } = await createUsers();

    // Message-only report where deletedMessageSender matches target -> included & message_deleted counted
    await Report.create({
      reporter: reporter._id,
      deletedMessageSender: target._id,
      reason: "Deleted message sent by target",
      status: "resolved",
      actionTaken: "message_deleted",
      createdAt: new Date("2026-01-03T00:00:00.000Z"),
    });

    // Direct report on target where deletedMessageSender is someone else -> action treated as none
    await Report.create({
      reporter: reporter._id,
      reportedUser: target._id,
      deletedMessageSender: other._id,
      reason: "Wrongly linked deleted message",
      status: "resolved",
      actionTaken: "message_deleted",
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    });

    // Legacy direct report with message_deleted and no deletedMessageSender -> action treated as none
    await Report.create({
      reporter: reporter._id,
      reportedUser: target._id,
      reason: "Legacy deleted message report",
      status: "resolved",
      actionTaken: "message_deleted",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });

    const result = await getUserReportHistoryTool.execute({
      reportedUserId: target._id.toString(),
    });

    expect(result.available).toBe(true);
    expect(result.totalReports).toBe(3);
    expect(result.countsByStatus).toEqual({
      pending: 0,
      reviewed: 0,
      resolved: 3,
      rejected: 0,
    });
    expect(result.countsByAction).toEqual({
      none: 2,
      message_deleted: 1,
      user_banned: 0,
    });
    expect(result.recentReports.map((r) => r.actionTaken)).toEqual([
      "message_deleted",
      "none",
      "none",
    ]);
  });
});

