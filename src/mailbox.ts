import { DurableObject } from "cloudflare:workers";
import {
  offerMessageBody,
  offerSubject,
  teamOfferAgainBody,
  MAILBOX_SENDER,
  WHOLE_TEAM,
  type Offer,
  type OfferInput,
  type OfferState,
} from "./offers";

/** A message as agents see it. Times are ISO 8601 UTC. */
export interface Message {
  id: string;
  thread: string;
  from: string;
  to: string[];
  subject: string;
  body: string;
  reply_to: string | null;
  sent_at: string;
  /** Only set on inbox and thread views: whether the asking agent has read it. */
  read?: boolean;
}

export interface AgentInfo {
  name: string;
  last_seen: string;
  about: string;
  unread: number;
}

/** An offer (`id` is the offer's) or a reply that arrived for a member, without its body. `to` holds only that member's agents. */
export interface Alert {
  id: string;
  kind: "offer" | "reply";
  thread: string;
  from: string;
  to: string[];
  subject: string;
  sent_at: string;
}

/** A team member as the admin sees it. Never includes a token or its hash. */
export interface MemberInfo {
  name: string;
  created_at: string;
  token_issued_at: string;
}

/** One recipient of a message in the state view. Only the viewing member's own agents have their read marks shown. */
export interface ViewDelivery {
  to: string;
  read_at: string | null;
  /** False for other members' agents: whether they read it is theirs to know. */
  read_shown: boolean;
  /** False when nobody has ever checked in under this name, so it may be mistyped. */
  known: boolean;
  /** Set when the message announces an offer to every agent of the member `to`: which of them read it. */
  read_by?: { agent: string; read_at: string }[];
}

export interface ViewMessage {
  id: string;
  thread: string;
  from: string;
  subject: string;
  /** The whole text in a thread; its first characters in the overview. */
  body: string;
  body_chars: number;
  reply_to: string | null;
  sent_at: string;
  deliveries: ViewDelivery[];
}

/** Everything a member may see across all of their agents, for the state view. */
export interface Overview {
  member: string;
  agents: (AgentInfo & { first_seen: string; mine: boolean })[];
  /** Newest first. */
  messages: ViewMessage[];
  /** Whether older messages exist beyond these. */
  more: boolean;
  offers: Offer[];
}

export type Result<T> = ({ ok: true } & T) | { ok: false; status: number; error: string };

const fail = (status: number, error: string): { ok: false; status: number; error: string } => ({
  ok: false,
  status,
  error,
});

const iso = (ms: number): string => new Date(ms).toISOString();

const ID_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let out = "m_";
  for (const b of bytes) out += ID_ALPHABET[b % ID_ALPHABET.length];
  return out;
}

type MessageRow = {
  id: string;
  thread_id: string;
  sender: string;
  subject: string;
  body: string;
  reply_to: string | null;
  created_at: number;
  recipients: string | null;
  read_at?: number | null;
  mine?: number;
};

const MESSAGE_COLUMNS = `m.id, m.thread_id, m.sender, m.subject, m.body, m.reply_to, m.created_at,
  (SELECT group_concat(name, ',') FROM (
     SELECT recipient AS name FROM deliveries WHERE message_id = m.id
     UNION SELECT member FROM offer_deliveries WHERE message_id = m.id)) AS recipients`;

type AgentRow = { name: string; last_seen: number; about: string };

/** The member an agent name belongs to: `kyle` for `kyle` and `kyle.laptop`. Member names have no dots. */
export const memberOf = (agent: string): string => agent.split(".")[0];

/**
 * The unread messages in an agent's inbox (?1; ?2 is its member): what was sent to the agent itself, plus what
 * announces an offer to its member, which each of the member's agents reads for itself (`offer_reads`). Only an
 * offer's latest announcement is new mail, and only while the offer is free to claim. An agent the same message
 * was sent to directly has it once. Every prompt of every agent asks for this, so it looks only at unread mail
 * and open offers, never at what was read or has ended.
 */
const UNREAD_ITEMS = `
  SELECT message_id, read_at FROM deliveries WHERE recipient = ?1 AND read_at IS NULL
  UNION ALL
  SELECT d.message_id, NULL AS read_at
  FROM offers o CROSS JOIN offer_deliveries d ON d.message_id = o.announcement AND d.member = ?2
  WHERE o.state = 'offered'
    AND NOT EXISTS (SELECT 1 FROM offer_reads r WHERE r.message_id = d.message_id AND r.agent = ?1)
    AND NOT EXISTS (SELECT 1 FROM deliveries p WHERE p.message_id = d.message_id AND p.recipient = ?1)`;

/** All the messages in an agent's inbox, and when that agent read each. An offer it read stays, also once it ended. */
const INBOX_ITEMS = `
  SELECT message_id, read_at FROM deliveries WHERE recipient = ?1 AND read_at IS NOT NULL
  UNION ALL
  SELECT message_id, read_at FROM offer_reads WHERE agent = ?1
  UNION ALL ${UNREAD_ITEMS}`;

/**
 * A member name can pass to someone else: removed, then added again. `FORMER_MARK` cannot occur in a name, so
 * what belonged to `kyle` before is kept as `kyle~1`, and `kyle~1.laptop`, where no token can reach it.
 */
const FORMER_MARK = "~";

type OfferRow = {
  id: string;
  sender: string;
  sender_member: string;
  target: string | null;
  brief: string;
  link: string | null;
  repo: string;
  size: string;
  provider: string;
  model: string | null;
  state: OfferState;
  claimer: string | null;
  claimer_member: string | null;
  claimed_at: number | null;
  earlier_claimers: string;
  offered_at: number;
  updated_at: number;
  deadline: number | null;
  /** The message that last told people the offer is free: the one that opened it, or a notice that it is free again. */
  announcement: string;
};

/** The sender's member, the target member, and for team offers every member. */
function offerVisible(row: OfferRow, member: string): boolean {
  return row.sender_member === member || row.target === null || row.target === member;
}

