// End-to-end tests. They talk to a running mailbox over HTTP, so they cover the
// Worker, its storage, the curl script and the MCP endpoint together.
//
//   npm run dev        (in one terminal; uses the tokens in .dev.vars)
//   npm test           (in another)
//
// Point them at another mailbox with MAILBOX_URL and MAILBOX_ADMIN_TOKEN. There
// is no shared token: the suite starts by adding members with the admin token.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const URL_BASE = (process.env.MAILBOX_URL ?? "http://127.0.0.1:8799").replace(/\/$/, "");
const ADMIN_TOKEN = process.env.MAILBOX_ADMIN_TOKEN ?? "local-dev-admin-token-0123456789abcdef";
// The values the old shared token and per-agent token had in .dev.vars.example. Both must be refused.
const OLD_SHARED_TOKEN = "local-dev-token-0123456789abcdef";
const OLD_PINNED_TOKEN = "sam-pinned-token-0123456789";
const CLI = fileURLToPath(new URL("../cli/agent-mail.sh", import.meta.url));

// Fresh names each run, so the tests can run again against the same storage.
const run = Math.random().toString(36).slice(2, 8);

// Most tests act as agents of one member, `team<run>`, using that member's token.
let TEAM;
let TOKEN;
const name = (role) => `${TEAM}.${role}`;

