// The handoff scenario across both services: real `pacer` commands and the real `agent-mail`
// command, against a local Pacer sync server and a local mailbox. Only the repo's claim check is a stub.
//
//   PACER_CHECKOUT=<a built pacer checkout> npm run test:handoff
//
// Windows only. Git for Windows' own programs (C:\Program Files\Git\usr\bin, for sh) must be on PATH.
//
// It starts and stops everything it needs. Each member gets a home folder of their own inside one
// temporary folder: Pacer's settings, report, cache, encrypted token and installed command, and
// agent-mail's settings and claim rule, all live there. Your own Pacer is never used.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(ROOT, "cli", "agent-mail.sh");
const ISSUE = "https://github.com/acme/web/issues/42";
const ADMIN_TOKEN = `made-up-admin-${randomBytes(12).toString("hex")}`;

// What `agent-mail claim` exits with.
const CLAIMED = 0;
const DECLINED = 3;

function stop(message) {
  console.error(`handoff scenario: not run. ${message}`);
  process.exit(1);
}

// The checkout must be there, be Pacer, and have a build of its current source. There is no skip:
// without Pacer this command fails.
function findPacer() {
  if (process.platform !== "win32") stop("Pacer's team mode keeps its token in Windows protected storage, so this needs Windows.");
  const given = process.env.PACER_CHECKOUT;
  if (!given) stop("Set PACER_CHECKOUT to the path of a pacer checkout (github.com/kylecoogan/pacer).");
  const root = resolve(given);
  if (!existsSync(join(root, "server", "local.cjs")) || !existsSync(join(root, "src", "team", "team.cjs"))) {
    stop(`PACER_CHECKOUT (${root}) is not a pacer checkout with team mode.`);
  }
  const app = join(root, "build", "app");
  for (const folder of ["agents", "team"]) {
    for (const file of readdirSync(join(root, "src", folder))) {
      const built = join(app, folder, file);
      if (!existsSync(built) || !readFileSync(built).equals(readFileSync(join(root, "src", folder, file)))) {
        stop(`Pacer has no up-to-date build (${built}). In ${root}, run: npm ci && npm run build`);
      }
    }
  }
  const commit = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout?.trim();
  return { root, app, commit: commit || "unknown" };
}

function findOnPath(program) {
  const folder = process.env.PATH.split(delimiter).find((dir) => dir && existsSync(join(dir, program)));
  return folder ?? stop(`${program} is not on PATH. With Git for Windows, add C:\\Program Files\\Git\\usr\\bin.`);
}

const pacer = findPacer();
const SYSTEM = join(process.env.SystemRoot, "System32");
// Members see only sh, node and Windows itself, so never a `pacer` installed on this computer.
const MEMBER_PATH = [findOnPath("sh.exe"), dirname(process.execPath), SYSTEM].join(delimiter);

const temp = mkdtempSync(join(tmpdir(), "agent-mail-handoff-"));

