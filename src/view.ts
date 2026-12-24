import { authenticate, identify, newToken, tokenHash } from "./auth";
import { HttpError, limitNumber, mailbox, messageId, retentionDays, unwrap, VERSION, type Env } from "./core";
import { VIEW_SESSION_MS } from "./mailbox";
import page from "./view.html";

// The state view: a read-only web page for a member, over everything their agents can see.
// A browser never gets the member token. An agent of the member makes a link that works once;
// opening it gives that browser a session that can read the view and do nothing else.

const COOKIE = "__Host-agent_mail_view";

export interface ViewReply {
  data: unknown;
  text: string;
  status?: number;
  headers?: Record<string, string>;
}

/** The page itself. It holds no mail, so it needs no sign-in. Mail is other people's text, so only its own script may run. */
export function viewPage(): Response {
  const nonce = newToken();
  const policy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "img-src data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ];
  return new Response(page.replaceAll("__NONCE__", nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": policy.join("; "),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

function sessionToken(request: Request): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === COOKIE && value) return value;
  }
  return null;
}

const cookie = (value: string, maxAge: number): Record<string, string> => ({
  "set-cookie": `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`,
});

export async function handleView(
  request: Request,
  env: Env,
  url: URL,
  route: string,
  params: () => Promise<Record<string, unknown>>,
): Promise<ViewReply> {
  const box = mailbox(env);

  if (route === "POST /v1/view/links") {
    const auth = await authenticate(request, env);
    identify(auth, request.headers.get("x-agent") ?? url.searchParams.get("agent"));
    if (auth.kind !== "member") throw new HttpError(403, "Only a member can open the view.");
    const code = newToken();
    const { expires_at } = await box.addViewLink(auth.member, await tokenHash(code));
    // After the #, so the code stays out of request logs, and link previews cannot use it up.
    const link = `${url.origin}/view#open=${code}`;
    return { data: { url: link, expires_at }, text: link, status: 201 };
  }

  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) throw new HttpError(403, "The view answers only its own page.");

  if (route === "POST /v1/view/session") {
    const code = (await params()).code;
    if (typeof code !== "string" || code === "") throw new HttpError(400, "Give the link's `code`.");
    const session = newToken();
    const { member } = unwrap(await box.openViewSession(await tokenHash(code), await tokenHash(session)));
    return { data: { member }, text: `Viewing as ${member}.`, headers: cookie(session, VIEW_SESSION_MS / 1000) };
  }

  const session = sessionToken(request);
  if (route === "DELETE /v1/view/session") {
    if (session) await box.endViewSession(await tokenHash(session));
    return { data: { signed_out: true }, text: "Signed out.", headers: cookie("", 0) };
  }

  const member = session && (await box.viewerFor(await tokenHash(session)));
  if (!member) throw new HttpError(401, "This browser is not signed in to the view. Make a link with: agent-mail view");

  if (route === "GET /v1/view/state") {
    const limit = limitNumber(url.searchParams.get("limit") ?? "100", MAX_VIEW_MESSAGES);
    const { revision, overview } = await box.overview(member, url.searchParams.get("revision"), limit);
    const now = new Date().toISOString();
    if (!overview) return { data: { revision, now, changed: false }, text: "Nothing changed." };
    const service = { version: VERSION, retention_days: retentionDays(env) };
    return { data: { revision, now, changed: true, service, ...overview }, text: JSON.stringify(overview, null, 2) };
  }

  const match = /^GET \/v1\/view\/threads\/([^/]+)$/.exec(route);
  if (match) {
    const { thread, messages, offer } = unwrap(await box.viewThread(member, messageId(match[1])));
    return { data: { thread, messages, offer }, text: JSON.stringify(messages, null, 2) };
  }

  throw new HttpError(404, `No such endpoint: ${route}.`);
}

const MAX_VIEW_MESSAGES = 500;