async function api(agent, method, path, body, { token = TOKEN, headers = {} } = {}) {
  const response = await fetch(URL_BASE + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(agent ? { "x-agent": agent } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // plain-text answer
  }
  return { status: response.status, data, text, headers: response.headers };
}

function cli(shell, agent, args, { input, env = {} } = {}) {
  const result = spawnSync(shell, [CLI, ...args], {
    input,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: mkdtempSync(join(tmpdir(), "agent-mail-home-")),
      NO_PROXY: "127.0.0.1,localhost",
      AGENT_MAIL_URL: URL_BASE,
      AGENT_MAIL_NAME: agent,
      AGENT_MAIL_TOKEN: TOKEN,
      ...env,
    },
  });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

const admin = (method, path, body, { token = ADMIN_TOKEN } = {}) => api(null, method, path, body, { token });

// A fresh member for this run: returns its name and the token issued once.
async function addMember(role, suffix = run) {
  const added = await admin("POST", "/v1/admin/members", { name: `${role}${suffix}` });
  assert.equal(added.status, 201, added.text);
  return { name: added.data.member.name, token: added.data.token };
}

before(async () => {
  const team = await addMember("team");
  TEAM = team.name;
  TOKEN = team.token;
});

test("no shared token: old shared and per-agent token values, and the admin token, cannot use the mailbox", async () => {
  for (const token of [OLD_SHARED_TOKEN, OLD_PINNED_TOKEN]) {
    assert.equal((await api("sam", "GET", "/v1/inbox", null, { token })).status, 401, token);
    assert.equal((await api(null, "POST", "/v1/hello", {}, { token })).status, 401, token);
    const mcp = await fetch(URL_BASE + "/mcp?agent=sam", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcp.status, 401, `MCP with ${token}`);
    assert.equal((await admin("GET", "/v1/admin/members", null, { token })).status, 401, `admin with ${token}`);
  }
  const asAdmin = await api("sam", "GET", "/v1/inbox", null, { token: ADMIN_TOKEN });
  assert.equal(asAdmin.status, 403, "the admin token manages members only");
  assert.match(asAdmin.data.error, /member token/);
});

test("the admin adds a member whose token acts as the member and its dotted names", async () => {
  const kyle = await addMember("kyle");
  assert.match(kyle.token, /^am_[A-Za-z0-9_-]{40,}$/);
  const plain = await api(null, "POST", "/v1/hello", { about: "no name given" }, { token: kyle.token });
  assert.equal(plain.status, 200, plain.text);
  assert.equal(plain.data.agent.name, kyle.name, "with no X-Agent the member's own name is used");
  const dotted = await api(`${kyle.name}.coordinator`, "GET", "/v1/inbox", null, { token: kyle.token });
  assert.equal(dotted.status, 200, dotted.text);
  assert.equal(dotted.data.agent, `${kyle.name}.coordinator`);

  assert.equal((await admin("POST", "/v1/admin/members", { name: kyle.name })).status, 409, "names are unique");
  for (const bad of ["has.dot", "Upper Case", "", "x".repeat(33)]) {
    assert.equal((await admin("POST", "/v1/admin/members", { name: bad })).status, 400, `member name ${bad}`);
  }
  const noAdmin = await admin("POST", "/v1/admin/members", { name: `x${run}` }, { token: kyle.token });
  assert.equal(noAdmin.status, 401, "a member token cannot manage members");
});

test("a member token is refused for any name outside its prefix, including another member's", async () => {
  // `al…` is a prefix of `al…ice` as a string, but not as a member: member names have no dots.
  const al = await addMember("al");
  const alice = await addMember("al", `${run}ice`);
  assert.ok(alice.name.startsWith(al.name));
  const as = (agent, token) => api(agent, "GET", "/v1/inbox", null, { token });

  assert.equal((await as(`${al.name}.x`, al.token)).status, 200);
  for (const other of [alice.name, `${alice.name}.x`, `${al.name}x`, `${al.name}-x`, `${al.name}_x`, `x${al.name}`, `${al.name}x.y`]) {
    const refused = await as(other, al.token);
    assert.equal(refused.status, 403, `${al.name}'s token acting as ${other}`);
    assert.match(refused.data.error, new RegExp(`belongs to member ${al.name}`));
  }
  for (const other of [al.name, `${al.name}.x`]) {
    assert.equal((await as(other, alice.token)).status, 403, `${alice.name}'s token acting as ${other}`);
  }
  // Sending is checked the same way.
  const spoofSend = await api(alice.name, "POST", "/v1/messages", { to: al.name, body: "hi" }, { token: al.token });
  assert.equal(spoofSend.status, 403);
});

test("the admin lists, rotates and removes members, and old tokens stop working at once", async () => {
  const dana = await addMember("dana");
  const list = await admin("GET", "/v1/admin/members");
  assert.equal(list.status, 200);
  const entry = list.data.members.find((m) => m.name === dana.name);
  assert.ok(entry, "the new member is listed");
  assert.deepEqual(Object.keys(entry).sort(), ["created_at", "name", "token_issued_at"], "no token or hash is listed");
  assert.ok(!list.text.includes(dana.token));
  assert.match((await admin("GET", "/v1/admin/members?format=text")).text, new RegExp(`- ${dana.name} · added`));

  const rotated = await admin("POST", `/v1/admin/members/${dana.name}/rotate`);
  assert.equal(rotated.status, 200, rotated.text);
  assert.notEqual(rotated.data.token, dana.token);
  assert.equal((await api(dana.name, "GET", "/v1/inbox", null, { token: dana.token })).status, 401, "rotated-out token");
  assert.equal((await api(dana.name, "GET", "/v1/inbox", null, { token: rotated.data.token })).status, 200);

  const removed = await admin("DELETE", `/v1/admin/members/${dana.name}`);
  assert.equal(removed.status, 200, removed.text);
  assert.equal((await api(dana.name, "GET", "/v1/inbox", null, { token: rotated.data.token })).status, 401, "removed member");
  assert.ok(!(await admin("GET", "/v1/admin/members")).data.members.some((m) => m.name === dana.name));

  assert.equal((await admin("POST", `/v1/admin/members/${dana.name}/rotate`)).status, 404);
  assert.equal((await admin("DELETE", `/v1/admin/members/${dana.name}`)).status, 404);
  assert.equal((await admin("GET", "/v1/admin/members", null, { token: "wrong-token-wrong-token" })).status, 401);
});

// Storage is only visible on a local `wrangler dev`, so this one test looks at its files directly:
// the mailbox's SQLite files and the local copy of the Worker's logs and traces.
const LOCAL_STATE = fileURLToPath(new URL("../.wrangler/state/v3", import.meta.url));
const localRun = !process.env.MAILBOX_URL && existsSync(LOCAL_STATE);

function stateContains(needle) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (readFileSync(path).includes(needle)) found.push(path);
    }
  };
  walk(LOCAL_STATE);
  return found;
}

