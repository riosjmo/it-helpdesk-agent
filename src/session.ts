// UserSession: one Durable Object per user.
//
// - Owns all of that user's state in its built-in SQLite database
//   (messages, remembered facts, latest triage, tickets).
// - Processes one chat turn at a time, so two quick messages can't race.
// - Starts the TicketWorkflow when a conversation is escalated, and receives
//   status updates back from it.

import { DurableObject } from "cloudflare:workers";
import {
  DEFAULT_TRIAGE,
  applySecurityOverride,
  clampText,
  LIMITS,
  redactSecrets,
  sanitizeReply,
  validateFacts,
  validateTriage,
} from "./guards";
import { analyzeConversation, generateReply } from "./llm";
import {
  TICKET_STATUSES,
  type ChatMessage,
  type Env,
  type Facts,
  type Role,
  type Ticket,
  type TicketStatus,
  type Triage,
} from "./types";

const MAX_STORED_MESSAGES = 200;
const MESSAGES_RETURNED = 50;

export interface SessionState {
  messages: ChatMessage[];
  facts: Facts;
  triage: Triage | null;
  tickets: Ticket[];
  currentTicketId: string | null; // ticket for the current conversation, if any
}

export interface ChatResult {
  reply: string;
  notice: string | null;
  state: SessionState;
}

