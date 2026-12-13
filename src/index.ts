// Worker entry point.
//
// - Static files in /public (the chat UI) are served by Workers static assets.
// - /api/* requests are sent to the caller's own UserSession Durable Object.
// - Users are identified by a random ID in an HttpOnly cookie (no login).

import { validateUserMessage } from "./guards";
import type { Env } from "./types";

export { UserSession } from "./session";
export { TicketWorkflow } from "./workflow";

const COOKIE = "uid";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    // Find the user's ID, or create one on their first visit.
    const existing = readCookie(request, COOKIE);
    const userId = existing && UUID.test(existing) ? existing : crypto.randomUUID();
    const setCookie =
      userId === existing
        ? null
        : `${COOKIE}=${userId}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000`;

    // Same user ID → same Durable Object instance, wherever the request lands.
    const session = env.USER_SESSION.get(env.USER_SESSION.idFromName(userId));

    try {
      const route = `${request.method} ${url.pathname}`;

      if (route === "GET /api/state") {
        return json(await session.getState(), 200, setCookie);
      }

      // All writes must be JSON POSTs. Together with SameSite=Strict, this blocks
      // simple cross-site form submissions.
      if (request.method === "POST" && !request.headers.get("content-type")?.includes("application/json")) {
        return json({ error: "Expected application/json" }, 415, setCookie);
      }

      if (route === "POST /api/chat") {
        const body = (await request.json().catch(() => null)) as { message?: unknown } | null;
        const message = validateUserMessage(body?.message);
        if (!message) return json({ error: "Message must be a non-empty string." }, 400, setCookie);
        return json(await session.chat(message), 200, setCookie);
      }
      if (route === "POST /api/escalate") {
        return json(await session.escalate(), 200, setCookie);
      }
      if (route === "POST /api/reset") {
        return json(await session.resetConversation(), 200, setCookie);
      }

      return json({ error: "Not found" }, 404, setCookie);
    } catch (err) {
      console.error("request failed", err);
      // Don't leak internal error details to the browser.
      return json({ error: "Something went wrong. Please try again." }, 502, setCookie);
    }
  },
} satisfies ExportedHandler<Env>;

function json(data: unknown, status: number, setCookie: string | null): Response {
  const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  if (setCookie) headers.set("set-cookie", setCookie);
  return new Response(JSON.stringify(data), { status, headers });
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}
