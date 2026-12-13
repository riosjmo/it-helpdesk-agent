// Validation, bounding and safety checks.
//
// Everything the model returns is treated as untrusted. These are plain
// functions with no Cloudflare dependencies, so they are easy to unit test.
// The system prompt asks the model to follow the rules; this file makes sure
// the rules hold even when it doesn't.

import {
  CATEGORIES,
  FACT_KEYS,
  URGENCIES,
  type Category,
  type Facts,
  type Triage,
  type Urgency,
} from "./types";

export const LIMITS = {
  userMessage: 2000,
  reply: 1500,
  reason: 200,
  fact: 80,
  summary: 1200,
} as const;

// ---------- Basic bounding ----------

/** Turn any value into a trimmed, length-limited string without control characters. */
export function clampText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "") // keep \t \n \r
    .trim()
    .slice(0, max);
}

/** Validate what the user typed. Returns the cleaned text, or null if unusable. */
export function validateUserMessage(value: unknown): string | null {
  const text = clampText(value, LIMITS.userMessage);
  return text.length > 0 ? text : null;
}

/**
 * Mask secrets a user pastes ("my password is hunter2") before the message
 * is stored or sent to the model.
 */
export function redactSecrets(text: string): string {
  return text.replace(
    /\b(password|passcode|passwd|pwd|pin|mfa code|2fa code|otp|one[- ]time code|verification code)(\s*(?:is|was|:|=)\s*)\S+/gi,
    "$1$2[redacted]",
  );
}

// ---------- Parsing model JSON ----------

/** Accept an object, or a string containing one. Anything else → null. */
export function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string") return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown, fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export const DEFAULT_TRIAGE: Triage = {
  category: "other",
  urgency: "medium",
  selfServiceable: false,
  escalate: false,
  reason: "Not enough information to triage yet.",
};

/** Turn untrusted model output into a valid Triage. Unknown values fall back to safe defaults. */
export function validateTriage(raw: unknown): Triage {
  const obj = parseJsonObject(raw);
  if (!obj) return { ...DEFAULT_TRIAGE };
  return {
    category: oneOf<Category>(CATEGORIES, obj.category, "other"),
    urgency: oneOf<Urgency>(URGENCIES, obj.urgency, "medium"),
    // Only an explicit `true` counts. "yes", 1, etc. are rejected.
    selfServiceable: obj.selfServiceable === true,
    escalate: obj.escalate === true,
    reason: clampText(obj.reason, LIMITS.reason) || DEFAULT_TRIAGE.reason,
  };
}

const PLACEHOLDER_VALUES = /^(unknown|n\/?a|none|null|undefined|not (stated|provided|mentioned))$/i;

/** Keep only known fact keys with short, non-placeholder string values. */
export function validateFacts(raw: unknown): Facts {
  const obj = parseJsonObject(raw);
  const facts: Facts = {};
  if (!obj) return facts;
  for (const key of FACT_KEYS) {
    const value = clampText(obj[key], LIMITS.fact).replace(/\s+/g, " ");
    if (value && !PLACEHOLDER_VALUES.test(value) && !/password|passcode|\bcode\b/i.test(value)) {
      facts[key] = value;
    }
  }
  return facts;
}

// ---------- Rule: phishing / compromise is always escalated ----------

const SECURITY_PATTERNS: RegExp[] = [
  /\bphish/i,
  /\bcompromis/i,
  /\bhack(ed|er|ing)?\b/i,
  /\bmalware\b|\bransomware\b|\bvirus\b|\bkeylogger\b/i,
  /suspicious (e-?mail|link|login|sign[- ]?in|activity|attachment|message)/i,
  /(unrecogni[sz]ed|unknown|unexpected) (login|sign[- ]?in|device|mfa|2fa|push)/i,
  /\bclicked (on )?(a|the|that|this) (link|attachment)/i,
  /\b(entered|typed|gave) my (password|credentials|mfa|2fa)/i,
  /someone (else )?(logged|signed) in/i,
  /(mfa|2fa|push) (request|notification|prompt)s? (i|that i) didn'?t/i,
  /\bstolen\b/i,
];

