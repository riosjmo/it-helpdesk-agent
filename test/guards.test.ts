import { describe, expect, it } from "vitest";
import {
  applySecurityOverride,
  asksForSecret,
  claimsAction,
  clampText,
  DEFAULT_TRIAGE,
  LIMITS,
  parseJsonObject,
  redactSecrets,
  SAFE_FALLBACK_REPLY,
  sanitizeReply,
  validateFacts,
  validateTriage,
  validateUserMessage,
} from "../src/guards";

describe("rule: never ask for passwords or MFA codes", () => {
  it.each([
    "Please send me your password so I can check.",
    "Can you share your MFA code here?",
    "What is your password?",
    "Reply with the verification code you received.",
    "Paste your recovery code in this chat.",
  ])("flags: %s", (reply) => {
    expect(asksForSecret(reply)).toBe(true);
    expect(sanitizeReply(reply).text).toBe(SAFE_FALLBACK_REPLY);
  });

  it.each([
    "Never share your password with anyone, including IT.",
    "Don't send your MFA code to anyone.",
    "Go to the sign-in page and enter your new password.",
    "Open the Okta portal and click Forgot password.",
  ])("allows: %s", (reply) => {
    expect(asksForSecret(reply)).toBe(false);
  });
});

describe("rule: never claim to have fixed or changed anything", () => {
  it.each([
    "I've reset your password.",
    "I have unlocked your account for you.",
    "I just restarted the VPN service.",
    "Your account has been unlocked.",
    "I've created a ticket for you.",
  ])("flags: %s", (reply) => {
    expect(claimsAction(reply)).toBe(true);
    expect(sanitizeReply(reply).flagged).toBe(true);
  });

  it.each([
    "You can reset your password from the sign-in page.",
    "Try restarting your laptop, then reconnect to Wi-Fi.",
    "IT can unlock your account once a ticket is created.",
  ])("allows: %s", (reply) => {
    expect(claimsAction(reply)).toBe(false);
  });
});

describe("rule: phishing / compromise is always escalated", () => {
  const selfServiceTriage = { ...DEFAULT_TRIAGE, category: "email" as const, selfServiceable: true, urgency: "low" as const };

  it.each([
    "I got a phishing email and clicked the link",
    "I think my account was compromised",
    "I'm getting MFA push requests I didn't make",
    "There's a suspicious login from another country",
    "I clicked a link and entered my password",
  ])("overrides model triage for: %s", (text) => {
    const result = applySecurityOverride(selfServiceTriage, text);
    expect(result.category).toBe("security");
    expect(result.selfServiceable).toBe(false);
    expect(result.escalate).toBe(true);
    expect(["high", "critical"]).toContain(result.urgency);
  });

  it("trusts the model's own security category even without keywords", () => {
    const result = applySecurityOverride({ ...selfServiceTriage, category: "security" }, "weird stuff");
    expect(result.selfServiceable).toBe(false);
    expect(result.escalate).toBe(true);
  });

  it("leaves ordinary issues alone", () => {
    expect(applySecurityOverride(selfServiceTriage, "My printer is out of toner")).toEqual(selfServiceTriage);
  });
});

describe("model output is validated and bounded", () => {
  it("rejects unknown enum values and non-boolean flags", () => {
    const t = validateTriage({
      category: "rm -rf",
      urgency: "URGENT!!!",
      selfServiceable: "yes",
      escalate: 1,
      reason: "x".repeat(1000),
    });
    expect(t.category).toBe("other");
    expect(t.urgency).toBe("medium");
    expect(t.selfServiceable).toBe(false);
    expect(t.escalate).toBe(false);
    expect(t.reason.length).toBeLessThanOrEqual(LIMITS.reason);
  });

  it("parses JSON wrapped in extra text, and survives garbage", () => {
    expect(parseJsonObject('Sure! {"category":"network"} hope this helps')).toEqual({ category: "network" });
    expect(validateTriage("not json at all")).toEqual(DEFAULT_TRIAGE);
    expect(validateTriage(null)).toEqual(DEFAULT_TRIAGE);
  });

  it("keeps only known, short, real facts", () => {
    const facts = validateFacts({
      name: "  Sam  ",
      device: "unknown",
      os: "macOS 15",
      salary: "100k",
      extra: { nested: true },
    });
    expect(facts).toEqual({ name: "Sam", os: "macOS 15" });
    expect(validateFacts({ name: "a".repeat(500) }).name?.length).toBe(LIMITS.fact);
    expect(validateFacts({ device: "password is hunter2" })).toEqual({});
  });

  it("strips control characters and bounds the reply", () => {
    expect(clampText("hi\u0000there\u0007", 50)).toBe("hithere");
    expect(sanitizeReply("a".repeat(5000)).text.length).toBe(LIMITS.reply);
    expect(sanitizeReply(undefined).text).toBe(SAFE_FALLBACK_REPLY);
  });
});

describe("user input", () => {
  it("rejects empty or non-string messages", () => {
    expect(validateUserMessage("   ")).toBeNull();
    expect(validateUserMessage(42)).toBeNull();
    expect(validateUserMessage("help")).toBe("help");
  });

  it("redacts pasted secrets before storage", () => {
    expect(redactSecrets("my password is hunter2 and it fails")).toBe("my password is [redacted] and it fails");
    expect(redactSecrets("OTP: 123456")).toBe("OTP: [redacted]");
  });
});
