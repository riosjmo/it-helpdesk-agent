# IT Helpdesk Triage Agent

An AI IT helpdesk assistant built entirely on Cloudflare. It chats with an employee about an IT problem, asks one clarifying question at a time, gives self-service steps when the employee can fix the problem themselves, and triages every conversation by category, urgency and whether it's self-serviceable. It also remembers the user's name, device and OS between visits. When a problem needs the IT team, a Workflow writes the ticket, routes it and tracks its status.

## How it maps to the assignment

| Component | Cloudflare service | Where |
|---|---|---|
| LLM | Workers AI, `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | `src/llm.ts` |
| Coordination | Durable Objects (one per user) | `src/session.ts` |
| Multi-step workflow | Cloudflare Workflows | `src/workflow.ts` |
| User input | Chat UI served by the Worker (static assets) | `public/`, `src/index.ts` |
| Memory / state | Durable Object SQLite storage | `src/session.ts` |

## Architecture

```
Browser ──/api/*──▶ Worker (src/index.ts)
                      │  reads "uid" cookie → idFromName(uid)
                      ▼
               UserSession Durable Object (one per user)
                 ├─ SQLite: messages, facts, triage, tickets
                 ├─ Workers AI: reply  ┐ run in parallel
                 │              triage ┘ (JSON mode)
                 ├─ guards.ts validates everything the model returns
                 └─ escalation ──▶ TicketWorkflow
                                    1. write summary (LLM, retried)
                                    2. route (fixed category → team table)
                                    3. file ticket (writes back to the DO, retried)
                                    4. sleep → assigned → sleep → in progress
```

**Per chat turn:**
1. The Worker checks the message (a non-empty string of up to 2,000 characters) and forwards it to the user's Durable Object.
2. The Durable Object handles one turn at a time for each user, using a promise queue. It masks pasted secrets, such as "password is …".
3. Two model calls run in parallel. One writes the chat reply. The other returns triage and facts as JSON, constrained by a JSON schema.
4. `guards.ts` validates both results before anything is stored. If the triage call fails, the previous triage is kept.
5. If the conversation looks like a security incident, a ticket is created automatically. Otherwise the user clicks **Create ticket**, which is highlighted when triage recommends escalating.

## How the rules are enforced

The system prompt states every rule. The code in `src/guards.ts` doesn't rely on the model following it:

| Rule | Enforcement |
|---|---|
| Never ask for passwords or MFA codes | `asksForSecret()` checks each sentence of the reply. It flags requests for a secret but allows "never share your password" and "enter it on the sign-in page". A flagged reply is replaced with a safe fallback. Secrets the user pastes are masked before storage. |
| Never claim to have fixed or changed anything | `claimsAction()` catches phrases like "I've reset…" and "your account has been unlocked", and the reply is replaced. |
| Phishing or a compromised account is always escalated | `applySecurityOverride()` runs a keyword check on everything the user wrote and also looks at the model's category. If either one flags security, the code forces `security`, not self-serviceable, escalate, and urgency of at least `high`, whatever the model said. |
| Model output is untrusted | The model's JSON is parsed defensively. Enums must match an allowlist, booleans must be exactly `true`, strings are length-capped and stripped of control characters, and facts are limited to `name`, `device` and `os`. Triage is checked again when it's read from storage. Routing is a fixed table, not a model decision. The UI uses only `textContent`, and a strict CSP blocks inline scripts (`public/_headers`). |

These are keyword and pattern checks. They're a defense-in-depth layer that catches the common cases, not a perfect classifier. `test/guards.test.ts` covers them.

## Run it

```bash
npm install
npx wrangler login         # Workers AI runs against your account, even in local dev
npm run dev                # http://localhost:8787
npm test                   # unit tests for the guardrails
npm run deploy
```

Workers AI calls made during `wrangler dev` count toward your account's Workers AI usage.

## Files

```
src/index.ts      Worker: routing, user ID cookie, exports DO + Workflow
src/session.ts    UserSession Durable Object: state, chat turns, starts tickets
src/workflow.ts   TicketWorkflow: summary → route → file → track, with retries
src/llm.ts        Prompts and Workers AI calls (return raw output)
src/guards.ts     Validation, bounding and safety checks (pure functions)
src/types.ts      Shared types, allowed categories/urgencies, team routing table
public/           Chat UI (HTML, CSS, JS) and security headers
test/             Vitest tests for guards.ts
```

## Design decisions

- **Two LLM calls per turn.** Llama is more reliable doing one job per call: one call writes a conversational reply, and the other returns strict JSON triage. They run in parallel, so latency stays about the same as a single call.
- **Cookie identity.** There's no login. The Worker sets a random UUID in an `HttpOnly; Secure; SameSite=Strict` cookie, and `idFromName(uuid)` always reaches the same Durable Object.
- **One turn at a time.** Durable Objects can interleave requests while one is waiting on a `fetch` to Workers AI. A small promise queue makes each user's turns run in order, so history and triage stay consistent.
- **Idempotent Workflow steps.** Steps can be retried, so `updateTicket()` writes the same values every time it runs, and the ticket ID doubles as the Workflow instance ID.
- **Failure handling.** If a Workflow fails after all its retries, the ticket is marked `failed` the next time the user's state is loaded, so it doesn't stay stuck at "queued".
- **Simulated ticket tracking.** There's no real ticketing system. The Workflow sleeps and then moves the status forward. A production version would wait for an event from the ticketing system using `step.waitForEvent`.
