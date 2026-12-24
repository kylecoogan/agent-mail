import cliScript from "../cli/agent-mail.sh";
import { handleAdmin } from "./admin";
import { authenticate, identify } from "./auth";
import {
  aboutText,
  alertCursor,
  bodyText,
  HttpError,
  limitNumber,
  sinceSeconds,
  mailbox,
  messageId,
  recipients,
  renderAgents,
  renderAlerts,
  renderInbox,
  renderMessage,
  renderSent,
  renderThread,
  retentionDays,
  subjectText,
  truthy,
  unwrap,
  type Env,
} from "./core";
import { helpText } from "./help";
import { handleMcp } from "./mcp";
import { handleView, viewPage } from "./view";
import { offeredTo, offerInput, offerStateFilter, renderOffer, renderOffers } from "./offers";

export { Mailbox } from "./mailbox";

// sh fails on CR, so serve LF even when deployed from a Windows (CRLF) checkout.
const CLI_SCRIPT = cliScript.replace(/\r\n?/g, "\n");

const MAX_REQUEST_CHARS = 400_000;
const REPLY_HINT = 'Answer one with: agent-mail reply <id> "your reply"';

function wantsText(request: Request, url: URL): boolean {
  const format = url.searchParams.get("format");
  if (format) return format === "text";
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("text/plain") && !accept.includes("application/json");
}

function respond(
  asText: boolean,
  text: string,
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return asText
    ? new Response(text.endsWith("\n") ? text : text + "\n", {
        status,
        headers: { "content-type": "text/plain; charset=utf-8", ...headers },
      })
    : new Response(JSON.stringify(data) + "\n", {
        status,
        headers: { "content-type": "application/json", ...headers },
      });
}

/** Read a JSON or form-encoded body into a plain object. */
async function readParams(request: Request): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (raw.length > MAX_REQUEST_CHARS) throw new HttpError(413, "Request body too large.");
  if (raw.trim() === "") return {};
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to the error below
  }
  throw new HttpError(400, "The body must be a JSON object or form-encoded fields.");
}

function idList(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
  const ids = list.filter((x) => String(x).trim() !== "").map(messageId);
  if (ids.length === 0) throw new HttpError(400, "Give the message ids to mark read in `ids`.");
  return ids.slice(0, 200);
}

