import { isValidationError } from "@mastra/core/tools";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import Message from "../../models/message.model.js";
import Report from "../../models/report.model.js";
import {
  moderationAgent,
  moderationRecommendationSchema,
  moderationStructuredOutput,
} from "../agents/moderation-agent.js";
import { analyzeMessageTool } from "../tools/analyze-message.js";
import { getUserReportHistoryTool } from "../tools/get-user-report-history.js";
import {
  sanitizeText,
  sanitizeTextWithTruncation,
} from "../utils/sanitize.js";

const MAX_REASON_LENGTH = 300;
const MAX_MESSAGE_TEXT_LENGTH = 2000;
const MAX_LLM_ATTEMPTS = 2;
const OBJECT_ID_HEX_REGEX = /^[0-9a-fA-F]{24}$/;

const NON_RETRYABLE_STATUS_CODES = new Set([401, 403, 429]);

const isRetryableValidationError = (error) => {
  let current = error;
  let sawValidationError = false;

  for (let depth = 0; depth < 5 && current; depth++) {
    if (NON_RETRYABLE_STATUS_CODES.has(current.statusCode)) {
      return false;
    }

    if (
      current.isSchemaValidationError === true ||
      current.id === "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED" ||
      current.data?.error?.code === "json_validate_failed" ||
      (typeof current.responseBody === "string" &&
        current.responseBody.includes("json_validate_failed")) ||
      (typeof current.message === "string" &&
        current.message.includes("json_validate_failed"))
    ) {
      sawValidationError = true;
    }

    current = current.cause;
  }

  return sawValidationError;
};

const messageStatusSchema = z.enum([
  "present_text",
  "present_no_text",
  "present_with_unseen_media",
  "deleted",
  "none",
  "sender_mismatch",
]);

const mlAnalysisSchema = z.object({
  available: z.boolean(),
  toxicScore: z.number().nullable(),
  spamScore: z.number().nullable(),
  error: z.string().nullable(),
});

const reportHistorySchema = z.object({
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
        status: z.enum(["pending", "reviewed", "resolved", "rejected"]),
        actionTaken: z.enum(["none", "message_deleted", "user_banned"]),
        date: z.string().nullable(),
      })
    )
    .nullable(),
  error: z.string().nullable(),
});

const unseenMediaSchema = z.object({
  image: z.boolean(),
  audio: z.boolean(),
  file: z.boolean(),
});

export const workflowRecommendationSchema = z.object({
  recommendation: z.enum(["dismiss", "review", "delete_message", "ban_user"]),
  severity: z.enum(["low", "medium", "high"]).nullable(),
  reasons: z.array(z.string().min(1)).min(1).max(5),
  confidence: z.number().min(0).max(1).nullable(),
});

const errorResultSchema = z.object({
  status: z.enum(["invalid_id", "not_found", "database_error", "llm_error"]),
  reportId: z.string(),
  error: z.string(),
});

const successResultSchema = z.object({
  status: z.literal("ok"),
  reportId: z.string(),
  hasReportedMessage: z.boolean(),
  messageStatus: messageStatusSchema,
  mlAnalysis: mlAnalysisSchema,
  reportHistory: reportHistorySchema,
  recommendation: workflowRecommendationSchema,
  guardrailsApplied: z.array(z.string()),
});

export const moderationWorkflowOutputSchema = z.discriminatedUnion("status", [
  successResultSchema,
  errorResultSchema,
]);

const loadedReportSchema = z.object({
  reportId: z.string(),
  reportedUserId: z.string().nullable(),
  reportedMessageId: z.string().nullable(),
  reportReason: z.string(),
  hasExistingMessage: z.boolean(),
  messageStatus: messageStatusSchema,
  messageText: z.string().nullable(),
  messageTruncated: z.boolean(),
  hasUnseenMedia: unseenMediaSchema,
  senderMismatch: z.boolean(),
});

const evidenceSchema = loadedReportSchema.extend({
  mlAnalysis: mlAnalysisSchema,
  reportHistory: reportHistorySchema,
});

const unavailableHistory = (error) => ({
  available: false,
  totalReports: null,
  countsByStatus: null,
  countsByAction: null,
  recentReports: null,
  error,
});

const unavailableMl = (error) => ({
  available: false,
  toxicScore: null,
  spamScore: null,
  error,
});

