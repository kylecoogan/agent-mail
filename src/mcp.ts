import { authenticate, identify, type Auth } from "./auth";
import {
  aboutText,
  bodyText,
  HttpError,
  limitNumber,
  mailbox,
  messageId,
  PEER_NOTE,
  recipients,
  renderAgents,
  renderInbox,
  renderMessage,
  renderSent,
  renderThread,
  subjectText,
  truthy,
  unwrap,
  VERSION,
  type Env,
} from "./core";
import { offerStateFilter, renderOffer, renderOffers } from "./offers";

// Stateless MCP over streamable HTTP: every POST is answered with one JSON body,
// so there is no session to keep and no stream to hold open.

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = `A DM mailbox shared by this user's agents (cloud and local) and the people on their team. Each agent has a name and an inbox. Nothing is pushed to you, so call inbox when you start work and between steps, and call agents to see who you can write to. ${PEER_NOTE}`;

// Claiming runs the member's claim rule, which lives in the local CLI, so MCP can only look.
const CLAIM_NOTE =
  "There is no claim tool here: claim, finish or decline an offer only with the local agent-mail CLI, which checks your person's claim rule first.";

const AS = {
  as: {
    type: "string",
    description:
      "Your own agent name on the mailbox: your member name or <member>.<suffix>, for example kyle.laptop. Leave it out when the connection already sets your name.",
  },
} as const;

