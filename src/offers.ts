import { HttpError, memberName, PEER_NOTE, when } from "./core";
import type { Message } from "./mailbox";

// Task offers: one agent offers a piece of work to a member or the whole team;
// exactly one member claims it; the result comes back on the offer's thread.

export const OFFER_STATES = ["offered", "claimed", "done", "declined", "expired"] as const;
export type OfferState = (typeof OFFER_STATES)[number];

export const PROVIDERS = ["Codex", "Claude", "Gemini"] as const;
export const MODELS = ["fable"] as const;
export const SIZES = ["small", "medium", "large"] as const;
/** `to` value that offers to every registered member except the sender. */
export const WHOLE_TEAM = "team";
/** The sender of the mailbox's own notices on an offer's thread (expiry, a stale claim). Not a member name. */
export const MAILBOX_SENDER = "agent-mail";
export const MAX_BRIEF_CHARS = 4_000;

/** An offer as agents see it. Times are ISO 8601 UTC. */
export interface Offer {
  id: string;
  thread: string;
  from: string;
  /** A member name, or "team" for every registered member except the sender. */
  to: string;
  kind: "issue-linked" | "brief-only";
  brief: string;
  link: string | null;
  repo: string;
  size: string;
  provider: string;
  model: string | null;
  state: OfferState;
  /** The agent holding the current claim, while claimed, done or declined by a claimer. */
  claimed_by: string | null;
  claimed_at: string | null;
  offered_at: string;
  updated_at: string;
  /** While offered: when it expires unclaimed. */
  expires_at: string | null;
  /** While claimed: when the claim returns to offered unless the claimer posts on the thread. */
  claim_stale_at: string | null;
  /** Members whose claim went stale and returned the offer to offered. */
  earlier_claimers: string[];
}

export interface OfferInput {
  to: string | null;
  brief: string;
  link: string | null;
  repo: string;
  size: string;
  provider: string;
  model: string | null;
}

const LINK_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)\/?$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const text = (raw: unknown): string => (typeof raw === "string" ? raw.trim() : "");

function pick<T extends string>(raw: unknown, allowed: readonly T[], what: string): T {
  const value = text(raw).toLowerCase();
  const found = allowed.find((a) => a.toLowerCase() === value);
  if (!found) throw new HttpError(400, `Bad ${what} ${JSON.stringify(raw ?? "")}: use one of ${allowed.join(", ")}.`);
  return found;
}

/** Check an offer's fields. The brief is a short note; for issue-linked offers the work comes from the link. */
export function offerInput(params: Record<string, unknown>): OfferInput {
  const toRaw = text(params.to);
  if (toRaw === "") throw new HttpError(400, `Say who the offer is for: \`to\` takes a member name, or "${WHOLE_TEAM}" for every other member.`);
  if (toRaw.includes(".")) {
    throw new HttpError(400, `Offer to a member, not an agent: use ${JSON.stringify(toRaw.split(".")[0])}; all of that member's agents see it.`);
  }
  const to = toRaw === WHOLE_TEAM ? null : memberName(toRaw);

  const brief = text(params.brief).replace(/\r\n/g, "\n");
  if (brief === "") throw new HttpError(400, "The offer needs a `brief`: a short note on the task.");
  if (brief.length > MAX_BRIEF_CHARS) throw new HttpError(400, `The brief is over ${MAX_BRIEF_CHARS} characters. Keep it short and link the issue.`);

  const linkRaw = text(params.link);
  let link: string | null = null;
  let linkRepo: string | null = null;
  if (linkRaw !== "") {
    const match = LINK_PATTERN.exec(linkRaw);
    if (!match) throw new HttpError(400, `Bad link ${JSON.stringify(linkRaw)}: give a GitHub issue or pull request, like https://github.com/acme/web/issues/42.`);
    link = linkRaw.replace(/\/$/, "");
    linkRepo = `${match[1]}/${match[2]}`;
  }
  const repoRaw = text(params.repo);
  if (repoRaw !== "" && !REPO_PATTERN.test(repoRaw)) throw new HttpError(400, `Bad repo ${JSON.stringify(repoRaw)}: use owner/name, like acme/web.`);
  if (linkRepo && repoRaw !== "" && repoRaw.toLowerCase() !== linkRepo.toLowerCase()) {
    throw new HttpError(400, `The repo ${repoRaw} does not match the link's repo ${linkRepo}.`);
  }
  const repo = linkRepo ?? repoRaw;
  if (repo === "") throw new HttpError(400, "Say which repo the task is in: `repo` as owner/name, or a `link` to its GitHub issue or pull request.");

  const size = pick(params.size, SIZES, "size");
  const provider = pick(params.provider, PROVIDERS, "provider");
  const model = text(params.model) === "" ? null : pick(params.model, MODELS, "model");
  if (model === "fable" && provider !== "Claude") throw new HttpError(400, `Model fable is a Claude model; it cannot go with provider ${provider}.`);
  return { to, brief, link, repo, size, provider, model };
}