const loadReportStep = createStep({
  id: "load-report",
  inputSchema: z.object({
    reportId: z.string(),
  }),
  outputSchema: loadedReportSchema,
  execute: async ({ inputData, bail }) => {
    const { reportId } = inputData;

    if (!OBJECT_ID_HEX_REGEX.test(reportId)) {
      return bail({
        status: "invalid_id",
        reportId,
        error: "Invalid report ID format",
      });
    }

    try {
      const report = await Report.findById(reportId)
        .select("reportedUser reportedMessage reason")
        .lean();

      if (!report) {
        return bail({
          status: "not_found",
          reportId,
          error: "Report not found",
        });
      }

      const reportedUserId = report.reportedUser
        ? report.reportedUser.toString()
        : null;
      const reportedMessageId = report.reportedMessage
        ? report.reportedMessage.toString()
        : null;
      const reportReason = sanitizeText(report.reason, MAX_REASON_LENGTH);

      if (!reportedMessageId) {
        return {
          reportId,
          reportedUserId,
          reportedMessageId: null,
          reportReason,
          hasExistingMessage: false,
          messageStatus: "none",
          messageText: null,
          messageTruncated: false,
          hasUnseenMedia: { image: false, audio: false, file: false },
          senderMismatch: false,
        };
      }

      const message = await Message.findById(reportedMessageId)
        .select("senderId text image audio file deletedForEveryone")
        .lean();

      if (!message || message.deletedForEveryone === true) {
        return {
          reportId,
          reportedUserId,
          reportedMessageId,
          reportReason,
          hasExistingMessage: false,
          messageStatus: "deleted",
          messageText: null,
          messageTruncated: false,
          hasUnseenMedia: { image: false, audio: false, file: false },
          senderMismatch: false,
        };
      }

      const messageSenderId = message.senderId
        ? message.senderId.toString()
        : null;

      if (reportedUserId && messageSenderId && reportedUserId !== messageSenderId) {
        return {
          reportId,
          reportedUserId,
          reportedMessageId,
          reportReason,
          hasExistingMessage: true,
          messageStatus: "sender_mismatch",
          messageText: null,
          messageTruncated: false,
          hasUnseenMedia: { image: false, audio: false, file: false },
          senderMismatch: true,
        };
      }

      const hasUnseenMedia = {
        image: Boolean(message.image),
        audio: Boolean(message.audio),
        file: Boolean(message.file?.url || message.file?.name),
      };
      const hasAnyMedia =
        hasUnseenMedia.image || hasUnseenMedia.audio || hasUnseenMedia.file;
      const trimmedText =
        typeof message.text === "string" ? message.text.trim() : "";

      if (!trimmedText) {
        return {
          reportId,
          reportedUserId,
          reportedMessageId,
          reportReason,
          hasExistingMessage: true,
          messageStatus: "present_no_text",
          messageText: null,
          messageTruncated: false,
          hasUnseenMedia,
          senderMismatch: false,
        };
      }

      const sanitizedMessage = sanitizeTextWithTruncation(
        trimmedText,
        MAX_MESSAGE_TEXT_LENGTH
      );

      return {
        reportId,
        reportedUserId,
        reportedMessageId,
        reportReason,
        hasExistingMessage: true,
        messageStatus: hasAnyMedia ? "present_with_unseen_media" : "present_text",
        messageText: sanitizedMessage.text,
        messageTruncated: sanitizedMessage.truncated,
        hasUnseenMedia,
        senderMismatch: false,
      };
    } catch (error) {
      console.error("Failed to load report for moderation:", error.message);
      return bail({
        status: "database_error",
        reportId,
        error: "Failed to load report",
      });
    }
  },
});

const gatherEvidenceStep = createStep({
  id: "gather-evidence",
  inputSchema: loadedReportSchema,
  outputSchema: evidenceSchema,
  execute: async ({ inputData, requestContext }) => {
    const {
      reportId,
      reportedUserId,
      reportedMessageId,
      messageStatus,
      messageText,
      senderMismatch,
    } = inputData;

    const shouldAnalyzeText =
      !senderMismatch &&
      (messageStatus === "present_text" ||
        messageStatus === "present_with_unseen_media") &&
      Boolean(messageText);

    const runMl = async () => {
      if (senderMismatch) {
        return unavailableMl(
          "Skipped because message sender does not match reported user"
        );
      }

      if (messageStatus === "none") {
        return unavailableMl("No message attached to report");
      }

      if (messageStatus === "deleted") {
        return unavailableMl("Message was deleted");
      }

      if (!shouldAnalyzeText) {
        return unavailableMl("Message has no text content");
      }

      const mlResult = await analyzeMessageTool.execute(
        { text: messageText },
        { requestContext }
      );

      if (!mlResult || isValidationError(mlResult)) {
        return unavailableMl("ML moderation service unavailable");
      }

      return mlResult;
    };

    const runHistory = async () => {
      const historyResult = await getUserReportHistoryTool.execute(
        {
          reportedUserId,
          reportedMessageId,
          excludeReportId: reportId,
        },
        { requestContext }
      );

      if (!historyResult || isValidationError(historyResult)) {
        return unavailableHistory("Failed to fetch report history");
      }

      return historyResult;
    };

    const [mlAnalysis, reportHistory] = await Promise.all([
      runMl(),
      runHistory(),
    ]);

    return {
      ...inputData,
      mlAnalysis,
      reportHistory,
    };
  },
});

