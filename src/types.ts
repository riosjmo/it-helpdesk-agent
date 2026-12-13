// Shared types and the fixed lists the app allows.
// Anything the model produces must map onto one of these lists or it is rejected.

import type { UserSession } from "./session";

export interface Env {
  AI: Ai;
  USER_SESSION: DurableObjectNamespace<UserSession>;
  TICKET_WORKFLOW: Workflow<TicketParams>;
  ASSETS: Fetcher;
}

export const CATEGORIES = [
  "account_access",
  "hardware",
  "software",
  "network",
  "email",
  "security",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const URGENCIES = ["low", "medium", "high", "critical"] as const;
export type Urgency = (typeof URGENCIES)[number];

export interface Triage {
  category: Category;
  urgency: Urgency;
  selfServiceable: boolean;
  escalate: boolean;
  reason: string;
}

// The only facts we remember about a user.
export const FACT_KEYS = ["name", "device", "os"] as const;
export type FactKey = (typeof FACT_KEYS)[number];
export type Facts = Partial<Record<FactKey, string>>;

// Routing is a fixed lookup in code, not a model decision.
export const TEAM_FOR_CATEGORY: Record<Category, string> = {
  account_access: "Identity & Access",
  hardware: "Endpoint Support",
  software: "Endpoint Support",
  network: "Network Operations",
  email: "Collaboration Tools",
  security: "Security Operations",
  other: "IT Service Desk",
};

export const TICKET_STATUSES = ["queued", "open", "assigned", "in_progress", "failed"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export interface Ticket {
  id: string;
  category: Category;
  urgency: Urgency;
  team: string | null;
  summary: string | null;
  status: TicketStatus;
  createdAt: number;
  updatedAt: number;
}

export type Role = "user" | "assistant" | "notice";

export interface ChatMessage {
  role: Role;
  content: string;
}

// Input to the ticket Workflow.
export interface TicketParams {
  ticketId: string;
  sessionId: string; // Durable Object ID (string form) to report back to
  transcript: ChatMessage[];
  triage: Triage;
}
