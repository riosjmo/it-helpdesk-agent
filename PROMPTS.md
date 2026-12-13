# Prompt history

The prompts used to build this project, in order and exactly as written.

---

## Prompt 1

```
I want to build an AI-powered application for a job application at Cloudflare. My idea is an IT helpdesk triage agent like the one I helped build during my internship at Cloudflare, which flagged misrouted and self-serviceable IT tickets.

The assignment requires four components, and I want each one to map to a Cloudflare service:
- LLM: Llama 3.3 on Workers AI
- Workflow / coordination: Durable Objects for per-user session coordination, plus Cloudflare Workflows for a longer, multi-step process
- User input: a chat interface served from the Worker
- Memory / state: persistent per-user memory that survives a page refresh

What the agent should do:
- Chat with an employee about an IT problem, ask one clarifying question at a time, and give concrete self-service steps when the user can fix it themselves
- Triage each conversation: category, urgency, and whether it's self-serviceable
- Remember facts about the user (device, OS, name) across visits
- Escalate to a ticket when needed, with a Workflow that writes the ticket summary, routes it to the right team, and tracks its status, retrying steps that fail

Rules I care about:
- It must never ask for passwords or MFA codes
- It must never claim to have fixed or changed anything, since it has no access to the user's systems
- Suspected phishing or a compromised account should always be escalated, never treated as self-serviceable
- Treat all model output as untrusted: validate and bound it before storing or displaying it

Constraints and workflow:
- TypeScript, deployable with wrangler, as simple and readable as possible, since I need to explain every part of it in an interview
- Before writing any code, give me a short plan: the architecture, which Cloudflare service handles what, the file layout, and any decisions where you'd like my input. Wait for my reply before building.
- I'll be submitting my prompt history with this project, so please don't skip ahead of what I've asked for. As well, create a file called PROMPTS.md that includes each of my prompts.
```

---

## Prompt 2

```
Go with Defaults
```
