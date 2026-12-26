const MAX_EMAIL_LOCAL_LENGTH = 64;
const MAX_EMAIL_DOMAIN_LENGTH = 253;
const MAX_EMAIL_TLD_LENGTH = 63;

// Bounded quantifiers keep runtime linear on untrusted input.
const EMAIL_REGEX = new RegExp(
  `[A-Z0-9._%+-]{1,${MAX_EMAIL_LOCAL_LENGTH}}@[A-Z0-9.-]{1,${MAX_EMAIL_DOMAIN_LENGTH}}\\.[A-Z]{2,${MAX_EMAIL_TLD_LENGTH}}`,
  "gi"
);

export const sanitizeTextWithTruncation = (value, maxLength) => {
  if (typeof value !== "string") {
    return { text: "", truncated: false };
  }

  const redacted = value.includes("@")
    ? value.replace(EMAIL_REGEX, "[redacted-email]")
    : value;

  return {
    text: redacted.slice(0, maxLength),
    truncated: redacted.length > maxLength,
  };
};

export const sanitizeText = (value, maxLength) =>
  sanitizeTextWithTruncation(value, maxLength).text;

