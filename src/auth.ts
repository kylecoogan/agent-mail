import { agentName, HttpError, mailbox, type Env } from "./core";

/**
 * Who a request comes from: the admin, or a member whose agents may use the
 * member's name and any `<member>.<suffix>` name.
 */
export type Auth = { kind: "admin" } | { kind: "member"; member: string };

const ADMIN_MIN_CHARS = 16;

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** The hash stored for a member token. Tokens are random, so a fast hash is enough. */
export async function tokenHash(token: string): Promise<string> {
  return [...(await digest(token))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A new member token: 32 random bytes, base64url, with a recognisable prefix. */
export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `am_${b64}`;
}

/** Compare two secrets without leaking where they differ. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function adminToken(env: Env): string {
  const token = env.ADMIN_TOKEN;
  if (!token || token.length < ADMIN_MIN_CHARS) {
    throw new HttpError(
      503,
      `This mailbox has no admin token yet. Its owner sets one with: wrangler secret put ADMIN_TOKEN (${ADMIN_MIN_CHARS} characters or more).`,
    );
  }
  return token;
}

function bearer(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  if (!token) throw new HttpError(401, "Missing token. Send the header `Authorization: Bearer <your token>`.");
  return token;
}

/** The admin token, or the member whose token hash matches. There is no other kind of token. */
export async function authenticate(request: Request, env: Env): Promise<Auth> {
  const admin = adminToken(env);
  const token = bearer(request);
  if (await sameSecret(token, admin)) return { kind: "admin" };
  const member = await mailbox(env).memberFor(await tokenHash(token));
  if (!member) throw new HttpError(401, "Wrong mailbox token. Ask the mailbox admin for your member token.");
  return { kind: "member", member };
}

/** Only the admin token may manage members. */
export async function authenticateAdmin(request: Request, env: Env): Promise<void> {
  const admin = adminToken(env);
  if (!(await sameSecret(bearer(request), admin))) {
    throw new HttpError(401, "Wrong admin token. Managing members needs the admin token.");
  }
}

/** Work out which agent is talking: the name it gives, if its token may use that name. */
export function identify(auth: Auth, claimed: string | null | undefined): string {
  const name = claimed != null && claimed.trim() !== "" ? agentName(claimed) : null;
  if (auth.kind === "admin") {
    throw new HttpError(403, "The admin token only manages members. Use a member token to read and send mail.");
  }
  if (!name) return auth.member;
  if (name !== auth.member && !name.startsWith(`${auth.member}.`)) {
    throw new HttpError(
      403,
      `This token belongs to member ${auth.member}; it can act as ${auth.member} or ${auth.member}.<suffix>, not ${name}.`,
    );
  }
  return name;
}