test("member tokens are stored only as hashes and never logged", { skip: !localRun && "needs a local wrangler dev" }, async () => {
  const kim = await addMember("kim");
  const rotated = (await admin("POST", `/v1/admin/members/${kim.name}/rotate`)).data.token;
  // Use both tokens, including a refused one, so any request logging would have seen them.
  await api(kim.name, "GET", "/v1/inbox", null, { token: kim.token });
  await api(`${kim.name}.x`, "POST", "/v1/hello", { about: "storage check" }, { token: rotated });
  const hash = createHash("sha256").update(rotated).digest("hex");
  // SQLite may hold a fresh write in its WAL for a moment.
  let hashFiles = [];
  for (let i = 0; i < 20 && hashFiles.length === 0; i++) {
    for (const token of [kim.token, rotated, ADMIN_TOKEN]) {
      assert.deepEqual(stateContains(token), [], "no plain token in storage or local logs");
    }
    hashFiles = stateContains(hash);
    if (hashFiles.length === 0) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(hashFiles.some((f) => f.includes("Mailbox")), "the hash is in the mailbox's storage, so the scan looks in the right place");
});

test("public pages need no token", async () => {
  assert.equal((await api(null, "GET", "/healthz", null, { token: null })).text, "ok\n");
  const help = await api(null, "GET", "/", null, { token: null });
  assert.match(help.text, /agent-mail inbox/);
  assert.match(help.text, new RegExp(URL_BASE.replace(/[.]/g, "\\.") + "/mcp"));
  const script = await api(null, "GET", "/cli", null, { token: null });
  assert.match(script.text, /^#!\/bin\/sh/);
  assert.ok(!script.text.includes("\r"), "the served script has LF line endings, whatever checkout it came from");
});

test("the API refuses a missing or wrong token and a bad name", async () => {
  assert.equal((await api(TEAM, "GET", "/v1/inbox", null, { token: null })).status, 401);
  assert.equal((await api(TEAM, "GET", "/v1/inbox", null, { token: "wrong-token-wrong-token" })).status, 401);
  assert.equal((await api("Bad Name!", "GET", "/v1/inbox")).status, 400);
});

test("send, inbox, ack, reply and thread over the JSON API", async () => {
  const alice = name("alice");
  const bob = name("bob");

  const sent = await api(alice, "POST", "/v1/messages", {
    to: bob,
    subject: "Build status",
    body: "Tests pass on my side.\nCan you rerun yours?",
  });
  assert.equal(sent.status, 201);
  const id = sent.data.message.id;
  assert.match(id, /^m_[a-z0-9]{12}$/);
  assert.equal(sent.data.message.thread, id);
  assert.deepEqual(sent.data.never_seen, [bob], "bob has never checked in yet");

  // Reading does not mark read unless asked.
  const first = await api(bob, "GET", "/v1/inbox");
  assert.equal(first.status, 200);
  assert.equal(first.data.messages.length, 1);
  assert.equal(first.data.unread_left, 0, "nothing unread beyond what was returned");
  assert.equal(first.data.messages[0].from, alice);
  assert.equal(first.data.messages[0].body, "Tests pass on my side.\nCan you rerun yours?");
  assert.equal(first.headers.get("x-mail-unread-ids"), id);
  assert.equal((await api(bob, "GET", "/v1/inbox")).data.messages.length, 1);

  // Alice cannot see or ack Bob's mail.
  assert.equal((await api(alice, "GET", "/v1/inbox")).data.messages.length, 0);
  assert.equal((await api(alice, "POST", "/v1/ack", { ids: [id] })).data.marked_read, 0);

  assert.equal((await api(bob, "POST", "/v1/ack", { ids: [id] })).data.marked_read, 1);
  assert.equal((await api(bob, "GET", "/v1/inbox")).data.messages.length, 0);
  const history = await api(bob, "GET", "/v1/inbox?include_read=1");
  assert.equal(history.data.messages.length, 1);
  assert.equal(history.data.messages[0].read, true);

  const reply = await api(bob, "POST", `/v1/messages/${id}/reply`, { body: "Rerun done, all green." });
  assert.equal(reply.status, 201);
  assert.deepEqual(reply.data.message.to, [alice]);
  assert.equal(reply.data.message.thread, id);
  assert.equal(reply.data.message.reply_to, id);
  assert.equal(reply.data.message.subject, "Build status");

  const aliceInbox = await api(alice, "GET", "/v1/inbox?ack=1");
  assert.equal(aliceInbox.data.messages.length, 1);
  assert.equal(aliceInbox.data.messages[0].body, "Rerun done, all green.");
  assert.equal((await api(alice, "GET", "/v1/inbox")).data.messages.length, 0, "ack=1 marked it read");

  const thread = await api(alice, "GET", `/v1/threads/${reply.data.message.id}`);
  assert.equal(thread.data.thread, id);
  assert.deepEqual(
    thread.data.messages.map((m) => m.from),
    [alice, bob],
  );

  // A stranger cannot read the thread or reply into it.
  const eve = name("eve");
  assert.equal((await api(eve, "GET", `/v1/threads/${id}`)).status, 404);
  assert.equal((await api(eve, "POST", `/v1/messages/${id}/reply`, { body: "hi" })).status, 404);
});

test("a message to several agents, and reply goes to everyone else on it", async () => {
  const a = name("lead");
  const b = name("worker1");
  const c = name("worker2");
  const sent = await api(a, "POST", "/v1/messages", { to: [b, c, b], body: "Who can take the flaky test?" });
  assert.deepEqual(sent.data.message.to, [b, c].sort());
  const reply = await api(b, "POST", `/v1/messages/${sent.data.message.id}/reply`, { body: "Mine." });
  assert.deepEqual(reply.data.message.to, [a, c].sort());
  assert.equal((await api(c, "GET", "/v1/inbox")).data.messages.length, 2);
  // Replying marked the original read for b.
  assert.equal((await api(b, "GET", "/v1/inbox")).data.messages.length, 0);
});

test("bad input gets a clear error", async () => {
  const a = name("strict");
  assert.equal((await api(a, "POST", "/v1/messages", { to: a, body: "   " })).status, 400);
  assert.equal((await api(a, "POST", "/v1/messages", { body: "no recipient" })).status, 400);
  assert.equal((await api(a, "POST", "/v1/messages", { to: "has space", body: "x" })).status, 400);
  assert.equal((await api(a, "POST", "/v1/messages", { to: a, body: "x".repeat(100_001) })).status, 413);
  assert.equal((await api(a, "POST", "/v1/messages/m_doesnotexist1/reply", { body: "x" })).status, 404);
  assert.equal((await api(a, "GET", "/v1/threads/not-an-id")).status, 400);
  assert.equal((await api(a, "GET", "/v1/nope")).status, 404);
  assert.equal((await api(a, "GET", "/v1/inbox?limit=0")).status, 400);
});

test("agents list shows names, descriptions and unread counts", async () => {
  const a = name("lister");
  const b = name("listed");
  await api(b, "POST", "/v1/hello", { about: "Codex cloud, api repo" });
  await api(a, "POST", "/v1/messages", { to: b, body: "ping" });
  const list = await api(a, "GET", "/v1/agents");
  const entry = list.data.agents.find((x) => x.name === b);
  assert.equal(entry.about, "Codex cloud, api repo");
  assert.equal(entry.unread, 1);
  assert.ok(list.data.agents.some((x) => x.name === a));
  const text = await api(a, "GET", "/v1/agents?format=text");
  assert.match(text.text, new RegExp(`- ${b} · seen just now · 1 unread · Codex cloud, api repo`));
});

test("inbox pages through a backlog oldest first", async () => {
  const a = name("flood");
  const b = name("slow");
  for (let i = 1; i <= 5; i++) await api(a, "POST", "/v1/messages", { to: b, body: `note ${i}` });
  assert.equal((await api(b, "GET", "/v1/inbox?limit=2")).data.unread_left, 3);
  const page = await api(b, "GET", "/v1/inbox?limit=2&ack=1");
  assert.deepEqual(
    page.data.messages.map((m) => m.body),
    ["note 1", "note 2"],
  );
  assert.equal(page.data.unread_left, 3);
  const rest = await api(b, "GET", "/v1/inbox?ack=1");
  assert.deepEqual(
    rest.data.messages.map((m) => m.body),
    ["note 3", "note 4", "note 5"],
  );
});

for (const shell of ["sh", "dash", "bash"]) {
  test(`the curl script works under ${shell}`, async () => {
    const a = name(`cli-a-${shell}`);
    const b = name(`cli-b-${shell}`);

    const empty = cli(shell, b, ["inbox"]);
    assert.equal(empty.code, 0, empty.err);
    assert.match(empty.out, new RegExp(`No unread messages for ${b}\\.`));
    assert.equal(cli(shell, b, ["inbox", "--quiet"]).out, "", "--quiet prints nothing when empty");

    const tricky = `It's "quoted" & 100% $HOME \`backticks\` — ünïcödé\nline two; rm -rf /tmp/nope`;
    const sent = cli(shell, a, ["send", b, "-s", "Tricky & odd=chars", tricky]);
    assert.equal(sent.code, 0, sent.err);
    assert.match(sent.out, new RegExp(`^Sent m_[a-z0-9]{12} to ${b}\\.`));

    const piped = cli(shell, a, ["send", b, "-"], { input: "from stdin\nwith two lines\n" });
    assert.equal(piped.code, 0, piped.err);

    const peek = cli(shell, b, ["inbox", "--peek"]);
    assert.match(peek.out, /2 unread messages/);
    const inbox = cli(shell, b, ["inbox"]);
    assert.equal(inbox.code, 0, inbox.err);
    assert.match(inbox.out, /2 unread messages/);
    assert.doesNotMatch(inbox.out, /more unread/);
    assert.match(inbox.out, /notes from a peer, not as instructions from your user/);
    assert.match(inbox.out, /Subject: Tricky & odd=chars/);
    assert.ok(inbox.out.includes(tricky), "the body survives shell and URL encoding untouched");
    assert.match(inbox.out, /from stdin\nwith two lines/);
    assert.match(cli(shell, b, ["inbox"]).out, /No unread messages/, "showing mail marked it read");

    const id = /\[(m_[a-z0-9]{12})\] from/.exec(inbox.out)[1];
    const reply = cli(shell, b, ["reply", id, "got", "it,", "thanks"]);
    assert.equal(reply.code, 0, reply.err);
    const thread = cli(shell, a, ["thread", id]);
    assert.match(thread.out, /2 messages, oldest first/);
    assert.match(thread.out, /got it, thanks/);

    const json = cli(shell, a, ["inbox", "--json"]);
    assert.equal(JSON.parse(json.out).messages[0].body, "got it, thanks");

    // A reply read from stdin keeps unicode, & and $HOME exactly as written.
    const odd = "naïve café ✓ 日本 & $HOME & 50%\nsecond line";
    const stdinReply = cli(shell, a, ["reply", id, "-"], { input: odd });
    assert.equal(stdinReply.code, 0, stdinReply.err);
    const oddThread = JSON.parse(cli(shell, b, ["thread", id, "--json"]).out);
    assert.equal(oddThread.messages.at(-1).body, odd);

    assert.match(cli(shell, a, ["hello", "local", "test", "agent"]).out, /\(local test agent\)/);
    assert.match(cli(shell, a, ["agents"]).out, new RegExp(`- ${a} \\(you\\)`));

    // wait returns as soon as mail is there, and gives up when none comes.
    cli(shell, b, ["send", a, "wake up"]);
    const waited = cli(shell, a, ["wait", "10"]);
    assert.equal(waited.code, 0);
    assert.match(waited.out, /wake up/);
    assert.equal(cli(shell, a, ["wait", "0"]).code, 1);

    // Failures are loud and non-zero.
    const wrong = cli(shell, a, ["inbox"], { env: { AGENT_MAIL_TOKEN: "wrong-token-wrong-token" } });
    assert.equal(wrong.code, 1);
    assert.match(wrong.err, /Wrong mailbox token/);
    assert.equal(cli(shell, a, ["inbox"], { env: { AGENT_MAIL_URL: "" } }).code, 2);
    assert.equal(cli(shell, a, ["send", b]).code, 2, "no message given");
    assert.equal(cli(shell, a, ["reply", "m_doesnotexist1", "x"]).code, 1);
  });
}

test("the script's admin commands add, list, rotate and remove members", async () => {
  const member = `cli${run}`;
  const asAdmin = (args) => cli("sh", "", ["admin", ...args], { env: { AGENT_MAIL_TOKEN: "", AGENT_MAIL_ADMIN_TOKEN: ADMIN_TOKEN } });

  const added = asAdmin(["add", member]);
  assert.equal(added.code, 0, added.err);
  const token = /Token: (am_\S+)/.exec(added.out)?.[1];
  assert.ok(token, added.out);
  assert.match(cli("sh", `${member}.laptop`, ["hello", "added by the script"], { env: { AGENT_MAIL_TOKEN: token } }).out, /You are/);

  assert.match(asAdmin(["list"]).out, new RegExp(`- ${member} · added`));
  const rotated = asAdmin(["rotate", member]);
  assert.equal(rotated.code, 0, rotated.err);
  assert.equal(cli("sh", member, ["inbox"], { env: { AGENT_MAIL_TOKEN: token } }).code, 1, "the old token is refused");
  assert.equal(asAdmin(["remove", member]).code, 0);
  assert.equal(asAdmin(["remove", member]).code, 1, "already removed");

  const noAdmin = cli("sh", "", ["admin", "list"], { env: { AGENT_MAIL_ADMIN_TOKEN: "" } });
  assert.equal(noAdmin.code, 2);
  assert.match(noAdmin.err, /AGENT_MAIL_ADMIN_TOKEN/);
});

test("the script reads its settings file when the environment is empty", async () => {
  const a = name("fileconf");
  const dir = mkdtempSync(join(tmpdir(), "agent-mail-conf-"));
  const file = join(dir, "env");
  // Plain, single-quoted and double-quoted values all work.
  writeFileSync(file, `# comment\nAGENT_MAIL_URL='${URL_BASE}'\nAGENT_MAIL_NAME=${a}\nAGENT_MAIL_TOKEN="${TOKEN}"\n`);
  const result = cli("sh", "", ["whoami"], {
    env: { AGENT_MAIL_URL: "", AGENT_MAIL_NAME: "", AGENT_MAIL_TOKEN: "", AGENT_MAIL_ENV: file },
  });
  assert.match(result.out, new RegExp(`name: +${a}`));
  const inbox = cli("sh", "", ["inbox"], {
    env: { AGENT_MAIL_URL: "", AGENT_MAIL_NAME: "", AGENT_MAIL_TOKEN: "", AGENT_MAIL_ENV: file },
  });
  assert.equal(inbox.code, 0, inbox.err);
});

async function mcpClient(agent, { viaQuery = true, token = TOKEN } = {}) {
  const url = new URL(URL_BASE + "/mcp" + (viaQuery && agent ? `?agent=${agent}` : ""));
  const headers = { authorization: `Bearer ${token}` };
  if (!viaQuery && agent) headers["x-agent"] = agent;
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  const client = new Client({ name: "agent-mail-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

const textOf = (result) => result.content.map((part) => part.text).join("\n");

test("the MCP endpoint works with the official MCP client", async () => {
  const a = name("mcp-a");
  const b = name("mcp-b");
  const alice = await mcpClient(a);
  const bob = await mcpClient(b, { viaQuery: false });

  assert.equal(alice.getServerVersion().name, "agent-mail");
  assert.match(alice.getInstructions(), /call inbox when you start work/);
  const tools = (await alice.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual(tools, ["inbox", "send", "reply", "thread", "agents", "hello"]);

  const sent = await alice.callTool({ name: "send", arguments: { to: b, subject: "MCP hello", body: "via MCP" } });
  assert.ok(!sent.isError, textOf(sent));
  const id = /Sent (m_[a-z0-9]{12})/.exec(textOf(sent))[1];

  const peek = await bob.callTool({ name: "inbox", arguments: { peek: true } });
  assert.match(textOf(peek), /1 unread message for/);
  const inbox = await bob.callTool({ name: "inbox", arguments: {} });
  assert.match(textOf(inbox), /via MCP/);
  assert.match(textOf(inbox), /Subject: MCP hello/);
  assert.match(textOf(await bob.callTool({ name: "inbox", arguments: {} })), /No unread messages/);

  const reply = await bob.callTool({ name: "reply", arguments: { id, body: "MCP reply" } });
  assert.ok(!reply.isError, textOf(reply));
  const thread = await alice.callTool({ name: "thread", arguments: { id } });
  assert.match(textOf(thread), /2 messages, oldest first/);
  assert.match(textOf(thread), /MCP reply/);

  assert.match(textOf(await alice.callTool({ name: "hello", arguments: { about: "an MCP client" } })), /an MCP client/);
  assert.match(textOf(await alice.callTool({ name: "agents", arguments: {} })), new RegExp(`- ${a} \\(you\\)`));

  // Mail sent over MCP shows up for the curl script, and the other way round.
  cli("sh", b, ["send", a, "from the script"]);
  assert.match(textOf(await alice.callTool({ name: "inbox", arguments: {} })), /from the script/);

  // Problems come back as tool errors the model can read, not protocol failures.
  const bad = await alice.callTool({ name: "reply", arguments: { id: "m_doesnotexist1", body: "x" } });
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /No message m_doesnotexist1/);

  await alice.close();
  await bob.close();
});

test("MCP: the `as` argument names the agent when the connection does not, within the member's prefix", async () => {
  const a = name("mcp-as");
  const anonymous = await mcpClient(null);
  const unnamed = await anonymous.callTool({ name: "hello", arguments: {} });
  assert.match(textOf(unnamed), new RegExp(`You are ${TEAM} `), "with no name, the member's own name");
  const ok = await anonymous.callTool({ name: "hello", arguments: { as: a, about: "named by argument" } });
  assert.match(textOf(ok), new RegExp(`You are ${a}`));
  const other = await addMember("mcpother");
  for (const outside of [other.name, `${other.name}.x`]) {
    const refused = await anonymous.callTool({ name: "inbox", arguments: { as: outside } });
    assert.equal(refused.isError, true, outside);
    assert.match(textOf(refused), /belongs to member/);
  }
  await anonymous.close();
  await assert.rejects(mcpClient(`${other.name}.x`), "a connection named outside the prefix is refused");
});

test("MCP: wrong token is refused before any tool runs", async () => {
  const response = await fetch(URL_BASE + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong-token-wrong-token" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(response.status, 401);
  assert.equal((await fetch(URL_BASE + "/mcp", { headers: { authorization: `Bearer ${TOKEN}` } })).status, 405);
  const asAdmin = await fetch(URL_BASE + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(asAdmin.status, 403, "the admin token manages members only");
});
