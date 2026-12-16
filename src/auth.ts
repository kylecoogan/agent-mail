import { agentName, HttpError, type Env } from "./core";

export interface Auth {
  /** Set when the token belongs to one agent; that agent is then the only name it can use. */
  pinned: string | null;
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Compare two secrets without leaking where they differ. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function pinnedTokens(env: Env): [string, string][] {
  if (!env.AGENT_TOKENS) return [];
  try {
    const parsed = JSON.parse(env.AGENT_TOKENS) as Record<string, unknown>;
    return Object.entries(parsed)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length >= 16)
      .map(([name, token]) => [agentName(name), token]);
  } catch {
    throw new HttpError(503, "The mailbox's AGENT_TOKENS setting is not valid JSON of name to token.");
  }
}

export async function authenticate(request: Request, env: Env): Promise<Auth> {
  const shared = env.MAILBOX_TOKEN && env.MAILBOX_TOKEN.length >= 16 ? env.MAILBOX_TOKEN : null;
  const pinned = pinnedTokens(env);
  if (!shared && pinned.length === 0) {
    throw new HttpError(503, "This mailbox has no token yet. Its owner sets one with: wrangler secret put MAILBOX_TOKEN (16 characters or more).");
  }
  const header = request.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  if (!token) throw new HttpError(401, "Missing token. Send the header `Authorization: Bearer <mailbox token>`.");
  let match: string | null | undefined;
  for (const [name, candidate] of pinned) {
    if (await sameSecret(token, candidate)) match = name;
  }
  if (match === undefined && shared && (await sameSecret(token, shared))) match = null;
  if (match === undefined) throw new HttpError(401, "Wrong mailbox token.");
  return { pinned: match };
}

/** Work out which agent is talking. A shared token trusts the name the agent gives. */
export function identify(auth: Auth, claimed: string | null | undefined): string {
  const name = claimed != null && claimed.trim() !== "" ? agentName(claimed) : null;
  if (auth.pinned) {
    if (name && name !== auth.pinned) {
      throw new HttpError(403, `This token belongs to ${auth.pinned}; it cannot act as ${name}.`);
    }
    return auth.pinned;
  }
  if (!name) {
    throw new HttpError(400, "Say which agent you are: send the header `X-Agent: <your-name>` (or add ?agent=<your-name> to the URL).");
  }
  return name;
}
