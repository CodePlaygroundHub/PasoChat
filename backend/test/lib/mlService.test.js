import { jest } from "@jest/globals";
import axios from "axios";
import analyzeMessage, {
  requestMessageAnalysis,
} from "../../src/lib/mlService.js";

let originalMlServiceUrl;

beforeEach(() => {
  originalMlServiceUrl = process.env.ML_SERVICE_URL;
  process.env.ML_SERVICE_URL = "http://ml.test/analyze";
});

afterEach(() => {
  if (originalMlServiceUrl === undefined) {
    delete process.env.ML_SERVICE_URL;
  } else {
    process.env.ML_SERVICE_URL = originalMlServiceUrl;
  }
  jest.restoreAllMocks();
});

describe("mlService", () => {
  it("analyzeMessage preserves a successful response with only toxic_score", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest
      .spyOn(axios, "post")
      .mockResolvedValueOnce({ data: { toxic_score: 0.85 } });

    const result = await analyzeMessage("Some message");

    expect(result).toEqual({ toxic_score: 0.85 });
  });

  it("analyzeMessage returns zero fallback when ML call fails", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(axios, "post").mockRejectedValueOnce(new Error("ML down"));

    const result = await analyzeMessage("Some message");

    expect(result).toEqual({
      toxic_score: 0,
      spam_score: 0,
      smart_replies: [],
    });
  });

  it("requestMessageAnalysis strictly rejects a response with only toxic_score", async () => {
    jest
      .spyOn(axios, "post")
      .mockResolvedValueOnce({ data: { toxic_score: 0.85 } });

    await expect(requestMessageAnalysis("Some message")).rejects.toThrow(
      "Invalid ML service response"
    );
  });

  it("requestMessageAnalysis returns data when both scores are finite numbers", async () => {
    const payload = {
      toxic_score: 0.1,
      spam_score: 0.9,
      smart_replies: [],
    };
    jest.spyOn(axios, "post").mockResolvedValueOnce({ data: payload });

    const result = await requestMessageAnalysis("Some message");

    expect(result).toEqual(payload);
  });
});