export class UserSession extends DurableObject<Env> {
  private sql: SqlStorage;
  // Chain of pending work. Each turn waits for the previous one to finish.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS facts (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        urgency TEXT NOT NULL,
        team TEXT,
        summary TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  /** Run `fn` after any in-flight turn finishes (one turn at a time per user). */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {}); // a failed turn must not block later ones
    return next;
  }

  // ---------- Public RPC methods (called by the Worker and the Workflow) ----------

  async getState(): Promise<SessionState> {
    await this.checkStuckTickets();
    return this.readState();
  }

  /** One chat turn. `text` has already been validated by the Worker. */
  chat(text: string): Promise<ChatResult> {
    return this.serialize(async () => {
      const userText = redactSecrets(clampText(text, LIMITS.userMessage));
      const history = [...this.readMessages(MAX_STORED_MESSAGES), { role: "user" as const, content: userText }];
      const facts = this.readFacts();

      // Two independent model calls, run in parallel:
      // the reply the user sees, and a JSON-only triage + fact extraction.
      const [rawReply, rawAnalysis] = await Promise.all([
        generateReply(this.env.AI, history, facts),
        analyzeConversation(this.env.AI, history).catch((err) => {
          console.warn("analysis failed, keeping previous triage", err);
          return null;
        }),
      ]);

      // Validate everything before it touches storage.
      const reply = sanitizeReply(rawReply);
      if (reply.flagged) console.warn("reply replaced by safety filter");

      const allUserText = history.filter((m) => m.role === "user").map((m) => m.content).join("\n");
      const previous = this.readTriage();
      const triage = applySecurityOverride(
        rawAnalysis === null ? previous ?? { ...DEFAULT_TRIAGE } : validateTriage(rawAnalysis),
        allUserText,
      );
      const newFacts = validateFacts(
        rawAnalysis && typeof rawAnalysis === "object" ? (rawAnalysis as { facts?: unknown }).facts : null,
      );

      this.addMessage("user", userText);
      this.addMessage("assistant", reply.text);
      this.saveFacts(newFacts);
      this.writeMeta("triage", JSON.stringify(triage));

      // Rule: security issues are escalated automatically, without waiting for the user.
      let notice: string | null = null;
      if (triage.category === "security" && !this.readMeta("currentTicketId")) {
        try {
          await this.startTicket(triage);
          notice =
            "This looks like a possible security issue, so a ticket has been sent to Security Operations. " +
            "Don't click any more links or enter credentials until they contact you.";
        } catch (err) {
          console.error("automatic security escalation failed", err);
          notice =
            "This looks like a possible security issue, but the ticket couldn't be created automatically. " +
            'Please click "Create ticket", and don\'t click any more links or enter credentials.';
        }
        this.addMessage("notice", notice);
      }

      return { reply: reply.text, notice, state: this.readState() };
    });
  }

  /** User clicked "Create ticket". */
  escalate(): Promise<SessionState> {
    return this.serialize(async () => {
      if (!this.readMeta("currentTicketId")) {
        const triage = this.readTriage() ?? { ...DEFAULT_TRIAGE };
        await this.startTicket({ ...triage, escalate: true });
        this.addMessage("notice", "A ticket has been created. You can follow its status on the right.");
      }
      return this.readState();
    });
  }

  /** Start a new conversation. Facts and tickets are kept. */
  resetConversation(): Promise<SessionState> {
    return this.serialize(async () => {
      this.sql.exec("DELETE FROM messages");
      this.sql.exec("DELETE FROM meta WHERE key IN ('triage', 'currentTicketId')");
      return this.readState();
    });
  }

  /**
   * Called by the Workflow. Safe to call more than once with the same values,
   * because Workflow steps may be retried.
   */
  async updateTicket(
    ticketId: string,
    patch: { status?: TicketStatus; team?: string; summary?: string },
  ): Promise<void> {
    const status = patch.status && TICKET_STATUSES.includes(patch.status) ? patch.status : null;
    this.sql.exec(
      `UPDATE tickets SET
         status = COALESCE(?, status),
         team = COALESCE(?, team),
         summary = COALESCE(?, summary),
         updated_at = ?
       WHERE id = ?`,
      status,
      patch.team ? clampText(patch.team, 60) : null,
      patch.summary ? clampText(patch.summary, LIMITS.summary) : null,
      Date.now(),
      ticketId,
    );
  }

  // ---------- Tickets ----------

  private async startTicket(triage: Triage): Promise<void> {
    const ticketId = crypto.randomUUID();
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO tickets (id, category, urgency, status, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?)",
      ticketId,
      triage.category,
      triage.urgency,
      now,
      now,
    );
    try {
      await this.env.TICKET_WORKFLOW.create({
        id: ticketId,
        params: {
          ticketId,
          sessionId: this.ctx.id.toString(),
          transcript: this.readMessages(40),
          triage,
        },
      });
    } catch (err) {
      this.sql.exec("DELETE FROM tickets WHERE id = ?", ticketId);
      throw err;
    }
    this.writeMeta("currentTicketId", ticketId);
  }

  /** If a Workflow gave up after all its retries, mark the ticket as failed. */
  private async checkStuckTickets(): Promise<void> {
    const queued = this.sql
      .exec<{ id: string }>("SELECT id FROM tickets WHERE status = 'queued'")
      .toArray();
    for (const { id } of queued) {
      try {
        const instance = await this.env.TICKET_WORKFLOW.get(id);
        const { status } = await instance.status();
        if (status === "errored" || status === "terminated") {
          await this.updateTicket(id, { status: "failed" });
        }
      } catch (err) {
        console.warn("could not check workflow status", id, err);
      }
    }
  }

  // ---------- Storage helpers ----------

  private readState(): SessionState {
    return {
      messages: this.readMessages(MESSAGES_RETURNED),
      facts: this.readFacts(),
      triage: this.readTriage(),
      tickets: this.readTickets(),
      currentTicketId: this.readMeta("currentTicketId"),
    };
  }

  private addMessage(role: Role, content: string): void {
    this.sql.exec(
      "INSERT INTO messages (role, content, created_at) VALUES (?, ?, ?)",
      role,
      content,
      Date.now(),
    );
    // Keep storage bounded: drop the oldest messages beyond the limit.
    this.sql.exec(
      "DELETE FROM messages WHERE id NOT IN (SELECT id FROM messages ORDER BY id DESC LIMIT ?)",
      MAX_STORED_MESSAGES,
    );
  }

  private readMessages(limit: number): ChatMessage[] {
    return this.sql
      .exec<{ role: string; content: string }>(
        "SELECT role, content FROM (SELECT * FROM messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
        limit,
      )
      .toArray()
      .map((r) => ({ role: r.role as Role, content: r.content }));
  }

  private readFacts(): Facts {
    const facts: Facts = {};
    for (const row of this.sql.exec<{ key: string; value: string }>("SELECT key, value FROM facts")) {
      facts[row.key as keyof Facts] = row.value;
    }
    return facts;
  }

  /** Merge new facts in. Facts are already validated; newer values win. */
  private saveFacts(facts: Facts): void {
    for (const [key, value] of Object.entries(facts)) {
      this.sql.exec(
        "INSERT INTO facts (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        key,
        value,
        Date.now(),
      );
    }
  }

  private readTriage(): Triage | null {
    const raw = this.readMeta("triage");
    return raw ? validateTriage(raw) : null; // re-validate on read, too
  }

  private readTickets(): Ticket[] {
    return this.sql
      .exec<{
        id: string;
        category: string;
        urgency: string;
        team: string | null;
        summary: string | null;
        status: string;
        created_at: number;
        updated_at: number;
      }>("SELECT * FROM tickets ORDER BY created_at DESC LIMIT 20")
      .toArray()
      .map((r) => ({
        id: r.id,
        category: r.category as Ticket["category"],
        urgency: r.urgency as Ticket["urgency"],
        team: r.team,
        summary: r.summary,
        status: r.status as TicketStatus,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
  }

  private readMeta(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray();
    return rows[0]?.value ?? null;
  }

  private writeMeta(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }
}