const generateRecommendationStep = createStep({
  id: "generate-recommendation",
  inputSchema: evidenceSchema,
  outputSchema: moderationWorkflowOutputSchema,
  execute: async ({ inputData, bail }) => {
    const {
      reportId,
      reportReason,
      hasExistingMessage,
      messageStatus,
      messageText,
      messageTruncated,
      hasUnseenMedia,
      senderMismatch,
      mlAnalysis,
      reportHistory,
    } = inputData;

    const promptPayload = {
      hasReportedMessage: hasExistingMessage,
      messageStatus,
      hasUnseenMedia,
      reportReason,
      messageText,
      mlScores: {
        available: mlAnalysis.available,
        toxicScore: mlAnalysis.toxicScore,
        spamScore: mlAnalysis.spamScore,
      },
      reportHistory: {
        available: reportHistory.available,
        totalReports: reportHistory.totalReports,
        countsByStatus: reportHistory.countsByStatus,
        countsByAction: reportHistory.countsByAction,
        recentReports: reportHistory.recentReports,
      },
    };

    let modelRecommendation;
    let lastError;

    for (let attempt = 1; attempt <= MAX_LLM_ATTEMPTS; attempt++) {
      try {
        const response = await moderationAgent.generate(
          JSON.stringify(promptPayload),
          { structuredOutput: moderationStructuredOutput }
        );

        const parsed = moderationRecommendationSchema.safeParse(
          response?.object
        );
        if (!parsed.success) {
          const validationError = new Error(
            "Invalid moderation recommendation output"
          );
          validationError.isSchemaValidationError = true;
          throw validationError;
        }

        modelRecommendation = parsed.data;
        break;
      } catch (error) {
        lastError = error;
        const shouldRetry =
          attempt < MAX_LLM_ATTEMPTS && isRetryableValidationError(error);

        if (!shouldRetry) {
          break;
        }

        console.warn(
          `Moderation agent validation failed on attempt ${attempt}, retrying once:`,
          error.message
        );
      }
    }

    if (!modelRecommendation) {
      console.error("Moderation agent failed:", lastError?.message);
      return bail({
        status: "llm_error",
        reportId,
        error: "Moderation recommendation unavailable",
      });
    }

    const guardrailsApplied = [];
    const guardrailReasons = [];

    if (senderMismatch || messageStatus === "sender_mismatch") {
      guardrailsApplied.push("sender_mismatch");
      guardrailReasons.push(
        "The reported message sender does not match the reported user, so the message text was excluded and human review is required."
      );
    }

    if (messageStatus === "none") {
      guardrailsApplied.push("no_reported_message");
      guardrailReasons.push(
        "This report has no attached message, so human review is required."
      );
    }

    if (messageStatus === "deleted") {
      guardrailsApplied.push("deleted_message");
      guardrailReasons.push(
        "The reported message is deleted and cannot be inspected, so human review is required."
      );
    }

    if (
      messageStatus === "present_no_text" ||
      messageStatus === "present_with_unseen_media"
    ) {
      guardrailsApplied.push("unseen_content");
      guardrailReasons.push(
        "The reported message contains content the AI cannot inspect (image, audio, file, or no text), so human review is required."
      );
    }

    if (messageTruncated) {
      guardrailsApplied.push("truncated_content");
      guardrailReasons.push(
        "The reported message text was truncated before analysis, so not all content was inspected and human review is required."
      );
    }

    const mlExpected =
      !senderMismatch &&
      (messageStatus === "present_text" ||
        messageStatus === "present_with_unseen_media");

    if (mlExpected && !mlAnalysis.available) {
      guardrailsApplied.push("ml_unavailable");
      guardrailReasons.push(
        "ML moderation scores were unavailable, so risk is unknown and human review is required."
      );
    }

    if (!reportHistory.available) {
      guardrailsApplied.push("history_unavailable");
      guardrailReasons.push(
        "Past report history was unavailable, so prior context is unknown and human review is required."
      );
    }

    if (
      !hasExistingMessage &&
      modelRecommendation.recommendation === "delete_message"
    ) {
      guardrailsApplied.push("no_existing_message");
      guardrailReasons.push(
        "Cannot recommend delete_message because no existing reported message is attached."
      );
    }

    const finalRecommendation =
      guardrailsApplied.length > 0
        ? {
            recommendation: "review",
            severity: null,
            reasons: guardrailReasons.slice(0, 5),
            confidence: null,
          }
        : modelRecommendation;

    return {
      status: "ok",
      reportId,
      hasReportedMessage: hasExistingMessage,
      messageStatus,
      mlAnalysis,
      reportHistory,
      recommendation: finalRecommendation,
      guardrailsApplied,
    };
  },
});

export const moderateReportWorkflow = createWorkflow({
  id: "moderate-report",
  inputSchema: z.object({
    reportId: z.string(),
  }),
  outputSchema: moderationWorkflowOutputSchema,
})
  .then(loadReportStep)
  .then(gatherEvidenceStep)
  .then(generateRecommendationStep)
  .commit();
