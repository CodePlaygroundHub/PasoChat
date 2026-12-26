import { createTool } from "@mastra/core/tools";
import mongoose from "mongoose";
import { z } from "zod";
import Message from "../../models/message.model.js";
import Report from "../../models/report.model.js";
import { sanitizeText } from "../utils/sanitize.js";

const MAX_RECENT_REPORTS = 10;
const MAX_REASON_LENGTH = 300;
const OBJECT_ID_HEX_REGEX = /^[0-9a-fA-F]{24}$/;

const statusSchema = z.enum(["pending", "reviewed", "resolved", "rejected"]);
const actionSchema = z.enum(["none", "message_deleted", "user_banned"]);

const unavailableResult = (error) => ({
  available: false,
  totalReports: null,
  countsByStatus: null,
  countsByAction: null,
  recentReports: null,
  error,
});

const toObjectIdOrNull = (id) => {
  if (id === null || id === undefined) {
    return { valid: true, value: null };
  }

  if (typeof id !== "string" || !OBJECT_ID_HEX_REGEX.test(id)) {
    return { valid: false, value: null };
  }

  return { valid: true, value: new mongoose.Types.ObjectId(id) };
};

export const getUserReportHistoryTool = createTool({
  id: "get-user-report-history",
  description:
    "Fetch read-only summary statistics and up to 10 recent past reports for a reported user, excluding the current report. Covers reports linked only by reportedMessage via the message sender. Never returns names, emails, or reporter details.",
  inputSchema: z.object({
    reportedUserId: z.string().nullable().optional(),
    reportedMessageId: z.string().nullable().optional(),
    excludeReportId: z.string().nullable().optional(),
  }),
  outputSchema: z.object({
    available: z.boolean(),
    totalReports: z.number().nullable(),
    countsByStatus: z
      .object({
        pending: z.number(),
        reviewed: z.number(),
        resolved: z.number(),
        rejected: z.number(),
      })
      .nullable(),
    countsByAction: z
      .object({
        none: z.number(),
        message_deleted: z.number(),
        user_banned: z.number(),
      })
      .nullable(),
    recentReports: z
      .array(
        z.object({
          reason: z.string(),
          status: statusSchema,
          actionTaken: actionSchema,
          date: z.string().nullable(),
        })
      )
      .nullable(),
    error: z.string().nullable(),
  }),
  execute: async ({ reportedUserId, reportedMessageId, excludeReportId }) => {
    const parsedUserId = toObjectIdOrNull(reportedUserId);
    const parsedMessageId = toObjectIdOrNull(reportedMessageId);
    const parsedExcludeId = toObjectIdOrNull(excludeReportId);

    if (!parsedUserId.valid || !parsedMessageId.valid || !parsedExcludeId.valid) {
      return unavailableResult("Invalid ID format");
    }

    if (!parsedUserId.value && !parsedMessageId.value) {
      return unavailableResult("No reported user or message ID provided");
    }

    try {
      let targetUserObjectId = parsedUserId.value;

      if (!targetUserObjectId) {
        const message = await Message.findById(parsedMessageId.value)
          .select("senderId")
          .lean();

        if (!message?.senderId) {
          return unavailableResult("Unable to resolve reported user from message");
        }

        targetUserObjectId = new mongoose.Types.ObjectId(message.senderId);
      }

      const userMessages = await Message.find({ senderId: targetUserObjectId })
        .select("_id")
        .lean();
      const userMessageIds = userMessages.map((msg) => msg._id);

      const orConditions = [
        { reportedUser: targetUserObjectId },
        {
          reportedUser: null,
          deletedMessageSender: targetUserObjectId,
        },
      ];
      if (userMessageIds.length > 0) {
        orConditions.push({
          reportedUser: null,
          reportedMessage: { $in: userMessageIds },
        });
      }

      const matchFilter = { $or: orConditions };
      if (parsedExcludeId.value) {
        matchFilter._id = { $ne: parsedExcludeId.value };
      }

      const [result] = await Report.aggregate([
        { $match: matchFilter },
        {
          $addFields: {
            effectiveAction: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$actionTaken", "message_deleted"] },
                    { $ne: ["$deletedMessageSender", targetUserObjectId] },
                  ],
                },
                "none",
                "$actionTaken",
              ],
            },
          },
        },
        {
          $facet: {
            total: [{ $count: "count" }],
            byStatus: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
            byAction: [
              { $group: { _id: "$effectiveAction", count: { $sum: 1 } } },
            ],
            recent: [
              { $sort: { createdAt: -1 } },
              { $limit: MAX_RECENT_REPORTS },
              {
                $project: {
                  _id: 0,
                  reason: 1,
                  status: 1,
                  actionTaken: "$effectiveAction",
                  date: "$createdAt",
                },
              },
            ],
          },
        },
      ]);

      const countsByStatus = {
        pending: 0,
        reviewed: 0,
        resolved: 0,
        rejected: 0,
      };
      for (const row of result?.byStatus || []) {
        if (Object.hasOwn(countsByStatus, row._id)) {
          countsByStatus[row._id] = row.count;
        }
      }

      const countsByAction = {
        none: 0,
        message_deleted: 0,
        user_banned: 0,
      };
      for (const row of result?.byAction || []) {
        if (Object.hasOwn(countsByAction, row._id)) {
          countsByAction[row._id] = row.count;
        }
      }

      const recentReports = (result?.recent || []).map((doc) => ({
        reason: sanitizeText(doc.reason, MAX_REASON_LENGTH),
        status: doc.status,
        actionTaken: doc.actionTaken,
        date: doc.date ? new Date(doc.date).toISOString() : null,
      }));

      return {
        available: true,
        totalReports: result?.total?.[0]?.count ?? 0,
        countsByStatus,
        countsByAction,
        recentReports,
        error: null,
      };
    } catch (error) {
      console.error("Failed to fetch report history:", error.message);
      return unavailableResult("Failed to fetch report history");
    }
  },
});