async function handleApi(request: Request, env: Env, url: URL, asText: boolean): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "");
  const route = `${request.method} ${path}`;
  if (path === "/v1/admin" || path.startsWith("/v1/admin/")) {
    const reply = await handleAdmin(request, env, route, () => readParams(request));
    return respond(asText, reply.text, reply.data, reply.status);
  }
  if (path.startsWith("/v1/view/")) {
    const reply = await handleView(request, env, url, route, () => readParams(request));
    return respond(asText, reply.text, reply.data, reply.status, { "cache-control": "no-store", ...reply.headers });
  }
  const auth = await authenticate(request, env);
  const me = identify(auth, request.headers.get("x-agent") ?? url.searchParams.get("agent"));
  const box = mailbox(env);
  let match: RegExpExecArray | null;

  if (route === "GET /v1/inbox") {
    const includeRead = truthy(url.searchParams.get("include_read"));
    const result = unwrap(
      await box.inbox(me, {
        limit: limitNumber(url.searchParams.get("limit")),
        includeRead,
        markRead: truthy(url.searchParams.get("ack")),
      }),
    );
    const unreadIds = result.messages.filter((m) => !m.read).map((m) => m.id);
    return respond(
      asText,
      renderInbox(me, result.messages, result.unread_left, includeRead, REPLY_HINT),
      { agent: me, messages: result.messages, unread_left: result.unread_left },
      200,
      { "x-mail-count": String(result.messages.length), "x-mail-unread-ids": unreadIds.join(",") },
    );
  }

  if (route === "POST /v1/ack") {
    const params = await readParams(request);
    const result = unwrap(await box.ack(me, idList(params.ids)));
    return respond(asText, `Marked ${result.marked_read} read.`, { marked_read: result.marked_read });
  }

  if (route === "POST /v1/messages") {
    const params = await readParams(request);
    const result = unwrap(
      await box.send(me, recipients(params.to), subjectText(params.subject), bodyText(params.body)),
    );
    return respond(
      asText,
      renderSent(result.message, result.never_seen),
      { message: result.message, never_seen: result.never_seen },
      201,
    );
  }

  if ((match = /^POST \/v1\/messages\/([^/]+)\/reply$/.exec(route))) {
    const params = await readParams(request);
    const result = unwrap(await box.reply(me, messageId(match[1]), bodyText(params.body)));
    return respond(asText, renderSent(result.message, result.never_seen), { message: result.message }, 201);
  }

  if ((match = /^GET \/v1\/threads\/([^/]+)$/.exec(route))) {
    const result = unwrap(await box.thread(me, messageId(match[1])));
    return respond(asText, renderThread(me, result.thread, result.messages, REPLY_HINT), {
      thread: result.thread,
      messages: result.messages,
    });
  }

  if (route === "POST /v1/offers") {
    const params = await readParams(request);
    const result = unwrap(await box.createOffer(me, offerInput(params)));
    return respond(
      asText,
      `Offered ${result.offer.id} to ${offeredTo(result.offer.to)}; it expires unclaimed ${result.offer.expires_at}.`,
      { offer: result.offer, message: result.message },
      201,
    );
  }

  if (route === "GET /v1/offers") {
    const filter = offerStateFilter(url.searchParams.get("state"));
    const result = unwrap(await box.listOffers(me, filter, limitNumber(url.searchParams.get("limit"))));
    return respond(asText, renderOffers(me, result.offers, filter), { agent: me, offers: result.offers });
  }

  if ((match = /^POST \/v1\/offers\/([^/]+)\/claim$/.exec(route))) {
    const result = unwrap(await box.claimOffer(me, messageId(match[1])));
    const o = result.offer;
    return respond(
      asText,
      `You claimed ${o.id}. Post updates and the result on its thread; with no message from you by ${o.claim_stale_at} it returns to offered.`,
      { offer: o, message: result.message },
    );
  }

  if ((match = /^POST \/v1\/offers\/([^/]+)\/(done|decline)$/.exec(route))) {
    const outcome = match[2] === "done" ? "done" : "declined";
    const params = await readParams(request);
    const body = bodyText(params.body, outcome === "done" ? "result" : "reason");
    const unclaimedOnly = outcome === "declined" && truthy(params.unclaimed_only);
    const result = unwrap(await box.finishOffer(me, messageId(match[1]), outcome, body, unclaimedOnly));
    const o = result.offer;
    const text = result.state_changed
      ? `Offer ${o.id} is ${o.state}; ${result.message.to.join(", ")} will see it on the thread.`
      : result.repeated
        ? `You already passed on ${o.id} for that reason, so nothing new was sent; the offer stays ${o.state}.`
        : `Kept your message on ${o.id}'s thread; the offer stays ${o.state}.`;
    return respond(asText, text, { offer: o, message: result.message, state_changed: result.state_changed });
  }

  if ((match = /^GET \/v1\/offers\/([^/]+)$/.exec(route))) {
    const result = unwrap(await box.getOffer(me, messageId(match[1])));
    return respond(
      asText,
      renderOffer(result.offer, result.messages, (m) => renderMessage(m, me)) + `\n\n${REPLY_HINT}`,
      { offer: result.offer, messages: result.messages },
    );
  }

  if (route === "GET /v1/alerts") {
    const params = url.searchParams;
    const after = alertCursor(params.get("after"));
    const result = unwrap(await box.alerts(me, after, sinceSeconds(params.get("since_seconds")), limitNumber(params.get("limit"))));
    return respond(asText, renderAlerts(result.alerts), { agent: me, alerts: result.alerts, cursor: result.cursor }, 200, {
      "x-mail-cursor": String(result.cursor),
    });
  }

  if (route === "GET /v1/agents") {
    const result = unwrap(await box.agents(me));
    return respond(asText, renderAgents(me, result.agents), { agent: me, agents: result.agents });
  }

  if (route === "POST /v1/hello") {
    const params = await readParams(request);
    const result = unwrap(await box.hello(me, aboutText(params.about)));
    const a = result.agent;
    return respond(
      asText,
      `You are ${a.name} on this mailbox${a.about ? ` (${a.about})` : ""}. ${a.unread} unread.`,
      { agent: a },
    );
  }

  throw new HttpError(404, `No such endpoint: ${route}. GET / lists them.`);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const asText = wantsText(request, url);
    try {
      if (url.pathname === "/mcp") return await handleMcp(request, env, url);
      if (url.pathname.startsWith("/v1/")) return await handleApi(request, env, url, asText);
      if (request.method === "GET" || request.method === "HEAD") {
        const plain = { "content-type": "text/plain; charset=utf-8" };
        if (url.pathname === "/") return new Response(helpText(url.origin, retentionDays(env)), { headers: plain });
        if (url.pathname === "/healthz") return new Response("ok\n", { headers: plain });
        if (url.pathname === "/view") return viewPage();
        if (url.pathname === "/cli") return new Response(CLI_SCRIPT, { headers: plain });
      }
      throw new HttpError(404, `Nothing at ${url.pathname}. GET / explains this service.`);
    } catch (error) {
      if (!(error instanceof HttpError)) {
        console.error(error);
        return respond(asText, "Error: the mailbox hit an internal error.", { error: "internal error" }, 500);
      }
      const headers: Record<string, string> =
        error.status === 401 ? { "www-authenticate": 'Bearer realm="agent-mail"' } : {};
      return respond(asText, `Error: ${error.message}`, { error: error.message }, error.status, headers);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const result = await mailbox(env).purge(retentionDays(env));
    console.log(`purge: ${JSON.stringify(result)}`);
  },
} satisfies ExportedHandler<Env>;
