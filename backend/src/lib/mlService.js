import axios from "axios";

const DEFAULT_TIMEOUT_MS = 60000;

const postToMlService = async (text) => {
  const url = process.env.ML_SERVICE_URL;

  if (!url) {
    throw new Error("ML_SERVICE_URL is not configured");
  }

  const response = await axios.post(
    url,
    { text },
    { timeout: DEFAULT_TIMEOUT_MS }
  );

  return response?.data;
};

export const requestMessageAnalysis = async (text) => {
  const data = await postToMlService(text);

  if (
    !data ||
    typeof data.toxic_score !== "number" ||
    !Number.isFinite(data.toxic_score) ||
    typeof data.spam_score !== "number" ||
    !Number.isFinite(data.spam_score)
  ) {
    throw new Error("Invalid ML service response");
  }

  return data;
};

const analyzeMessage = async (text) => {
  try {
    console.log("Calling ML:", process.env.ML_SERVICE_URL);

    const data = await postToMlService(text);

    console.log("ML RESPONSE:", data);

    return data;
  } catch (error) {
    console.error("FULL ML ERROR:", error);
    return {
      toxic_score: 0,
      spam_score: 0,
      smart_replies: [],
    };
  }
};

export default analyzeMessage;