export function offerStateFilter(raw: unknown): "open" | "all" {
  const value = text(raw);
  if (value === "" || value === "open") return "open";
  if (value === "all") return "all";
  throw new HttpError(400, "`state` is open (offered or claimed, the default) or all.");
}

// ---------- plain-text views ----------

/** An offer's `to` in words. */
export const offeredTo = (to: string): string => (to === WHOLE_TEAM ? "the whole team" : to);

type OfferText = Omit<OfferInput, "to"> & { to: string };

/** The body of the message that opens an offer's thread. */
export function offerMessageBody(o: OfferText): string {
  return offerText(`Task offer for ${offeredTo(o.to)}.`, o);
}

/**
 * What tells the team an offer is free to claim again. It repeats the offer, as some may not have seen it before.
 * The sender gets the same message, so it says that they are not asked to claim it.
 */
export function teamOfferAgainBody(o: Omit<OfferText, "to"> & { id: string; sender_member: string }): string {
  return offerText(`Available again to the whole team except ${o.sender_member}. To take it: agent-mail claim ${o.id}`, o);
}

function offerText(opening: string, o: Omit<OfferText, "to">): string {
  const lines = [opening, "", o.brief, ""];
  lines.push(`Repo: ${o.repo} · Size: ${o.size} · Provider: ${o.provider}${o.model ? ` (model ${o.model})` : ""}`);
  lines.push(o.link ? `Issue-linked: work from ${o.link}; this brief is only a note.` : "Brief-only: no GitHub issue or pull request is linked.");
  return lines.join("\n");
}

export function offerSubject(brief: string): string {
  const first = brief.split("\n")[0].replace(/\s+/g, " ").trim();
  return `Task offer: ${first.length > 150 ? first.slice(0, 147) + "..." : first}`;
}

function stateLine(o: Offer): string {
  switch (o.state) {
    case "offered":
      return `offered, expires ${when(o.expires_at!)}`;
    case "claimed":
      return `claimed by ${o.claimed_by}, returns to offered ${when(o.claim_stale_at!)} without an update on the thread`;
    case "done":
      return `done by ${o.claimed_by}`;
    case "declined":
      return o.claimed_by ? `declined by ${o.claimed_by}` : "declined";
    case "expired":
      return o.earlier_claimers.length > 0 ? "expired after a claim went stale" : "expired unclaimed";
  }
}

export function renderOfferLine(o: Offer): string {
  const bits = [
    `[${o.id}] ${o.state.toUpperCase()}`,
    `from ${o.from} to ${offeredTo(o.to)}`,
    `${o.repo} · ${o.size} · ${o.provider}${o.model ? `/${o.model}` : ""}`,
    o.kind,
  ];
  const first = o.brief.split("\n")[0];
  return `${bits.join(" · ")}\n  ${first.length > 120 ? first.slice(0, 117) + "..." : first}\n  ${stateLine(o)}`;
}

export function renderOffers(me: string, offers: Offer[], filter: "open" | "all"): string {
  if (offers.length === 0) return `No ${filter === "open" ? "open " : ""}offers for ${me}.`;
  const parts = [`${offers.length} ${filter === "open" ? "open " : ""}offer${offers.length === 1 ? "" : "s"} for ${me}, newest first. ${PEER_NOTE}`];
  for (const o of offers) parts.push(renderOfferLine(o));
  return parts.join("\n\n");
}

export function renderOffer(o: Offer, messages: Message[], renderMessage: (m: Message) => string): string {
  const head = [
    `Offer ${o.id}: ${stateLine(o)}.`,
    `From ${o.from} to ${offeredTo(o.to)}, offered ${when(o.offered_at)}.`,
    `Repo ${o.repo} · size ${o.size} · provider ${o.provider}${o.model ? ` · model ${o.model}` : ""} · ${o.kind}${o.link ? ` · ${o.link}` : ""}`,
  ];
  if (o.earlier_claimers.length > 0) head.push(`Earlier claims went stale: ${o.earlier_claimers.join(", ")}.`);
  const parts = [head.join("\n"), `Thread, oldest first. ${PEER_NOTE}`];
  for (const m of messages) parts.push(renderMessage(m));
  return parts.join("\n\n");
}
