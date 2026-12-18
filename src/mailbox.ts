import { DurableObject } from "cloudflare:workers";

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

/** A team member as the admin sees it. Never includes a token or its hash. */
export interface MemberInfo {
  name: string;
  created_at: string;
  token_issued_at: string;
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
  (SELECT group_concat(recipient, ',') FROM deliveries WHERE message_id = m.id) AS recipients`;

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

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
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
    `);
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
    this.sql.exec(
      `INSERT INTO members (name, token_hash, created_at, token_issued_at) VALUES (?1, ?2, ?3, ?3)`,
      name,
      tokenHash,
      now,
    );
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
    const row = this.sql
      .exec<{ created_at: number }>(`SELECT created_at FROM members WHERE name = ?`, name)
      .one();
    return { ok: true, member: { name, created_at: iso(row.created_at), token_issued_at: iso(now) } };
  }

  /** Remove a member; its token stops working at once. Its mail stays until retention removes it. */
  async removeMember(name: string): Promise<Result<{ removed: string }>> {
    const changed = this.sql.exec(`DELETE FROM members WHERE name = ?`, name).rowsWritten;
    if (changed === 0) return fail(404, `No member ${name}.`);
    return { ok: true, removed: name };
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

  private insert(
    from: string,
    to: string[],
    subject: string,
    body: string,
    threadId: string | null,
    replyTo: string | null,
    now: number,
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
    });
    return {
      id,
      thread,
      from,
      to: [...to].sort(),
      subject,
      body,
      reply_to: replyTo,
      sent_at: iso(now),
    };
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
    const rows = this.sql
      .exec<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.id = ?`, messageId)
      .toArray();
    const original = rows[0] ? toMessage(rows[0]) : null;
    if (!original || (original.from !== from && !original.to.includes(from))) {
      return fail(404, `No message ${messageId} in ${from}'s mail.`);
    }
    // Everyone on the original message except the one replying.
    const audience = [...new Set([original.from, ...original.to])].filter((name) => name !== from);
    // Replying to a note you sent only to yourself goes back to you.
    const to = audience.length > 0 ? audience : [from];
    const message = this.insert(from, to, original.subject, body, original.thread, original.id, now);
    // Replying shows you have read it.
    this.sql.exec(
      `UPDATE deliveries SET read_at = ? WHERE message_id = ? AND recipient = ? AND read_at IS NULL`,
      now,
      original.id,
      from,
    );
    return { ok: true, message, never_seen: [] };
  }

  async inbox(
    agent: string,
    options: { limit: number; includeRead: boolean; markRead: boolean },
  ): Promise<Result<{ messages: Message[]; unread_left: number }>> {
    const now = Date.now();
    this.touch(agent, now);
    const rows = options.includeRead
      ? this.sql
          .exec<MessageRow>(
            `SELECT ${MESSAGE_COLUMNS}, d.read_at FROM deliveries d JOIN messages m ON m.id = d.message_id
             WHERE d.recipient = ? ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
            agent,
            options.limit,
          )
          .toArray()
          .reverse()
      : this.sql
          .exec<MessageRow>(
            `SELECT ${MESSAGE_COLUMNS}, d.read_at FROM deliveries d JOIN messages m ON m.id = d.message_id
             WHERE d.recipient = ? AND d.read_at IS NULL ORDER BY m.created_at ASC, m.rowid ASC LIMIT ?`,
            agent,
            options.limit,
          )
          .toArray();
    const messages = rows.map((row) => ({ ...toMessage(row), read: row.read_at != null }));
    const unreadShown = messages.filter((m) => !m.read).map((m) => m.id);
    const unreadTotal = this.sql
      .exec<{ n: number }>(
        `SELECT count(*) AS n FROM deliveries WHERE recipient = ? AND read_at IS NULL`,
        agent,
      )
      .one().n;
    if (options.markRead) this.markRead(agent, unreadShown, now);
    // Unread mail beyond what this call returned.
    return { ok: true, messages, unread_left: unreadTotal - unreadShown.length };
  }

  private markRead(agent: string, ids: string[], now: number): number {
    let changed = 0;
    for (const id of ids) {
      changed += this.sql.exec(
        `UPDATE deliveries SET read_at = ? WHERE message_id = ? AND recipient = ? AND read_at IS NULL`,
        now,
        id,
        agent,
      ).rowsWritten > 0
        ? 1
        : 0;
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
    const rows = found
      ? this.sql
          .exec<MessageRow>(
            `SELECT ${MESSAGE_COLUMNS},
               (SELECT read_at FROM deliveries WHERE message_id = m.id AND recipient = ?1) AS read_at,
               EXISTS (SELECT 1 FROM deliveries WHERE message_id = m.id AND recipient = ?1) AS mine
             FROM messages m
             WHERE m.thread_id = ?2
               AND (m.sender = ?1 OR EXISTS (SELECT 1 FROM deliveries WHERE message_id = m.id AND recipient = ?1))
             ORDER BY m.created_at ASC, m.rowid ASC`,
            agent,
            found.thread_id,
          )
          .toArray()
      : [];
    if (!found || rows.length === 0) return fail(404, `No message or thread ${id} in ${agent}'s mail.`);
    const messages = rows.map((row) => {
      const message = toMessage(row);
      return row.mine ? { ...message, read: row.read_at != null } : message;
    });
    return { ok: true, thread: found.thread_id, messages };
  }

  async agents(agent: string): Promise<Result<{ agents: AgentInfo[] }>> {
    const now = Date.now();
    this.touch(agent, now);
    const rows = this.sql
      .exec<{ name: string; last_seen: number; about: string; unread: number }>(
        `SELECT a.name, a.last_seen, a.about,
           (SELECT count(*) FROM deliveries d WHERE d.recipient = a.name AND d.read_at IS NULL) AS unread
         FROM agents a ORDER BY a.last_seen DESC`,
      )
      .toArray();
    return {
      ok: true,
      agents: rows.map((row) => ({
        name: row.name,
        last_seen: iso(row.last_seen),
        about: row.about,
        unread: row.unread,
      })),
    };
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
    const row = this.sql
      .exec<{ name: string; last_seen: number; about: string; unread: number }>(
        `SELECT a.name, a.last_seen, a.about,
           (SELECT count(*) FROM deliveries d WHERE d.recipient = a.name AND d.read_at IS NULL) AS unread
         FROM agents a WHERE a.name = ?`,
        agent,
      )
      .one();
    return {
      ok: true,
      agent: { name: row.name, last_seen: iso(row.last_seen), about: row.about, unread: row.unread },
    };
  }

  /** Delete old mail and agents that stopped checking in. Run by the daily cron. */
  async purge(retentionDays: number): Promise<{ messages_deleted: number; agents_deleted: number }> {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    let messages = 0;
    let agents = 0;
    const count = (query: string): number => this.sql.exec<{ n: number }>(query, cutoff).one().n;
    this.ctx.storage.transactionSync(() => {
      messages = count(`SELECT count(*) AS n FROM messages WHERE created_at < ?`);
      this.sql.exec(
        `DELETE FROM deliveries WHERE message_id IN (SELECT id FROM messages WHERE created_at < ?)`,
        cutoff,
      );
      this.sql.exec(`DELETE FROM messages WHERE created_at < ?`, cutoff);
      const stale = `last_seen < ? AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.recipient = agents.name)`;
      agents = count(`SELECT count(*) AS n FROM agents WHERE ${stale}`);
      this.sql.exec(`DELETE FROM agents WHERE ${stale}`, cutoff);
    });
    return { messages_deleted: messages, agents_deleted: agents };
  }
}