export function looksLikeSecurityIncident(text: string): boolean {
  return SECURITY_PATTERNS.some((re) => re.test(text));
}

/**
 * If the model OR our own keyword check thinks this is a security incident,
 * force it to: category security, not self-serviceable, escalate, urgency ≥ high.
 */
export function applySecurityOverride(triage: Triage, userText: string): Triage {
  if (triage.category !== "security" && !looksLikeSecurityIncident(userText)) {
    return triage;
  }
  return {
    category: "security",
    urgency: triage.urgency === "critical" ? "critical" : "high",
    selfServiceable: false,
    escalate: true,
    reason: clampText(`Possible security incident. ${triage.reason}`, LIMITS.reason),
  };
}

// ---------- Rules: never ask for secrets, never claim to have acted ----------

const SECRET_WORDS =
  /\b(password|passcode|passphrase|mfa code|2fa code|otp|one[- ]time (pass)?code|verification code|authenticator code|security code|recovery code|backup code|pin)\b/i;
const REQUEST_VERBS =
  /\b(send|share|give|tell|provide|type|paste|enter|reply with|confirm|post|read (out|me))\b/i;
const NEGATIONS = /\b(never|don'?t|do not|not|no one|nobody|shouldn'?t|should not|won'?t|will not)\b/i;
// "Send it to me / paste it here" means handing the secret to the assistant.
const TO_ASSISTANT = /\b(me|us|here|this chat)\b/i;
// "Enter your password on the sign-in page" is a normal self-service step.
const SIGN_IN_CONTEXT = /\b(sign[- ]?in|log[- ]?in|login|portal|prompt|screen|page|website|settings|unlock)\b/i;

/**
 * True if the reply asks the user to give a secret to the assistant.
 * Checked sentence by sentence, so "Never share your password" is allowed,
 * and so is "Enter your new password on the sign-in page".
 */
export function asksForSecret(reply: string): boolean {
  if (/what('?s| is) your (current |old |new )?(password|passcode|pin|mfa|2fa|otp|verification code)/i.test(reply)) {
    return true;
  }
  const sentences = reply.split(/(?<=[.!?\n])\s*/);
  return sentences.some(
    (s) =>
      SECRET_WORDS.test(s) &&
      REQUEST_VERBS.test(s) &&
      !NEGATIONS.test(s) &&
      (TO_ASSISTANT.test(s) || !SIGN_IN_CONTEXT.test(s)),
  );
}

const ACTION_CLAIMS: RegExp[] = [
  /\bI(?:'ve| have)?\s+(?:just\s+|now\s+|already\s+|gone ahead and\s+)?(reset|fixed|changed|updated|unlocked|restarted|rebooted|reinstalled|installed|uninstalled|enabled|disabled|re-?enabled|granted|revoked|removed|deleted|repaired|resolved|restored|configured|cleared|created|opened|submitted|filed|escalated)\b/i,
  /\b(your|the) (account|password|mfa|device|laptop|access|license|mailbox|vpn)\b[^.!?]{0,30}\b(has|have) been (reset|unlocked|fixed|restored|updated|enabled|granted|changed|resolved)\b/i,
];

/** True if the reply claims the assistant did something it cannot do. */
export function claimsAction(reply: string): boolean {
  return ACTION_CLAIMS.some((re) => re.test(reply));
}

export const SAFE_FALLBACK_REPLY =
  "Sorry, I can't help with that part directly. I'll never ask for your password or MFA codes, " +
  "and I can't make changes to your accounts or devices. Could you tell me more about what you're seeing, " +
  "or would you like me to create a ticket for the IT team?";

/** Bound the reply and replace it entirely if it breaks a rule. */
export function sanitizeReply(raw: unknown): { text: string; flagged: boolean } {
  const text = clampText(raw, LIMITS.reply);
  if (!text || asksForSecret(text) || claimsAction(text)) {
    return { text: SAFE_FALLBACK_REPLY, flagged: Boolean(text) };
  }
  return { text, flagged: false };
}

/** Bound a ticket summary. Returns "" if nothing usable is left. */
export function validateSummary(raw: unknown): string {
  return clampText(raw, LIMITS.summary);
}
