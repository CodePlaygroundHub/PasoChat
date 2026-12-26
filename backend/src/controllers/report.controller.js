import Report from "../models/report.model.js";
import Message from "../models/message.model.js";
import User from "../models/user.model.js";
import { moderateReportWorkflow } from "../mastra/workflows/moderate-report.js";

// USER SIDE — Create Report

export const createReport = async (req, res) => {
  try {
    const { reportedUserId, reportedMessageId, reason } = req.body;

    if (!reason) {
      return res.status(400).json({ message: "Reason is required" });
    }

    if (!reportedUserId && !reportedMessageId) {
      return res.status(400).json({
        message: "You must report a user or a message",
      });
    }

    // Validate reported user
    if (reportedUserId) {
      const userExists = await User.findById(reportedUserId);
      if (!userExists) {
        return res.status(404).json({ message: "Reported user not found" });
      }
    }

    // Validate reported message
    if (reportedMessageId) {
      const messageExists = await Message.findById(reportedMessageId);
      if (!messageExists) {
        return res.status(404).json({ message: "Reported message not found" });
      }
    }

    const report = await Report.create({
      reporter: req.user._id,
      reportedUser: reportedUserId,
      reportedMessage: reportedMessageId,
      reason,
    });

    res.status(201).json({
      message: "Report submitted successfully",
      report,
    });
  } catch (error) {
    console.error("Create report error:", error.message);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// ADMIN SIDE — Get All Reports

export const getAllReports = async (req, res) => {
  try {
    const { status } = req.query;

    const filter = status ? { status } : {};

    const reports = await Report.find(filter)
      .populate("reporter", "fullName email")
      .populate("reportedUser", "fullName email")
      .populate("reportedMessage")
      .populate("resolvedBy", "fullName email")
      .sort({ createdAt: -1 });

    res.status(200).json(reports);
  } catch (error) {
    console.error("Get reports error:", error.message);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// ADMIN SIDE — Update Report Status
export const updateReportStatus = async (req, res) => {
  try {
    const { status } = req.body;

    const allowedStatuses = ["pending", "reviewed", "resolved", "rejected"];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ message: "Invalid status value" });
    }

    const report = await Report.findById(req.params.id);

    if (!report) {
      return res.status(404).json({ message: "Report not found" });
    }

    report.status = status;
    await report.save();

    res.status(200).json({
      message: "Report status updated",
      report,
    });
  } catch (error) {
    console.error("Update report error:", error.message);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// ADMIN — Delete Reported Message
export const deleteReportedMessage = async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);

    if (!report) {
      return res.status(404).json({ message: "Report not found" });
    }

    if (!report.reportedMessage) {
      return res.status(400).json({
        message: "No message attached to this report",
      });
    }

    const message = await Message.findById(report.reportedMessage)
      .select("senderId")
      .lean();

    if (message?.senderId) {
      await Report.updateMany(
        { reportedMessage: report.reportedMessage },
        { $set: { deletedMessageSender: message.senderId } }
      );

      report.deletedMessageSender = message.senderId;
    }

    await Message.findByIdAndDelete(report.reportedMessage);

    report.status = "resolved";
    report.actionTaken = "message_deleted";
    report.resolvedBy = req.user._id;

    await report.save();

    res.status(200).json({
      message: "Message deleted and report resolved",
    });
  } catch (error) {
    console.error("Delete message error:", error.message);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// ADMIN — Ban User From Report
export const banUserFromReport = async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);

    if (!report) {
      return res.status(404).json({ message: "Report not found" });
    }

    if (!report.reportedUser) {
      return res.status(400).json({
        message: "No user attached to this report",
      });
    }

    const user = await User.findById(report.reportedUser);

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    user.isBanned = true;
    await user.save();

    report.status = "resolved";
    report.actionTaken = "user_banned";
    report.resolvedBy = req.user._id;

    await report.save();

    res.status(200).json({
      message: "User banned and report resolved",
    });
  } catch (error) {
    console.error("Ban from report error:", error.message);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// ADMIN — Delete Report Permanently (Optional)
export const deleteReport = async (req, res) => {
  try {
    const report = await Report.findByIdAndDelete(req.params.id);

    if (!report) {
      return res.status(404).json({ message: "Report not found" });
    }

    res.status(200).json({
      message: "Report deleted permanently",
    });
  } catch (error) {
    console.error("Delete report error:", error.message);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

// ADMIN — AI Moderation Analysis (Read-Only Recommendation)
export const analyzeReport = async (req, res) => {
  try {
    const run = await moderateReportWorkflow.createRun();
    const runResult = await run.start({
      inputData: { reportId: req.params.id },
    });

    if (
      !runResult ||
      (runResult.status !== "success" && runResult.status !== "bailed") ||
      !runResult.result
    ) {
      console.error("Analyze report workflow did not complete cleanly");
      return res.status(500).json({ message: "Internal Server Error" });
    }

    const result = runResult.result;

    switch (result.status) {
      case "invalid_id":
        return res.status(400).json({ message: "Invalid report ID format" });
      case "not_found":
        return res.status(404).json({ message: "Report not found" });
      case "llm_error":
        return res
          .status(502)
          .json({ message: "Moderation recommendation unavailable" });
      case "database_error":
        return res.status(500).json({ message: "Failed to load report" });
      case "ok": {
        if (
          !result.mlAnalysis ||
          !result.reportHistory ||
          !result.recommendation
        ) {
          return res.status(500).json({ message: "Internal Server Error" });
        }

        return res.status(200).json({
          reportId: result.reportId,
          hasReportedMessage: result.hasReportedMessage,
          messageStatus: result.messageStatus,
          mlAnalysis: {
            available: result.mlAnalysis.available,
            toxicScore: result.mlAnalysis.toxicScore,
            spamScore: result.mlAnalysis.spamScore,
          },
          reportHistory: {
            available: result.reportHistory.available,
            totalReports: result.reportHistory.totalReports,
            countsByStatus: result.reportHistory.countsByStatus,
            countsByAction: result.reportHistory.countsByAction,
            recentReports: result.reportHistory.recentReports,
          },
          recommendation: {
            recommendation: result.recommendation.recommendation,
            severity: result.recommendation.severity,
            reasons: result.recommendation.reasons,
            confidence: result.recommendation.confidence,
          },
          guardrailsApplied: result.guardrailsApplied,
        });
      }
      default:
        return res.status(500).json({ message: "Internal Server Error" });
    }
  } catch (error) {
    console.error("Analyze report error:", error.message);
    return res.status(500).json({ message: "Internal Server Error" });
  }
};