// ---------- clean-up ----------
// Set up before anything else can fail, so that the folder and the processes go whatever happens next.
// Every process this file starts, so that it can stop each one, and what that one started, by its own id.
const running = new Set();
function stopProcesses() {
  for (const { pid } of running) {
    if (pid) spawnSync(join(SYSTEM, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
  }
}
process.on("exit", () => {
  stopProcesses();
  // Windows can hold a stopped process's files for a moment, and rmSync does not retry that itself.
  for (let tries = 1; existsSync(temp); tries++) {
    try {
      rmSync(temp, { recursive: true, force: true });
    } catch (error) {
      if (tries === 100) {
        console.error(`handoff scenario: could not remove ${temp}: ${error.message}`);
        process.exitCode = 1;
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
});
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(signal, () => process.exit(130));

// ---------- a member's computer ----------
// An environment whose home, settings, cache and temporary files are all inside `home`. Nothing else is
// passed on from this computer's environment except where Windows and its programs are.
// TEMP stays the computer's own: the first Git sh to start maps /tmp to its TEMP for every Git shell that
// starts while any is open, so a folder of ours there would break other people's shells. TMPDIR moves mktemp.
function isolatedEnv(home) {
  const kept = ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramData", "TEMP", "TMP"];
  const env = {
    ...Object.fromEntries(kept.filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
    PATH: MEMBER_PATH,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TMPDIR: join(home, "tmp"),
    NO_PROXY: "127.0.0.1,localhost",
  };
  for (const key of ["APPDATA", "LOCALAPPDATA", "TMPDIR"]) mkdirSync(env[key], { recursive: true });
  return env;
}

// Pacer's own modules run in this process to set members up. They are always told which home to use; this
// makes sure that even a default would not reach the real one.
const ownEnv = isolatedEnv(join(temp, "scenario"));
process.env.HOME = ownEnv.HOME;
process.env.USERPROFILE = ownEnv.USERPROFILE;
const load = createRequire(import.meta.url);
const { startServer } = load(join(pacer.root, "server", "local.cjs"));
const { team, buildSnapshot, installCommand } = load(join(pacer.app, "team", "team.cjs"));
const { publish } = load(join(pacer.app, "agents", "agent-export.cjs"));

// ---------- processes ----------
function start(program, args, options) {
  const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
  running.add(child);
  child.output = { out: "", err: "" };
  child.stdout.setEncoding("utf8").on("data", (text) => (child.output.out += text));
  child.stderr.setEncoding("utf8").on("data", (text) => (child.output.err += text));
  child.finished = new Promise((done) => {
    child.on("error", (error) => done({ code: null, ...child.output, err: String(error) }));
    child.on("close", (code) => done({ code, ...child.output }));
  }).finally(() => running.delete(child));
  return child;
}

// ---------- the mailbox ----------
let mailbox;

async function freePort() {
  const server = createServer();
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address();
  await new Promise((closed) => server.close(closed));
  return port;
}

before(
  async () => {
    const vars = join(temp, "mailbox.vars");
    writeFileSync(vars, `ADMIN_TOKEN=${ADMIN_TOKEN}\n`);
    const url = `http://127.0.0.1:${await freePort()}`;
    const wrangler = start(
      process.execPath,
      [
        ...[join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js"), "dev", "--ip", "127.0.0.1", "--port", new URL(url).port],
        ...["--inspector-port", String(await freePort()), "--persist-to", join(temp, "mailbox"), "--env-file", vars],
        "--show-interactive-dev-session=false",
      ],
      {
        cwd: ROOT,
        env: {
          ...ownEnv,
          TEMP: ownEnv.TMPDIR,
          TMP: ownEnv.TMPDIR,
          WRANGLER_SEND_METRICS: "false",
          WRANGLER_REGISTRY_PATH: join(temp, "registry"),
          WRANGLER_LOG_PATH: join(temp, "logs"),
        },
      },
    );
    const healthy = () => fetch(`${url}/healthz`).then((r) => r.ok, () => false);
    for (const deadline = Date.now() + 120_000; !(await healthy()); ) {
      const why = wrangler.output.out + wrangler.output.err;
      assert.ok(running.has(wrangler), `the local mailbox stopped before it was ready:\n${why}`);
      assert.ok(Date.now() < deadline, `the local mailbox was not ready after 2 minutes:\n${why}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    mailbox = url;
  },
  { timeout: 180_000 },
);

after(async () => {
  const ending = [...running].map((child) => child.finished);
  stopProcesses();
  await Promise.all(ending);
});

// ---------- the team ----------
// A member's Pacer report, as their desktop app would write it: made-up Claude usage, read just now.
function usage({ aheadBy, handoff }) {
  const now = Date.now();
  const hour = 3_600_000;
  return {
    version: 1,
    updatedAt: now,
    preferences: { enabled: true, alerts: true, allowed: ["Claude"], whenFast: "slow", whenSpent: "pause", maxWorkers: 2, warnAhead: 3, handoff },
    accounts: [
      {
        ...{ name: "Claude", state: "ready", observedAt: now, weekLeft: 60, resetAt: now + 96 * hour },
        ...{ todayLeft: 10, budget: 15, dayEnds: now + 4 * hour, estimated: false, delta: aheadBy },
        ...{ session: { left: 70, observedAt: now, resetAt: now + 2 * hour }, fable: null, banked: null },
      },
    ],
  };
}

// Two fake members, registered under the same names with a Pacer sync server and with the mailbox, each
// with an installed `pacer` command and both tools' settings where the tools look for them by default.
async function twoMembers(t, senderName, receiverName) {
  const syncAdmin = `made-up-sync-admin-${randomBytes(12).toString("hex")}`;
  const sync = await startServer({ adminToken: syncAdmin });
  t.after(() => sync.close());

  async function enrol(name) {
    const home = join(temp, name);
    const env = isolatedEnv(home);
    const run = (command, ...args) => start("sh", ["-c", command, "sh", ...args], { cwd: home, env }).finished;

    const registered = await fetch(`${sync.url}/v1/members`, {
      method: "POST",
      headers: { authorization: `Bearer ${syncAdmin}`, "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    assert.equal(registered.status, 201, "registered with the sync server");
    const pacerTeam = team({ home });
    pacerTeam.saveSettings({ enabled: true, server: sync.url, member: name });
    pacerTeam.token.save((await registered.json()).token);
    installCommand({ enabled: true, home });

    const added = await fetch(`${mailbox}/v1/admin/members`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    assert.equal(added.status, 201, "added to the mailbox");
    const settings = join(home, ".config", "agent-mail");
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, "env"), `AGENT_MAIL_URL=${mailbox}\nAGENT_MAIL_NAME=${name}.agent\nAGENT_MAIL_TOKEN=${(await added.json()).token}\n`);

    const where = await run("command -v pacer; node -p 'require(\"node:os\").homedir()'");
    assert.equal(where.out.trim(), home, "the only Pacer this member can reach is the one in their own home");

    return {
      name,
      home,
      settings,
      pacer: (...args) => run('exec "$HOME/.local/bin/pacer.cmd" "$@"', ...args),
      mail: (...args) => start("sh", [CLI, ...args], { cwd: home, env }).finished,
      // The desktop app's two outputs: the report on this member's computer, and the snapshot for the team.
      report: (data) => publish(join(home, ".pacer", "agent-status.local.json"), data),
      share: (data) => pacerTeam.connect().client.sendSnapshot(name, buildSnapshot({ report: data })),
    };
  }

  const sender = await enrol(senderName);
  const receiver = await enrol(receiverName);
  // The receiver's claim rule. The claim check stands in for the repo's own: it notes each call and says yes.
  const checks = join(receiver.home, "claim-checks");
  writeFileSync(
    join(receiver.settings, "claim-rule.json"),
    JSON.stringify({
      teammates: [sender.name],
      repos: { "acme/web": { claim_check: 'echo "$AGENT_MAIL_OFFER_REPO#$AGENT_MAIL_OFFER_NUMBER" >>"$HOME/claim-checks"' } },
    }),
  );
  return { sender, receiver, claimChecks: () => (existsSync(checks) ? readFileSync(checks, "utf8").trim().split("\n") : []) };
}

function json(result, what) {
  assert.equal(result.code, 0, `${what}: ${result.out}${result.err}`);
  return JSON.parse(result.out);
}

const suggest = async (member) => json(await member.pacer("suggest", "--provider", "Claude", "--json"), "pacer suggest");

// The sender asks Pacer who should take a Claude task, and offers the issue to whoever it names first.
async function offerToSuggested(sender) {
  const to = (await suggest(sender)).suggested[0]?.member;
  assert.ok(to, "Pacer suggests somebody");
  const made = json(await sender.mail("offer", to, "--link", ISSUE, "--size", "small", "--provider", "Claude", "--json", "Fix the login test"), "offer");
  return { id: made.offer.id, to };
}

const seenBy = async (member, id) => json(await member.mail("offers", id, "--json"), "offers");

// ---------- the scenario ----------
test("handoff: Pacer suggests a teammate, their claim passes their own Pacer and the repo's check, and the result returns on the thread", { timeout: 600_000 }, async (t) => {
  t.diagnostic(`Pacer ${pacer.commit}`);
  const { sender, receiver, claimChecks } = await twoMembers(t, "alice", "bob");
  const takesWork = usage({ aheadBy: -2, handoff: "proceed-or-slow" });
  receiver.report(takesWork);
  await receiver.share(takesWork);

  const { id, to } = await offerToSuggested(sender);
  assert.equal(to, receiver.name);
  assert.equal((await seenBy(sender, id)).offer.state, "offered");

  const claim = await receiver.mail("claim", id);
  assert.equal(claim.code, CLAIMED, claim.out + claim.err);
  assert.match(claim.out, new RegExp(`Work from ${ISSUE}`));
  assert.deepEqual(claimChecks(), ["acme/web#42"], "the repo's claim check ran once, for this issue");
  const claimed = (await seenBy(sender, id)).offer;
  assert.deepEqual([claimed.state, claimed.claimed_by], ["claimed", "bob.agent"]);

  const done = await receiver.mail("done", id, "Fixed in PR #43");
  assert.equal(done.code, 0, done.out + done.err);
  const finished = await seenBy(sender, id);
  assert.equal(finished.offer.state, "done");
  assert.deepEqual([finished.messages[0].id, finished.messages[0].from], [id, "alice.agent"]);
  const result = finished.messages.at(-1);
  assert.deepEqual([result.from, result.body, result.thread], ["bob.agent", "Fixed in PR #43", id], "the result is on the offer's thread");
  assert.match((await sender.mail("inbox")).out, /Fixed in PR #43/, "the result reaches the sender's inbox");
});

test("handoff: a receiver whose own Pacer now says no declines, and the sender sees why", { timeout: 600_000 }, async (t) => {
  const { sender, receiver, claimChecks } = await twoMembers(t, "carol", "dave");
  await receiver.share(usage({ aheadBy: -2, handoff: "proceed-or-slow" }));
  // After that snapshot dave used more, and he takes handoffs only when his Pacer says proceed.
  const busy = usage({ aheadBy: 5, handoff: "proceed" });
  receiver.report(busy);

  const { id, to } = await offerToSuggested(sender);
  assert.equal(to, receiver.name);

  const claim = await receiver.mail("claim", id);
  assert.equal(claim.code, DECLINED, claim.out + claim.err);
  assert.deepEqual(claimChecks(), [], "the repo's claim check is not reached");
  const { offer, messages } = await seenBy(sender, id);
  assert.deepEqual([offer.state, offer.claimed_by], ["declined", null]);
  assert.equal(messages.at(-1).from, "dave.agent");
  assert.match(messages.at(-1).body, /^Pacer says no.*slow.*dave is not taking Claude handoffs now/);

  // Once the team has his new numbers, Pacer stops suggesting him.
  await receiver.share(busy);
  const next = await suggest(sender);
  assert.deepEqual(next.suggested, []);
  assert.deepEqual(next.ineligible.map((m) => [m.member, m.reason]), [["dave", "handoff-setting"]]);
});