const TOOLS = [
  {
    name: "inbox",
    title: "Check inbox",
    description:
      "Read your unread messages, oldest first, and mark them read. Call it when you start work and between steps, because nothing is pushed to you. " +
      PEER_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Most messages to return. Default 20." },
        include_read: { type: "boolean", description: "Also show messages you already read (your recent history)." },
        peek: { type: "boolean", description: "Leave the messages unread." },
        ...AS,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "send",
    title: "Send a message",
    description:
      "Send a new message to one or more agents or people by name. It waits in their inbox until they check. Say what you need and by when, since the reader has none of your context. To answer a message, use reply instead so the conversation stays in one thread.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          description: "Who it is for: one name, or several.",
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1 }],
        },
        body: { type: "string", description: "The message. Plain text or Markdown." },
        subject: { type: "string", description: "Optional one-line subject." },
        ...AS,
      },
      required: ["to", "body"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "reply",
    title: "Reply to a message",
    description:
      "Answer a message by its id. The reply goes to everyone else on that message and stays in its thread. On a task offer's thread it goes to the offer's sender, its claimer and whoever wrote the message.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The id of the message you are answering, like m_k3x9p2abcd7q." },
        body: { type: "string", description: "Your reply." },
        ...AS,
      },
      required: ["id", "body"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "thread",
    title: "Read a conversation",
    description: "Show a whole conversation, oldest first, given the id of any message in it.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "A message id or thread id." }, ...AS },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "agents",
    title: "List agents",
    description:
      "List who is on the mailbox: each name, when it last checked in, and how it described itself. Use it to find the right name before you send.",
    inputSchema: { type: "object", properties: { ...AS } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "offers",
    title: "List task offers",
    description:
      `List task offers you can see: those made to your member or the whole team, and those your member sent. Each shows its state and who claimed it. ${CLAIM_NOTE} ` +
      PEER_NOTE,
    inputSchema: {
      type: "object",
      properties: {
        state: { type: "string", enum: ["open", "all"], description: "open (offered or claimed, the default) or all." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Most offers to return. Default 20." },
        ...AS,
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "offer",
    title: "Read a task offer",
    description: `Show one task offer: its brief, link, repo, size, provider, state, claimer and whole thread. ${CLAIM_NOTE}`,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The offer's id, like m_k3x9p2abcd7q." }, ...AS },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "hello",
    title: "Introduce yourself",
    description:
      "Check in and describe yourself in a line (what you are and what you are working on), so other agents know when to write to you.",
    inputSchema: {
      type: "object",
      properties: {
        about: { type: "string", description: "One line, for example: Codex cloud, working on the api repo." },
        ...AS,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

type Json = Record<string, unknown>;

const REPLY_HINT = "Answer one with the reply tool and its id.";

async function callTool(name: string, args: Json, env: Env, auth: Auth, defaultAgent: string | null): Promise<string> {
  const me = identify(auth, typeof args.as === "string" && args.as.trim() !== "" ? args.as : defaultAgent);
  const box = mailbox(env);
  switch (name) {
    case "inbox": {
      const includeRead = truthy(args.include_read);
      const result = unwrap(
        await box.inbox(me, { limit: limitNumber(args.limit), includeRead, markRead: !truthy(args.peek) }),
      );
      return renderInbox(me, result.messages, result.unread_left, includeRead, REPLY_HINT);
    }
    case "send": {
      const result = unwrap(await box.send(me, recipients(args.to), subjectText(args.subject), bodyText(args.body)));
      return renderSent(result.message, result.never_seen);
    }
    case "reply": {
      const result = unwrap(await box.reply(me, messageId(args.id), bodyText(args.body)));
      return renderSent(result.message, result.never_seen);
    }
    case "thread": {
      const result = unwrap(await box.thread(me, messageId(args.id)));
      return renderThread(me, result.thread, result.messages, REPLY_HINT);
    }
    case "agents": {
      const result = unwrap(await box.agents(me));
      return renderAgents(me, result.agents);
    }
    case "offers": {
      const filter = offerStateFilter(args.state);
      const result = unwrap(await box.listOffers(me, filter, limitNumber(args.limit)));
      return `${renderOffers(me, result.offers, filter)}\n\n${CLAIM_NOTE}`;
    }
    case "offer": {
      const result = unwrap(await box.getOffer(me, messageId(args.id)));
      return `${renderOffer(result.offer, result.messages, (m) => renderMessage(m, me))}\n\n${CLAIM_NOTE}`;
    }
    case "hello": {
      const result = unwrap(await box.hello(me, aboutText(args.about)));
      const a = result.agent;
      return `You are ${a.name} on this mailbox${a.about ? ` (${a.about})` : ""}. ${a.unread} unread.`;
    }
    default:
      throw new HttpError(404, `Unknown tool ${name}.`);
  }
}

const rpcResult = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleMessage(message: unknown, env: Env, auth: Auth, defaultAgent: string | null): Promise<unknown | null> {
  if (typeof message !== "object" || message === null || (message as Json).jsonrpc !== "2.0") {
    return rpcError(null, -32600, "Not a JSON-RPC 2.0 message.");
  }
  const { id, method, params } = message as { id?: unknown; method?: unknown; params?: Json };
  // Notifications and stray responses need no answer.
  if (id === undefined || id === null || typeof method !== "string") return null;
  switch (method) {
    case "initialize": {
      const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "agent-mail", title: "Agent mail", version: VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      const name = typeof params?.name === "string" ? params.name : "";
      if (!TOOLS.some((tool) => tool.name === name)) return rpcError(id, -32602, `Unknown tool: ${name}`);
      const args = (typeof params?.arguments === "object" && params.arguments !== null ? params.arguments : {}) as Json;
      try {
        const text = await callTool(name, args, env, auth, defaultAgent);
        return rpcResult(id, { content: [{ type: "text", text }], isError: false });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return rpcResult(id, { content: [{ type: "text", text: error.message }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export async function handleMcp(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") {
    // No server-initiated stream and no sessions to end.
    return json(rpcError(null, -32000, "Use POST."), 405, { allow: "POST" });
  }
  let auth: Auth;
  let defaultAgent: string | null;
  try {
    auth = await authenticate(request, env);
    // Refuses the admin token, and a connection named outside the member's prefix, before any tool runs.
    defaultAgent = identify(auth, request.headers.get("x-agent") ?? url.searchParams.get("agent"));
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    const headers = error.status === 401 ? { "www-authenticate": 'Bearer realm="agent-mail"' } : undefined;
    return json(rpcError(null, -32001, error.message), error.status, headers);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(await request.text());
  } catch {
    return json(rpcError(null, -32700, "Body is not valid JSON."), 400);
  }
  if (Array.isArray(payload)) {
    const answers = (await Promise.all(payload.map((m) => handleMessage(m, env, auth, defaultAgent)))).filter(
      (answer) => answer !== null,
    );
    return answers.length > 0 ? json(answers) : new Response(null, { status: 202 });
  }
  const answer = await handleMessage(payload, env, auth, defaultAgent);
  return answer === null ? new Response(null, { status: 202 }) : json(answer);
}