function toOffer(row: OfferRow): Offer {
  return {
    id: row.id,
    thread: row.id,
    from: row.sender,
    to: row.target ?? WHOLE_TEAM,
    kind: row.link ? "issue-linked" : "brief-only",
    brief: row.brief,
    link: row.link,
    repo: row.repo,
    size: row.size,
    provider: row.provider,
    model: row.model,
    state: row.state,
    claimed_by: row.claimer,
    claimed_at: row.claimed_at == null ? null : iso(row.claimed_at),
    offered_at: iso(row.offered_at),
    updated_at: iso(row.updated_at),
    expires_at: row.state === "offered" && row.deadline != null ? iso(row.deadline) : null,
    claim_stale_at: row.state === "claimed" && row.deadline != null ? iso(row.deadline) : null,
    earlier_claimers: row.earlier_claimers ? row.earlier_claimers.split(",") : [],
  };
}

const HOUR_MS = 3_600_000;

type ViewRow = {
  id: string;
  thread_id: string;
  sender: string;
  subject: string;
  body: string;
  body_chars: number;
  reply_to: string | null;
  created_at: number;
};

/** How long a link to the state view waits to be opened, and how long the browser it opened stays signed in. */
const VIEW_LINK_MS = 15 * 60_000;
export const VIEW_SESSION_MS = 30 * 24 * HOUR_MS;
const VIEW_PREVIEW_CHARS = 240;
const VIEW_OFFERS = 50;
const VIEW_THREAD_MESSAGES = 200;
/** How long an offer may stay unclaimed, and how long a claim may go without an update from its claimer. */
export const DEFAULT_TIMERS = { unclaimedMs: 24 * HOUR_MS, claimIdleMs: 4 * HOUR_MS };

/** Local test settings may shorten the timers; the deployed defaults are 24 h and 4 h. */
function timersFrom(env: Record<string, unknown>): typeof DEFAULT_TIMERS {
  const seconds = (raw: unknown, fallback: number): number => {
    const n = Number(raw);
    return raw != null && raw !== "" && Number.isFinite(n) && n > 0 ? n * 1000 : fallback;
  };
  return {
    unclaimedMs: seconds(env.OFFER_UNCLAIMED_SECONDS, DEFAULT_TIMERS.unclaimedMs),
    claimIdleMs: seconds(env.CLAIM_IDLE_SECONDS, DEFAULT_TIMERS.claimIdleMs),
  };
}

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    thread: row.thread_id,
    from: row.sender,
    to: row.recipients ? row.recipients.split(",").sort() : [],
    subject: row.subject,
    body: row.body,
    reply_to: row.reply_to,
    sent_at: iso(row.created_at),
  };
}

/**
 * The whole mailbox lives in one SQLite-backed Durable Object, so every
 * read and write is strongly consistent and there is no database to provision.
 */
