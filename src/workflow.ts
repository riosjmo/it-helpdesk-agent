// TicketWorkflow: the multi-step escalation process.
//
// Each step.do() is durable: its result is saved, so if a later step fails
// and the Workflow retries, finished steps are not run again. Each step has
// its own retry policy.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { validateSummary } from "./guards";
import { writeTicketSummary } from "./llm";
import { TEAM_FOR_CATEGORY, type Env, type TicketParams } from "./types";

const RETRY = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "1 minute",
} as const;

export class TicketWorkflow extends WorkflowEntrypoint<Env, TicketParams> {
  async run(event: WorkflowEvent<TicketParams>, step: WorkflowStep) {
    const { ticketId, sessionId, transcript, triage } = event.payload;
    const session = () => this.env.USER_SESSION.get(this.env.USER_SESSION.idFromString(sessionId));

    // 1. Write the summary with the LLM. A thrown error (e.g. Workers AI unavailable) is retried.
    const summary = await step.do("write summary", RETRY, async () => {
      const raw = await writeTicketSummary(this.env.AI, transcript, triage);
      // Model output is untrusted: bound it, and fall back to a plain summary if it's empty.
      return (
        validateSummary(raw) ||
        `${triage.category} issue (${triage.urgency} urgency). ${triage.reason}`
      );
    });

    // 2. Route to a team. A fixed lookup, not a model decision.
    const team = await step.do("route", async () => TEAM_FOR_CATEGORY[triage.category]);

    // 3. File the ticket: save summary + team back to the user's session.
    await step.do("file ticket", RETRY, async () => {
      await session().updateTicket(ticketId, { summary, team, status: "open" });
    });

    // 4. Track status. There's no real ticketing system here, so this simulates
    //    a team picking the ticket up. A real version would poll or wait for an event.
    await step.sleep("wait for triage by team", "30 seconds");
    await step.do("mark assigned", RETRY, async () => {
      await session().updateTicket(ticketId, { status: "assigned" });
    });

    await step.sleep("wait for work to start", "1 minute");
    await step.do("mark in progress", RETRY, async () => {
      await session().updateTicket(ticketId, { status: "in_progress" });
    });

    return { ticketId, team };
  }
}