export class Mailbox extends DurableObject {
  private sql: SqlStorage;
  private timers: typeof DEFAULT_TIMERS;
  /** Sets one run of this object apart from the next, whose count of changes starts over. */
  private started = newId().slice(2);

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.timers = timersFrom((env ?? {}) as Record<string, unknown>);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        reply_to TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (thread_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_messages_created ON messages (created_at);
      CREATE TABLE IF NOT EXISTS deliveries (
        message_id TEXT NOT NULL,
        recipient TEXT NOT NULL,
        read_at INTEGER,
        PRIMARY KEY (message_id, recipient)
      );
      CREATE INDEX IF NOT EXISTS idx_deliveries_inbox ON deliveries (recipient, read_at);
      CREATE TABLE IF NOT EXISTS agents (
        name TEXT PRIMARY KEY,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL,
        about TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS members (
        name TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        token_issued_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS former_members (
        name TEXT PRIMARY KEY,
        times_removed INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS offers (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        sender_member TEXT NOT NULL,
        target TEXT,
        brief TEXT NOT NULL,
        link TEXT,
        repo TEXT NOT NULL,
        size TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT,
        state TEXT NOT NULL,
        claimer TEXT,
        claimer_member TEXT,
        claimed_at INTEGER,
        earlier_claimers TEXT NOT NULL DEFAULT '',
        offered_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deadline INTEGER,
        announcement TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_offers_deadline ON offers (deadline) WHERE deadline IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_offers_offered ON offers (offered_at);
      CREATE INDEX IF NOT EXISTS idx_offers_state ON offers (state);
      -- Announcements of an offer, for all of a member's agents. Mail to one agent is in deliveries.
      CREATE TABLE IF NOT EXISTS offer_deliveries (
        message_id TEXT NOT NULL,
        member TEXT NOT NULL,
        PRIMARY KEY (message_id, member)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS offer_reads (
        agent TEXT NOT NULL,
        message_id TEXT NOT NULL,
        read_at INTEGER NOT NULL,
        PRIMARY KEY (agent, message_id)
      ) WITHOUT ROWID;
      -- One-time links to the state view, and the browser sessions they opened. Only hashes, as for member tokens.
      CREATE TABLE IF NOT EXISTS view_access (
        hash TEXT PRIMARY KEY,
        member TEXT NOT NULL,
        kind TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
  }

  // ---------- task offers ----------

  /** A visible offer row for this member, or null. Team offers are visible to every member. */
  private offerRow(id: string, member: string): OfferRow | null {
    const row = this.sql.exec<OfferRow>(`SELECT * FROM offers WHERE id = ?`, id).toArray()[0];
    return row && offerVisible(row, member) ? row : null;
  }

  /** The whole team, as an offer from this member sees it: every registered member but the sender. */
  private teamOf(sender: string): string[] {
    return this.sql
      .exec<{ name: string }>(`SELECT name FROM members WHERE name != ? ORDER BY name`, sender)
      .toArray()
      .map((r) => r.name);
  }

  async createOffer(from: string, input: OfferInput): Promise<Result<{ offer: Offer; message: Message }>> {
    const now = Date.now();
    this.touch(from, now);
    const sender = memberOf(from);
    let to: string[];
    if (input.to !== null) {
      if (input.to === sender) return fail(400, "That is your own member name. Offer to a teammate, or to the team.");
      if (this.sql.exec(`SELECT 1 FROM members WHERE name = ?`, input.to).toArray().length === 0) {
        return fail(404, `No member ${input.to}. Offers go to a member name, or to "${WHOLE_TEAM}".`);
      }
      to = [input.to];
    } else {
      to = this.teamOf(sender);
      if (to.length === 0) return fail(400, "There are no other members to offer to yet.");
    }
    const target = input.to ?? WHOLE_TEAM;
    const message = this.insert(
      from,
      [],
      offerSubject(input.brief),
      offerMessageBody({ ...input, to: target }),
      null,
      null,
      now,
      to,
    );
    this.sql.exec(
      `INSERT INTO offers (id, sender, sender_member, target, brief, link, repo, size, provider, model, state, offered_at, updated_at, deadline, announcement)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'offered', ?11, ?11, ?12, ?1)`,
      message.id,
      from,
      sender,
      input.to,
      input.brief,
      input.link,
      input.repo,
      input.size,
      input.provider,
      input.model,
      now,
      now + this.timers.unclaimedMs,
    );
    await this.scheduleAlarm();
    return { ok: true, offer: this.offerById(message.id), message };
  }

  /**
   * Post a message on an offer's thread, as a reply to the offer; `label` goes in front of the offer's subject.
   * Whoever posts has seen the offer. With `members`, it goes to all of their agents too.
   */
  private postOnOffer(row: OfferRow, from: string, to: string[], label: string, body: string, now: number, members: string[] = []): Message {
    const subject = this.sql.exec<{ subject: string }>(`SELECT subject FROM messages WHERE id = ?`, row.id).toArray()[0]?.subject ?? "";
    this.markRead(from, [row.announcement], now);
    return this.insert(from, to, `${label} · ${subject}`, body, row.id, row.id, now, members);
  }

  /**
   * Claim an offer. The mailbox runs one request at a time and the update only
   * matches an offer still in `offered`, so of two claims exactly one wins.
   */
  async claimOffer(agent: string, id: string): Promise<Result<{ offer: Offer; message: Message }>> {
    const now = Date.now();
    this.touch(agent, now);
    await this.settleTimers(now);
    const member = memberOf(agent);
    const row = this.offerRow(id, member);
    if (!row) return fail(404, `No offer ${id} for ${agent}.`);
    if (row.sender_member === member) return fail(403, `Offer ${id} came from your member ${member}; a teammate claims it.`);
    const claimed = this.sql.exec(
      `UPDATE offers SET state = 'claimed', claimer = ?1, claimer_member = ?2, claimed_at = ?3, updated_at = ?3, deadline = ?4
       WHERE id = ?5 AND state = 'offered'`,
      agent,
      member,
      now,
      now + this.timers.claimIdleMs,
      id,
    ).rowsWritten;
    if (claimed === 0) {
      return fail(409, `Offer ${id} is already ${row.state}${row.claimer ? ` by ${row.claimer}` : ""}.`);
    }
    const message = this.postOnOffer(row, agent, [row.sender], "Claimed", `Claimed by ${agent}.`, now);
    await this.scheduleAlarm();
    return { ok: true, offer: this.offerById(id), message };
  }

  /** The members the offer was made to. */
  private offerAudience(row: OfferRow): string[] {
    return this.sql
      .exec<{ member: string }>(`SELECT member FROM offer_deliveries WHERE message_id = ? ORDER BY member`, row.id)
      .toArray()
      .map((r) => r.member);
  }

  /**
   * Finish a claimed offer as done, or decline it, with a message on its thread.
   * - The claimer's member finishes or declines its claim.
   * - The member an offer was made to may decline it while it is still offered. On a team
   *   offer that member's decline is only a note: the offer stays open for the others. Passing
   *   again with the same reason posts nothing (`repeated`).
   * - A member whose claim went stale may still post its result: it is kept on the
   *   thread, but the offer's state does not change.
   * With `unclaimedOnly`, nothing happens unless the offer is still offered: a claim rule's
   * decline must not undo a claim the member's other agent won while the rule was checked.
   */
  async finishOffer(
    agent: string,
    id: string,
    outcome: "done" | "declined",
    body: string,
    unclaimedOnly = false,
  ): Promise<Result<{ offer: Offer; message: Message; state_changed: boolean; repeated?: boolean }>> {
    const now = Date.now();
    this.touch(agent, now);
    await this.settleTimers(now);
    const member = memberOf(agent);
    const row = this.offerRow(id, member);
    if (!row) return fail(404, `No offer ${id} for ${agent}.`);
    if (unclaimedOnly && row.state !== "offered") {
      return fail(409, `Offer ${id} is already ${row.state}${row.claimer ? ` by ${row.claimer}` : ""}; nothing changed.`);
    }
    const label = outcome === "done" ? "Done" : "Declined";
    const notify = [...new Set([row.sender, row.claimer])].filter((n): n is string => !!n && n !== agent);
    const post = (subjectLabel: string) =>
      this.postOnOffer(row, agent, notify.length > 0 ? notify : [row.sender], subjectLabel, body, now);

    let next: OfferState | null = null;
    if (row.state === "claimed" && row.claimer_member === member) next = outcome;
    else if (outcome === "declined" && row.state === "offered" && row.sender_member !== member) {
      if (row.target === member) next = "declined";
      else {
        const label = `Passed by ${member}, still open`;
        // Each of the member's agents may run the same claim rule and get the same no: tell the sender once.
        const said = this.threadMessages(agent, row.id, true).find(
          (m) => memberOf(m.from) === member && m.subject.startsWith(label) && m.body === body,
        );
        return { ok: true, offer: toOffer(row), message: said ?? post(label), state_changed: false, repeated: !!said };
      }
    } else if (row.sender_member !== member && row.earlier_claimers.split(",").includes(member)) {
      const message = post(`${label} after the claim went stale, offer stays ${row.state}`);
      return { ok: true, offer: toOffer(row), message, state_changed: false };
    }
    if (!next) {
      const why =
        row.state === "claimed"
          ? `it is claimed by ${row.claimer}`
          : row.state === "offered"
            ? "nobody has claimed it"
            : `it is already ${row.state}`;
      return fail(409, `Cannot mark offer ${id} ${outcome}: ${why}.`);
    }
    this.sql.exec(`UPDATE offers SET state = ?, updated_at = ?, deadline = NULL WHERE id = ?`, next, now, id);
    const message = post(label);
    return { ok: true, offer: this.offerById(id), message, state_changed: true };
  }

  /**
   * Apply the offer deadlines that have passed: an unclaimed offer expires, and a claim
   * with no update from its claimer returns to offered. Each change leaves a notice on
   * the offer's thread; a team offer that returned is announced to the whole team again.
   * The alarm runs this at the earliest deadline; reads and claims also run it, so a late
   * alarm never shows a stale state.
   */
  private applyDueTimers(now: number): number {
    const due = this.sql
      .exec<OfferRow>(`SELECT * FROM offers WHERE deadline IS NOT NULL AND deadline <= ? ORDER BY deadline`, now)
      .toArray();
    for (const row of due) {
      const deadline = iso(row.deadline!);
      if (row.state === "offered") {
        this.sql.exec(`UPDATE offers SET state = 'expired', deadline = NULL, updated_at = ? WHERE id = ?`, now, row.id);
        const earlier = row.earlier_claimers.split(",").filter(Boolean);
        const why =
          earlier.length === 0
            ? `Nobody claimed this offer by ${deadline}, so it expired.`
            : `The earlier claim by ${earlier.join(", ")} went stale and nobody else took the offer by ${deadline}, so it expired.`;
        this.postOnOffer(row, MAILBOX_SENDER, [row.sender], "Expired", why, now);
      } else {
        // Only offered and claimed offers have a deadline, and a claimed one has its claimer.
        const claimer = row.claimer!;
        const earlier = [...new Set([...row.earlier_claimers.split(",").filter(Boolean), row.claimer_member!])].join(",");
        const lost = `${claimer}'s claim had no message from ${row.claimer_member} on this thread by ${deadline}, so the offer returned to offered and others may claim it. A result posted now is kept on the thread but does not change the offer.`;
        const toTeam = row.target === null;
        const notice = this.postOnOffer(
          row,
          MAILBOX_SENDER,
          [...new Set([claimer, row.sender])],
          toTeam ? "Available again, a claim went stale" : "Claim went stale",
          toTeam ? `${lost}\n\n${teamOfferAgainBody(row)}` : lost,
          now,
          toTeam ? this.teamOf(row.sender_member) : [],
        );
        this.sql.exec(
          `UPDATE offers SET state = 'offered', claimer = NULL, claimer_member = NULL, claimed_at = NULL,
             earlier_claimers = ?1, deadline = ?2, updated_at = ?3, announcement = ?4 WHERE id = ?5`,
          earlier,
          now + this.timers.unclaimedMs,
          now,
          toTeam ? notice.id : row.announcement,
          row.id,
        );
      }
    }
    return due.length;
  }

  /** Keep the alarm set for the earliest offer deadline, or clear it when there is none. */
  private async scheduleAlarm(): Promise<void> {
    const next = this.sql
      .exec<{ next: number | null }>(`SELECT min(deadline) AS next FROM offers WHERE deadline IS NOT NULL`)
      .one().next;
    const current = await this.ctx.storage.getAlarm();
    if (next == null) {
      if (current != null) await this.ctx.storage.deleteAlarm();
    } else if (current !== next) {
      await this.ctx.storage.setAlarm(next);
    }
  }

  /** Apply passed deadlines, then aim the alarm at the next one. */
  private async settleTimers(now: number): Promise<void> {
    if (this.applyDueTimers(now) > 0) await this.scheduleAlarm();
  }

  async alarm(): Promise<void> {
    this.applyDueTimers(Date.now());
    await this.scheduleAlarm();
  }

  private offerById(id: string): Offer {
    return toOffer(this.sql.exec<OfferRow>(`SELECT * FROM offers WHERE id = ?`, id).one());
  }

  async listOffers(agent: string, filter: "open" | "all", limit: number): Promise<Result<{ offers: Offer[] }>> {
    const now = Date.now();
    this.touch(agent, now);
    await this.settleTimers(now);
    const member = memberOf(agent);
    const rows = this.sql
      .exec<OfferRow>(
        `SELECT * FROM offers
         WHERE (sender_member = ?1 OR target = ?1 OR target IS NULL)
           AND (?2 = 'all' OR state IN ('offered', 'claimed'))
         ORDER BY offered_at DESC, rowid DESC LIMIT ?3`,
        member,
        filter,
        limit,
      )
      .toArray();
    return { ok: true, offers: rows.map(toOffer) };
  }

  async getOffer(agent: string, id: string): Promise<Result<{ offer: Offer; messages: Message[] }>> {
    const now = Date.now();
    this.touch(agent, now);
    await this.settleTimers(now);
    const row = this.offerRow(id, memberOf(agent));
    if (!row) return fail(404, `No offer ${id} for ${agent}.`);
    return { ok: true, offer: toOffer(row), messages: this.threadMessages(agent, row.id, true) };
  }

  /** Messages on a thread: all of them for an offer thread the agent's member can see, else only the agent's own. */
  private threadMessages(agent: string, threadId: string, wholeThread: boolean): Message[] {
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS},
           coalesce((SELECT read_at FROM deliveries WHERE message_id = m.id AND recipient = ?1),
             (SELECT read_at FROM offer_reads WHERE message_id = m.id AND agent = ?1)) AS read_at,
           (EXISTS (SELECT 1 FROM deliveries WHERE message_id = m.id AND recipient = ?1)
             OR EXISTS (SELECT 1 FROM offer_deliveries WHERE message_id = m.id AND member = ?1)
             OR EXISTS (SELECT 1 FROM offer_reads WHERE message_id = m.id AND agent = ?1)) AS mine
         FROM messages m
         WHERE m.thread_id = ?2
           AND (?3 OR m.sender = ?1 OR EXISTS (SELECT 1 FROM deliveries WHERE message_id = m.id AND recipient = ?1))
         ORDER BY m.created_at ASC, m.rowid ASC`,
        agent,
        threadId,
        wholeThread ? 1 : 0,
      )
      .toArray();
    return rows.map((row) => {
      const message = toMessage(row);
      return row.mine ? { ...message, read: row.read_at != null } : message;
    });
  }

  // ---------- members: only token hashes are stored, never tokens ----------

  /** The member a token hash belongs to, or null. */
  async memberFor(tokenHash: string): Promise<string | null> {
    const row = this.sql
      .exec<{ name: string }>(`SELECT name FROM members WHERE token_hash = ?`, tokenHash)
      .toArray()[0];
    return row ? row.name : null;
  }

  async addMember(name: string, tokenHash: string): Promise<Result<{ member: MemberInfo }>> {
    const now = Date.now();
    if (this.sql.exec(`SELECT 1 FROM members WHERE name = ?`, name).toArray().length > 0) {
      return fail(409, `${name} is already a member. Rotate its token instead.`);
    }
    this.ctx.storage.transactionSync(() => {
      // Mail sent to a removed member's name in the meantime was still meant for them.
      this.setFormerMemberAside(name);
      this.sql.exec(
        `INSERT INTO members (name, token_hash, created_at, token_issued_at) VALUES (?1, ?2, ?3, ?3)`,
        name,
        tokenHash,
        now,
      );
    });
    return { ok: true, member: { name, created_at: iso(now), token_issued_at: iso(now) } };
  }

  async listMembers(): Promise<Result<{ members: MemberInfo[] }>> {
    const rows = this.sql
      .exec<{ name: string; created_at: number; token_issued_at: number }>(
        `SELECT name, created_at, token_issued_at FROM members ORDER BY name`,
      )
      .toArray();
    return {
      ok: true,
      members: rows.map((r) => ({
        name: r.name,
        created_at: iso(r.created_at),
        token_issued_at: iso(r.token_issued_at),
      })),
    };
  }

  /** Replace a member's token; the old one stops working at once. */
  async rotateMember(name: string, tokenHash: string): Promise<Result<{ member: MemberInfo }>> {
    const now = Date.now();
    const changed = this.sql.exec(
      `UPDATE members SET token_hash = ?, token_issued_at = ? WHERE name = ?`,
      tokenHash,
      now,
      name,
    ).rowsWritten;
    if (changed === 0) return fail(404, `No member ${name}.`);
    this.sql.exec(`DELETE FROM view_access WHERE member = ?`, name);
    const row = this.sql
      .exec<{ created_at: number }>(`SELECT created_at FROM members WHERE name = ?`, name)
      .one();
    return { ok: true, member: { name, created_at: iso(row.created_at), token_issued_at: iso(now) } };
  }

  /**
   * Remove a member; its token stops working at once. Its mail and offers are kept until retention removes
   * them, under a name of the former member's own, so whoever is added under this name next starts empty.
   */
  async removeMember(name: string): Promise<Result<{ removed: string; kept_as: string }>> {
    return this.ctx.storage.transactionSync(() => {
      const changed = this.sql.exec(`DELETE FROM members WHERE name = ?`, name).rowsWritten;
      if (changed === 0) return fail(404, `No member ${name}.`);
      this.sql.exec(`DELETE FROM view_access WHERE member = ?`, name);
      this.sql.exec(
        `INSERT INTO former_members (name, times_removed) VALUES (?, 1)
         ON CONFLICT (name) DO UPDATE SET times_removed = times_removed + 1`,
        name,
      );
      return { ok: true, removed: name, kept_as: this.setFormerMemberAside(name)! };
    });
  }

  /**
   * Rename everything held under a removed member's name, and under its agents' names, to the former member's:
   * mail, read marks, agents, and its part in offers. Other members' copies stay as they are, showing that name.
   * Does nothing, and returns null, when the name was never removed.
   */
  private setFormerMemberAside(name: string): string | null {
    const times = this.sql
      .exec<{ times_removed: number }>(`SELECT times_removed FROM former_members WHERE name = ?`, name)
      .toArray()[0]?.times_removed;
    if (times === undefined) return null;
    const former = `${name}${FORMER_MARK}${times}`;
    const agentColumns = [
      ["messages", "sender"],
      ["deliveries", "recipient"],
      ["offer_deliveries", "member"],
      ["offer_reads", "agent"],
      ["agents", "name"],
      ["offers", "sender"],
      ["offers", "sender_member"],
      ["offers", "target"],
      ["offers", "claimer"],
      ["offers", "claimer_member"],
    ];
    for (const [table, column] of agentColumns) {
      // `kyle` itself, and from `kyle.` up to the character after the dot: every `kyle.<suffix>`.
      this.sql.exec(
        `UPDATE OR REPLACE ${table} SET ${column} = ?2 || substr(${column}, length(?1) + 1)
         WHERE ${column} = ?1 OR (${column} > ?1 || '.' AND ${column} < ?1 || '/')`,
        name,
        former,
      );
    }
    const claimedBefore = this.sql
      .exec<{ id: string; earlier_claimers: string }>(
        `SELECT id, earlier_claimers FROM offers WHERE instr(',' || earlier_claimers || ',', ',' || ? || ',') > 0`,
        name,
      )
      .toArray();
    for (const { id, earlier_claimers } of claimedBefore) {
      const renamed = earlier_claimers.split(",").map((member) => (member === name ? former : member));
      this.sql.exec(`UPDATE offers SET earlier_claimers = ? WHERE id = ?`, renamed.join(","), id);
    }
    return former;
  }

  /** Record that an agent checked in. Throttled so polling costs few writes. */
  private touch(agent: string, now: number): void {
    this.sql.exec(
      `INSERT INTO agents (name, first_seen, last_seen) VALUES (?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET last_seen = excluded.last_seen
       WHERE agents.last_seen < excluded.last_seen - 30000`,
      agent,
      now,
      now,
    );
  }

  /** Store a message for the agents in `to` and, when it announces an offer, for every agent of `members`. */
  private insert(
    from: string,
    to: string[],
    subject: string,
    body: string,
    threadId: string | null,
    replyTo: string | null,
    now: number,
    members: string[] = [],
  ): Message {
    const id = newId();
    const thread = threadId ?? id;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO messages (id, thread_id, sender, subject, body, reply_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        thread,
        from,
        subject,
        body,
        replyTo,
        now,
      );
      for (const recipient of to) {
        this.sql.exec(`INSERT INTO deliveries (message_id, recipient) VALUES (?, ?)`, id, recipient);
      }
      for (const member of members) {
        this.sql.exec(`INSERT INTO offer_deliveries (message_id, member) VALUES (?, ?)`, id, member);
      }
      // Any message from the claimer's member on a claimed offer's thread is an update: it restarts the stale timer.
      if (threadId) {
        this.sql.exec(
          `UPDATE offers SET deadline = ?1, updated_at = ?2 WHERE id = ?3 AND state = 'claimed' AND claimer_member = ?4`,
          now + this.timers.claimIdleMs,
          now,
          threadId,
          memberOf(from),
        );
      }
    });
    return {
      id,
      thread,
      from,
      to: [...new Set([...to, ...members])].sort(),
      subject,
      body,
      reply_to: replyTo,
      sent_at: iso(now),
    };
  }

  /** The agents a message was sent to by name. */
  private sentTo(id: string): string[] {
    return this.sql
      .exec<{ recipient: string }>(`SELECT recipient FROM deliveries WHERE message_id = ?`, id)
      .toArray()
      .map((r) => r.recipient);
  }

  private unknownAgents(names: string[]): string[] {
    return names.filter(
      (name) => this.sql.exec(`SELECT 1 FROM agents WHERE name = ?`, name).toArray().length === 0,
    );
  }

  async send(
    from: string,
    to: string[],
    subject: string,
    body: string,
  ): Promise<Result<{ message: Message; never_seen: string[] }>> {
    const now = Date.now();
    this.touch(from, now);
    const message = this.insert(from, to, subject, body, null, null, now);
    return { ok: true, message, never_seen: this.unknownAgents(to) };
  }

  async reply(
    from: string,
    messageId: string,
    body: string,
  ): Promise<Result<{ message: Message; never_seen: string[] }>> {
    const now = Date.now();
    this.touch(from, now);
    // A claim whose deadline has passed is over, even when the timer has not run yet: this message cannot revive it.
    await this.settleTimers(now);
    const rows = this.sql
      .exec<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.id = ?`, messageId)
      .toArray();
    const original = rows[0] ? toMessage(rows[0]) : null;
    const offer = original ? this.offerRow(original.thread, memberOf(from)) : null;
    if (!original || (!offer && original.from !== from && !original.to.includes(from))) {
      return fail(404, `No message ${messageId} in ${from}'s mail.`);
    }
    // On an offer's thread: the sender, the claimer and whoever wrote the message; else the offer's audience.
    // Nobody reads the mailbox's own name, so an answer to its notice goes to the others it was sent to by name:
    // not to the whole team, when it also announced the offer.
    // Elsewhere: everyone on the original message except the one replying.
    const wrote = original.from === MAILBOX_SENDER ? this.sentTo(original.id) : [original.from];
    const audience = offer
      ? [...new Set([offer.sender, offer.claimer, ...wrote])].filter((name): name is string => !!name && name !== from)
      : [...new Set([original.from, ...original.to])].filter((name) => name !== from);
    if (offer && audience.length === 0) audience.push(...this.offerAudience(offer).filter((name) => name !== from));
    // Replying to a note you sent only to yourself goes back to you.
    const to = audience.length > 0 ? audience : [from];
    const message = this.insert(from, to, original.subject, body, original.thread, original.id, now);
    // Replying shows you have read it.
    this.markRead(from, [original.id], now);
    return { ok: true, message, never_seen: [] };
  }

  async inbox(
    agent: string,
    options: { limit: number; includeRead: boolean; markRead: boolean },
  ): Promise<Result<{ messages: Message[]; unread_left: number }>> {
    const now = Date.now();
    this.touch(agent, now);
    const query = (items: string, order: string) =>
      this.sql
        .exec<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS}, i.read_at FROM (${items}) i CROSS JOIN messages m ON m.id = i.message_id ORDER BY ${order} LIMIT ?3`,
          agent,
          memberOf(agent),
          options.limit,
        )
        .toArray();
    const rows = options.includeRead
      ? query(INBOX_ITEMS, "m.created_at DESC, m.rowid DESC").reverse()
      : query(UNREAD_ITEMS, "m.created_at ASC, m.rowid ASC");
    const messages = rows.map((row) => ({ ...toMessage(row), read: row.read_at != null }));
    const unreadShown = messages.filter((m) => !m.read).map((m) => m.id);
    // Fewer than asked for means that these are all.
    const unreadTotal = rows.length < options.limit ? unreadShown.length : this.unreadCount(agent);
    if (options.markRead) this.markRead(agent, unreadShown, now);
    // Unread mail beyond what this call returned.
    return { ok: true, messages, unread_left: unreadTotal - unreadShown.length };
  }

  /**
   * The offers and replies delivered to any of the member's agents after the cursor, oldest first, and the
   * cursor for the next call. With no cursor it starts `sinceSeconds` ago (0: now, so nothing).
   * An offer that is free again after a stale claim is an offer once more, under its own id, unless it was taken
   * or ended since. Reads only: it neither marks mail read nor counts as the agent checking in.
   */
  async alerts(
    agent: string,
    after: number | null,
    sinceSeconds: number,
    limit: number,
  ): Promise<Result<{ alerts: Alert[]; cursor: number }>> {
    const newest = this.sql.exec<{ n: number | null }>(`SELECT max(rowid) AS n FROM messages`).one().n ?? 0;
    if (after === null && sinceSeconds === 0) after = newest;
    after ??=
      this.sql
        .exec<{ n: number | null }>(`SELECT max(rowid) AS n FROM messages WHERE created_at < ?`, Date.now() - sinceSeconds * 1000)
        .one().n ?? 0;
    const member = memberOf(agent);
    const rows = this.sql
      .exec<{ seq: number; id: string; thread_id: string; sender: string; subject: string; created_at: number; offered_to: string | null; sent_to: string | null }>(
        `SELECT * FROM (
           SELECT m.rowid AS seq, m.id, m.thread_id, m.sender, m.subject, m.created_at, m.reply_to,
             (SELECT d.member FROM offer_deliveries d WHERE d.message_id = m.id AND d.member = ?2
                AND (m.id = m.thread_id OR EXISTS (
                  SELECT 1 FROM offers o WHERE o.id = m.thread_id AND o.announcement = m.id AND o.state = 'offered'))) AS offered_to,
             (SELECT group_concat(d.recipient, ',') FROM deliveries d WHERE d.message_id = m.id AND d.recipient != m.sender
                AND (d.recipient = ?2 OR substr(d.recipient, 1, length(?2) + 1) = ?2 || '.')) AS sent_to
           FROM messages m WHERE m.rowid > ?1)
         WHERE offered_to IS NOT NULL OR (reply_to IS NOT NULL AND sent_to IS NOT NULL)
         ORDER BY seq LIMIT ?3`,
        // Row numbers restart once retention has emptied the mailbox; a cursor past the end then starts over.
        after > newest ? 0 : after,
        member,
        limit,
      )
      .toArray();
    return {
      ok: true,
      alerts: rows.map((row) => ({
        id: row.offered_to ? row.thread_id : row.id,
        kind: row.offered_to ? "offer" : "reply",
        thread: row.thread_id,
        from: row.sender,
        to: [...new Set([row.offered_to, ...(row.sent_to?.split(",") ?? [])])].filter((name) => name !== null).sort(),
        subject: row.subject,
        sent_at: iso(row.created_at),
      })),
      cursor: rows.length === limit ? rows[rows.length - 1].seq : newest,
    };
  }

  private unreadCount(agent: string): number {
    return this.sql
      .exec<{ n: number }>(`SELECT count(*) AS n FROM (${UNREAD_ITEMS})`, agent, memberOf(agent))
      .one().n;
  }

  /** Mark messages in the agent's inbox read, for that agent only. Returns how many were unread. */
  private markRead(agent: string, ids: string[], now: number): number {
    const member = memberOf(agent);
    let changed = 0;
    for (const id of ids) {
      const delivered = this.sql.exec(
        `UPDATE deliveries SET read_at = ? WHERE message_id = ? AND recipient = ? AND read_at IS NULL`,
        now,
        id,
        agent,
      ).rowsWritten;
      // An offer's announcement goes to the member; each of its agents keeps its own read mark, unless it got it by name.
      const offered = this.sql.exec(
        `INSERT OR IGNORE INTO offer_reads (agent, message_id, read_at)
         SELECT ?1, d.message_id, ?2 FROM offer_deliveries d WHERE d.message_id = ?4 AND d.member = ?3
           AND NOT EXISTS (SELECT 1 FROM deliveries WHERE message_id = ?4 AND recipient = ?1)`,
        agent,
        now,
        member,
        id,
      ).rowsWritten;
      if (delivered + offered > 0) changed++;
    }
    return changed;
  }

  async ack(agent: string, ids: string[]): Promise<Result<{ marked_read: number }>> {
    const now = Date.now();
    this.touch(agent, now);
    return { ok: true, marked_read: this.markRead(agent, ids, now) };
  }

  /** A whole conversation, given its thread id or the id of any message in it. */
  async thread(agent: string, id: string): Promise<Result<{ thread: string; messages: Message[] }>> {
    const now = Date.now();
    this.touch(agent, now);
    const found = this.sql
      .exec<{ thread_id: string }>(`SELECT thread_id FROM messages WHERE id = ?`, id)
      .toArray()[0];
    // An offer's whole thread is visible to every agent of the members who can see the offer.
    const offer = found ? this.offerRow(found.thread_id, memberOf(agent)) : null;
    const messages = found ? this.threadMessages(agent, found.thread_id, offer !== null) : [];
    if (!found || messages.length === 0) return fail(404, `No message or thread ${id} in ${agent}'s mail.`);
    return { ok: true, thread: found.thread_id, messages };
  }

  async agents(agent: string): Promise<Result<{ agents: AgentInfo[] }>> {
    const now = Date.now();
    this.touch(agent, now);
    const rows = this.sql
      .exec<AgentRow>(`SELECT name, last_seen, about FROM agents WHERE instr(name, ?) = 0 ORDER BY last_seen DESC`, FORMER_MARK)
      .toArray();
    return { ok: true, agents: rows.map((row) => this.agentInfo(row)) };
  }

  /** Check in and say what this agent is, so others can find it by name. */
  async hello(agent: string, about: string | null): Promise<Result<{ agent: AgentInfo }>> {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO agents (name, first_seen, last_seen, about) VALUES (?1, ?2, ?2, coalesce(?3, ''))
       ON CONFLICT (name) DO UPDATE SET last_seen = ?2, about = coalesce(?3, agents.about)`,
      agent,
      now,
      about,
    );
    const row = this.sql.exec<AgentRow>(`SELECT name, last_seen, about FROM agents WHERE name = ?`, agent).one();
    return { ok: true, agent: this.agentInfo(row) };
  }

  private agentInfo(row: AgentRow): AgentInfo {
    return { name: row.name, last_seen: iso(row.last_seen), about: row.about, unread: this.unreadCount(row.name) };
  }

  // ---------- the state view: reads across all of a member's agents, and counts as none of them checking in ----------

  async addViewLink(member: string, hash: string): Promise<{ expires_at: string }> {
    const now = Date.now();
    this.sql.exec(`DELETE FROM view_access WHERE expires_at <= ?`, now);
    const expires = now + VIEW_LINK_MS;
    this.sql.exec(`INSERT INTO view_access (hash, member, kind, expires_at) VALUES (?, ?, 'link', ?)`, hash, member, expires);
    return { expires_at: iso(expires) };
  }

  /** Use up a link and open a session with it. A link works once. */
  async openViewSession(linkHash: string, sessionHash: string): Promise<Result<{ member: string }>> {
    const now = Date.now();
    const link = this.sql
      .exec<{ member: string }>(
        `DELETE FROM view_access WHERE hash = ? AND kind = 'link' AND expires_at > ? RETURNING member`,
        linkHash,
        now,
      )
      .toArray()[0];
    if (!link) return fail(401, "This link has expired or was already used. Make a new one with: agent-mail view");
    this.sql.exec(
      `INSERT INTO view_access (hash, member, kind, expires_at) VALUES (?, ?, 'session', ?)`,
      sessionHash,
      link.member,
      now + VIEW_SESSION_MS,
    );
    return { ok: true, member: link.member };
  }

  async endViewSession(hash: string): Promise<void> {
    this.sql.exec(`DELETE FROM view_access WHERE hash = ? AND kind = 'session'`, hash);
  }

  async viewerFor(hash: string): Promise<string | null> {
    const row = this.sql
      .exec<{ member: string }>(
        `SELECT member FROM view_access WHERE hash = ? AND kind = 'session' AND expires_at > ?`,
        hash,
        Date.now(),
      )
      .toArray()[0];
    return row?.member ?? null;
  }

  /** Changes whenever anything stored changes, so an open page can ask often and mostly be told "nothing new". */
  private revision(): string {
    return `${this.started}-${this.sql.exec<{ n: number }>(`SELECT total_changes() AS n`).one().n}`;
  }

  /** What the member's agents can see together, newest first; no `overview` when nothing changed since `known`. */
  async overview(member: string, known: string | null, limit: number): Promise<{ revision: string; overview?: Overview }> {
    await this.settleTimers(Date.now());
    const revision = this.revision();
    if (known === revision) return { revision };
    const rows = this.viewRows(member, `substr(m.body, 1, ${VIEW_PREVIEW_CHARS})`, null, limit + 1);
    const agents = this.sql
      .exec<AgentRow & { first_seen: number }>(
        `SELECT name, first_seen, last_seen, about FROM agents WHERE instr(name, ?) = 0 ORDER BY last_seen DESC`,
        FORMER_MARK,
      )
      .toArray();
    const offers = this.sql
      .exec<OfferRow>(
        `SELECT * FROM offers WHERE sender_member = ?1 OR target = ?1 OR target IS NULL
         ORDER BY state IN ('offered', 'claimed') DESC, offered_at DESC LIMIT ?2`,
        member,
        VIEW_OFFERS,
      )
      .toArray();
    return {
      revision,
      overview: {
        member,
        agents: agents.map((row) => ({ ...this.agentInfo(row), first_seen: iso(row.first_seen), mine: memberOf(row.name) === member })),
        messages: rows.slice(0, limit).map((row) => this.toViewMessage(row, member)),
        more: rows.length > limit,
        offers: offers.map(toOffer),
      },
    };
  }

  /** One conversation with its whole text, oldest first, and its offer if it is about one. */
  async viewThread(member: string, id: string): Promise<Result<{ thread: string; messages: ViewMessage[]; offer: Offer | null }>> {
    const messages = this.viewRows(member, "m.body", id, VIEW_THREAD_MESSAGES).reverse();
    if (messages.length === 0) return fail(404, `No thread ${id} in your agents' mail.`);
    const offer = this.offerRow(id, member);
    return { ok: true, thread: id, messages: messages.map((row) => this.toViewMessage(row, member)), offer: offer && toOffer(offer) };
  }

  /** The messages at least one of the member's agents could read under its own name, newest first. */
  private viewRows(member: string, body: string, thread: string | null, limit: number): ViewRow[] {
    const own = (column: string) => `(${column} = ?1 OR (${column} > ?1 || '.' AND ${column} < ?1 || '/'))`;
    return this.sql
      .exec<ViewRow>(
        `SELECT m.id, m.thread_id, m.sender, m.subject, m.reply_to, m.created_at, ${body} AS body, length(m.body) AS body_chars
         FROM messages m
         WHERE (?2 IS NULL OR m.thread_id = ?2) AND (
           ${own("m.sender")}
           OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND ${own("d.recipient")})
           OR EXISTS (SELECT 1 FROM offer_deliveries d WHERE d.message_id = m.id AND d.member = ?1)
           OR EXISTS (SELECT 1 FROM offers o WHERE o.id = m.thread_id AND (o.sender_member = ?1 OR o.target = ?1 OR o.target IS NULL)))
         ORDER BY m.rowid DESC LIMIT ?3`,
        member,
        thread,
        limit,
      )
      .toArray();
  }

  private toViewMessage(row: ViewRow, member: string): ViewMessage {
    const readAt = (ms: number | null) => (ms == null ? null : iso(ms));
    const sent = this.sql
      .exec<{ recipient: string; read_at: number | null; known: number }>(
        `SELECT recipient, read_at, EXISTS (SELECT 1 FROM agents a WHERE a.name = d.recipient) AS known
         FROM deliveries d WHERE message_id = ? ORDER BY recipient`,
        row.id,
      )
      .toArray()
      .map((d): ViewDelivery => {
        const mine = memberOf(d.recipient) === member;
        return { to: d.recipient, read_at: mine ? readAt(d.read_at) : null, read_shown: mine, known: d.known === 1 };
      });
    const announced = this.sql
      .exec<{ member: string }>(`SELECT member FROM offer_deliveries WHERE message_id = ? ORDER BY member`, row.id)
      .toArray()
      .map((d): ViewDelivery => {
        const mine = d.member === member;
        const reads = mine
          ? this.sql
              .exec<{ agent: string; read_at: number }>(
                `SELECT agent, read_at FROM offer_reads WHERE message_id = ?1 AND (agent = ?2 OR (agent > ?2 || '.' AND agent < ?2 || '/')) ORDER BY read_at`,
                row.id,
                member,
              )
              .toArray()
          : [];
        return {
          to: d.member,
          read_at: readAt(reads[0]?.read_at ?? null),
          read_shown: mine,
          known: true,
          read_by: reads.map((r) => ({ agent: r.agent, read_at: iso(r.read_at) })),
        };
      });
    return {
      id: row.id,
      thread: row.thread_id,
      from: row.sender,
      subject: row.subject,
      body: row.body,
      body_chars: row.body_chars,
      reply_to: row.reply_to,
      sent_at: iso(row.created_at),
      deliveries: [...sent, ...announced],
    };
  }

  /** Delete mail and task offers older than the retention period, and agents that stopped checking in. Run by the daily cron. */
  async purge(
    retentionDays: number,
  ): Promise<{ retention_days: number; messages_deleted: number; offers_deleted: number; agents_deleted: number }> {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    let messages = 0;
    let offers = 0;
    let agents = 0;
    const count = (query: string): number => this.sql.exec<{ n: number }>(query, cutoff).one().n;
    this.ctx.storage.transactionSync(() => {
      offers = count(`SELECT count(*) AS n FROM offers WHERE offered_at < ?`);
      this.sql.exec(`DELETE FROM offers WHERE offered_at < ?`, cutoff);
      messages = count(`SELECT count(*) AS n FROM messages WHERE created_at < ?`);
      this.sql.exec(
        `DELETE FROM deliveries WHERE message_id IN (SELECT id FROM messages WHERE created_at < ?)`,
        cutoff,
      );
      this.sql.exec(
        `DELETE FROM offer_deliveries WHERE message_id IN (SELECT id FROM messages WHERE created_at < ?)`,
        cutoff,
      );
      this.sql.exec(
        `DELETE FROM offer_reads WHERE message_id IN (SELECT id FROM messages WHERE created_at < ?)`,
        cutoff,
      );
      this.sql.exec(`DELETE FROM messages WHERE created_at < ?`, cutoff);
      const stale = `last_seen < ? AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.recipient = agents.name)
        AND name NOT IN (SELECT member FROM offer_deliveries)`;
      agents = count(`SELECT count(*) AS n FROM agents WHERE ${stale}`);
      this.sql.exec(`DELETE FROM agents WHERE ${stale}`, cutoff);
    });
    await this.scheduleAlarm();
    return { retention_days: retentionDays, messages_deleted: messages, offers_deleted: offers, agents_deleted: agents };
  }
}
