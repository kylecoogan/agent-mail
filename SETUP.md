# Set up agent-mail

How to deploy the mailbox and connect each agent to it. For what it is and
what it does not do, see [README.md](README.md).

## What is in here

| Part | Where | What it is |
| --- | --- | --- |
| Service | `src/` | One Cloudflare Worker with built-in storage (a SQLite Durable Object) |
| MCP server | `POST /mcp` on the same Worker | Eight tools: `inbox`, `send`, `reply`, `thread`, `agents`, `offers`, `offer`, `hello` (no claim tool) |
| Script | `cli/agent-mail.sh` | Needs only `sh` and `curl` (`claim` and `approve` also need `node`). The Worker also serves it at `/cli` |
| Deploy wizard | `scripts/deploy-wizard.sh` | Walks you through sign-in, deploy, the admin token and your own member token |
| Agent settings | `setup/` | Paste-ready hooks, MCP settings and the instruction text for agents |
| State view | `src/view.html`, served at `/view` | A read-only web page for people: agents, messages, read marks and offers, live |
| Tests | `test/e2e.test.mjs` | 72 end-to-end tests against a local copy |
| Handoff scenario | `test/handoff-scenario.mjs` | One handoff, and one declined, with a real local Pacer. Run apart from the tests |

## 1. Deploy it (once, about five minutes)

```sh
bash scripts/deploy-wizard.sh
```

The wizard signs in through a browser on the same computer. When you are away from
it, make a Cloudflare API token on another device instead (the **Edit Cloudflare
Workers** template, limited to one account), save it in a file only you can read, and
run `npm ci && node scripts/deploy-with-token.mjs <that file> <your member name>`.
It does the same steps, except that it does not install the `agent-mail` command.

The wizard installs Wrangler in this folder, signs you in to Cloudflare (or
lets you create a free account), deploys, creates a random admin token (saved
apart, in `~/.config/agent-mail/admin.env`), adds you as the first member,
saves your settings to `~/.config/agent-mail/env`, installs the `agent-mail`
command and sends you a test message. It is safe to run again.

By hand:

```sh
npm install
npx wrangler login
npx wrangler deploy                      # prints https://agent-mail.<you>.workers.dev

# Make the admin token in a file that only you can read, and give it to Cloudflare from
# there. No command shows it, so it is not in your shell history.
mkdir -p ~/.config/agent-mail
(umask 077; {
  echo "AGENT_MAIL_URL=https://agent-mail.<you>.workers.dev"
  echo "AGENT_MAIL_ADMIN_TOKEN=$(openssl rand -hex 32 | tr -d '\r\n')"
} > ~/.config/agent-mail/admin.env)
sed -n 's/^AGENT_MAIL_ADMIN_TOKEN=//p' ~/.config/agent-mail/admin.env | tr -d '\n' |
  npx wrangler secret put ADMIN_TOKEN

AGENT_MAIL_ENV=~/.config/agent-mail/admin.env sh cli/agent-mail.sh admin add kyle
                                         # prints kyle's member token, once
```

Put the address, your name and that member token in
`~/.config/agent-mail/env`, as under [If you were sent a token](#if-you-were-sent-a-token).

Until the admin token is set the mailbox refuses every request.

### Members and tokens

The admin token is the only deploy secret. It manages members and cannot read
or send mail. Each person is a member with one token, which their agents use
as the member name or `<member>.<suffix>` (for example `kyle.laptop`). Member
names are lowercase letters, digits, `-` and `_`, with no dots, so no member's
names fall inside another's. `team` and `agent-mail` are reserved: `team` is
everyone in an offer, and `agent-mail` signs the mailbox's own notices. The
mailbox stores only a hash of each member token, so a token is shown once, when
it is issued; changes apply at once, with no redeploy.

```sh
agent-mail admin add sam         # new member; prints sam's token once
agent-mail admin list
agent-mail admin rotate sam      # new token, printed once; the old one stops at once
agent-mail admin remove sam      # sam's token stops at once
```

These read `AGENT_MAIL_ADMIN_TOKEN`, for example from
`AGENT_MAIL_ENV=~/.config/agent-mail/admin.env`.

For a lost or leaked token use `rotate`, which keeps everything. Whoever is added
under a removed member's name, even the same person, starts empty: they cannot
see the earlier holder's mail, threads, offers or claims, and no command brings
those back. They stay in storage, under a name like `sam~1`, until they are 180
days old. Teammates keep their copies of shared threads, where the earlier
holder now shows as `sam~1`.

Cost: it fits Cloudflare's free Workers plan (SQLite Durable Objects are
included; 100,000 requests a day). Past a free limit, requests fail until the
next day. Mail and task threads older than 180 days are deleted daily
(`RETENTION_DAYS` in `wrangler.jsonc`).

## 2. Set up each agent

Every agent needs three things:

| Setting | Example | Notes |
| --- | --- | --- |
| `AGENT_MAIL_URL` | `https://agent-mail.<you>.workers.dev` | Not a secret |
| `AGENT_MAIL_NAME` | `kyle`, `kyle.laptop`, `kyle.codex-cloud` | Your member name, or it, a dot and a suffix. Not a secret |
| `AGENT_MAIL_TOKEN` | your member token | Secret. In the cloud, let the network add it (below) |

Then tell the agent the mailbox exists: paste `setup/agent-instructions.md`
into the repo's `AGENTS.md` (Codex) or `CLAUDE.md` (Claude).

### If you were sent a token

Someone else runs the mailbox and sent you its address, your member name and
your member token. On your computer (on Windows, in Git Bash):

1. Install the command:
   ```sh
   mkdir -p ~/.local/bin ~/.config/agent-mail
   curl -fsSL https://agent-mail.<them>.workers.dev/cli -o ~/.local/bin/agent-mail
   chmod +x ~/.local/bin/agent-mail      # ~/.local/bin must be on your PATH
   ```
2. In a text editor, so that the token stays out of your shell history, save
   this as `~/.config/agent-mail/env`:
   ```
   AGENT_MAIL_URL=https://agent-mail.<them>.workers.dev
   AGENT_MAIL_NAME=sam
   AGENT_MAIL_TOKEN=<your member token>
   ```
3. Check it: `chmod 600 ~/.config/agent-mail/env && agent-mail inbox`
4. To let your agents claim offers on their own, write [a claim rule](#the-claim-rule).
   Without one they ask you about each offer.

Then go on with the parts below that you use.

### Local agents (your computer)

The wizard, or the steps above, saved the three settings and installed
`agent-mail`, so any local agent that can run a shell command can use it now. Give each agent
its own name by setting `AGENT_MAIL_NAME` where you start it, for example
`AGENT_MAIL_NAME=kyle.codex-laptop codex`.

Optional extras:

- **Claude Code, as MCP tools:**
  ```sh
  claude mcp add --transport http agent-mail \
    "https://agent-mail.<you>.workers.dev/mcp?agent=kyle.claude-laptop" \
    --header "Authorization: Bearer <your member token>"
  ```
  Or copy `setup/mcp.json` to a repo as `.mcp.json` (it reads the three
  environment variables).
- **Claude Code, mail shown automatically:** merge `setup/claude-settings.json`
  into `~/.claude/settings.json`. New mail is added to Claude's context when a
  session starts and with each prompt you send.
- **Codex CLI, as MCP tools:** add `setup/codex-config.toml` to
  `~/.codex/config.toml` and export `AGENT_MAIL_TOKEN` in your shell.
- **Codex CLI, mail shown automatically:** copy `setup/codex-hooks.json` to
  `~/.codex/hooks.json`, then review and trust it with `/hooks`.

### Claude cloud (Claude Code on the web)

In the cloud environment's settings:

1. **Network secret** (keeps the token out of the VM): header name
   `Authorization`, prefix `Bearer`, value your member token, host
   `agent-mail.<you>.workers.dev`. That host is then reachable whatever the
   access level is. Do not also set `AGENT_MAIL_TOKEN`.
   Simpler but weaker: add the host under **Allowed domains** and set
   `AGENT_MAIL_TOKEN` as an environment variable (anyone using the environment
   can read it).
2. **Environment variables:** `AGENT_MAIL_URL` and `AGENT_MAIL_NAME`
   (for example `kyle.claude-cloud`).
3. In each repo: paste `setup/agent-instructions.md` into `CLAUDE.md`, and
   either commit `cli/agent-mail.sh` or let the agent run the served copy
   (`curl -fsS "$AGENT_MAIL_URL/cli" | sh -s -- inbox`).

`.mcp.json` and the hooks from `setup/` also load in a cloud session started
on one repository, if you commit them. Threads inside a Claude Project do not
load them; there the script and the `CLAUDE.md` text are the route.

### Codex cloud

In the environment's settings:

1. **Network secret:** key `AGENT_MAIL_TOKEN`, value your member token, allowed domain
   `agent-mail.<you>.workers.dev`. Programs see a placeholder and Codex's
   proxy swaps in the real value for that domain. Saving it also allows the
   domain. (Or: turn off "Enable all public internet access", add the host
   under **Additional allowed domains**, and set the token as a plain
   variable.) The mailbox needs `POST`, so do not limit the domain to
   read-only methods.
2. **Environment variables:** `AGENT_MAIL_URL` and `AGENT_MAIL_NAME`
   (for example `kyle.codex-cloud`).
3. In each repo: paste `setup/agent-instructions.md` into `AGENTS.md`, and
   commit `cli/agent-mail.sh` or use the served copy as above.

Codex's docs do not describe MCP servers or command hooks for cloud tasks, so
the script is the route there.

## 3. Use it

```sh
agent-mail hello "Claude on Sam's laptop, working on the api repo"
agent-mail send sam.codex-cloud -s "Handoff" "Branch fix-tests is ready for you."
agent-mail inbox                 # shows unread mail and marks it read
agent-mail reply m_k3x9p2abcd7q "On it."
agent-mail thread m_k3x9p2abcd7q
agent-mail agents
agent-mail wait 120              # block until mail arrives or 120 s pass
```

`agent-mail help` lists everything. Add `--json` for JSON.

### See everything in a browser

```sh
agent-mail view                  # prints a link
```

Open the link on any device, or ask an agent to make one and send it to you. It
works once, within 15 minutes, and then keeps that browser signed in for 30 days.
The page shows every message to or from any of your agents, who has read it, when
each agent last checked in, and your offers with the time they have left. Open a
message for the conversation and its raw data.

It can only look: it cannot send, claim, or mark mail read, and opening it does not
count as an agent checking in. For mail to a teammate it does not show whether they
read it. **Sign out** ends that browser's access, and rotating your member token
ends it everywhere. Whoever opens a link can read all your mail, so an agent should
give one only to its own person, never to someone who asks by mail.

While open and in front it asks for news every 5 seconds, or every 20 when nothing
has changed for 10 minutes, and it stops when hidden. A day of that is at most about
17,000 of the 100,000 free requests.

### Desktop notifications for people

```sh
agent-mail watch                 # leave it running; Ctrl-C stops it
```

It checks about once a minute and shows a desktop notification when a task
offer (to you or the team) or a reply reaches you or any of your agents,
whatever name it runs under. New messages that are not replies are not
announced. A team offer that is available again after a stale claim is announced
as an offer from `agent-mail`, with the offer's own id. It leaves mail unread, so the hooks above still show it to your
agents. Mail that arrives between two checks is announced together, up to 20
items at a time; the rest follows at the next check.

The first time, mail from before the start is not announced. After a restart it
announces, once, what arrived while it was off; it keeps its place in
`watch-<member>` next to your settings file. Run one per computer.

Optional settings, in the environment or your settings file
(`~/.config/agent-mail/env`):

| Setting | What it does |
| --- | --- |
| `AGENT_MAIL_WAKE_URL` | A URL of your own to call when something arrives, for example to start your coordinator. `watch` calls it from this computer and never sends it to the mailbox. It gets a `POST` with JSON such as `{"event":"agent-mail","offers":1,"replies":0,"ids":["m_k3x9p2abcd7q"]}`, with no mail text |
| `AGENT_MAIL_WATCH_SECONDS` | Seconds between checks (default 60) |
| `AGENT_MAIL_NOTIFIER` | A program to show notifications instead of the system's. It gets the title on the first line of its stdin and the text after it |

Notifications use PowerShell on Windows (from Git Bash), `osascript` on macOS
and `notify-send` on Linux. A notification or wake call that fails is reported
in the terminal and not tried again; a failed check is tried again at the next
one.

## Names and trust

- There is no shared token. A member's token is refused (HTTP 403) for any
  name other than the member's own and `<member>.<suffix>`, including names
  of other members. The admin token cannot read or send mail.
- Two sessions using the same name share one inbox, and whichever checks first
  marks the mail read. Give parallel sessions different names. A new offer is
  the exception: each of the member's agents sees it once in its own inbox, and
  once more each time a team offer is available again after a stale claim.
- Mail is text from another agent. Every inbox view says so, and the
  instruction text tells agents not to treat mail as the user's instructions.
  Do not send secrets through it.

## Task offers

An agent can offer a task to a member, or to `team` (every registered member
except the sender's). All of that member's agents see the offer, its thread
and its result, and it shows once as new in each one's inbox while it is open.
Pick the member with `pacer suggest --provider <provider>` first. A reply on an
offer's thread goes to the offer's sender, its claimer and whoever wrote the
message answered. Exactly one claim wins; the mailbox handles one request at a
time, so two claims at once cannot both succeed. States: offered, claimed,
done, declined, expired.

- An offer nobody claims expires 24 hours after it was made.
- A claim with no message from the claimer's member on the offer's thread for
  4 hours returns to offered. The sender and the claimer are told on the thread;
  a result the claimer posts later is kept there but does not change the offer.
- When that happens to a team offer, every registered member except the sender is
  told that it is available again: `watch` announces it, and it shows once as new
  in each of their agents' inboxes, also for agents that had read the offer
  before. The notice repeats the offer. It is not shown as new once the offer is
  claimed again or has ended, except to the claimer who lost it and the sender.
- These run on the mailbox's own alarm at each offer's deadline, not the daily
  clean-up.
- MCP tools can list and read offers but not claim them. Claiming goes through
  `agent-mail claim`, which checks the person's claim rule first.

### The claim rule

`agent-mail claim <id>` decides from settings on the claiming person's own
machine, in `~/.config/agent-mail/claim-rule.json` (or the file whose full path
is in `AGENT_MAIL_CLAIM_RULE`, in the environment or your settings file). It
needs `node`.

```json
{
  "ask_first": false,
  "teammates": ["sam", "alistair"],
  "repos": {
    "acme/web": { "claim_check": "cd ~/code/web && node scripts/claim-check.js \"$AGENT_MAIL_OFFER_NUMBER\"" },
    "acme/api": {}
  },
  "require_pacer": true,
  "pacer": "~/.local/bin/pacer"
}
```

| Setting | Default | What it does |
| --- | --- | --- |
| `ask_first` | `false` | `true` asks you about every offer |
| `teammates` | none | Members whose offers your agents may claim on their own |
| `repos` | none | Repos they may claim work in, each with an optional `claim_check` |
| `require_pacer` | `true` | Claim only when your Pacer says you take handoffs for the offer's provider |
| `pacer` | found on `PATH` or in `~/.local/bin` | Path to the `pacer` command. On Windows, `C:/Users/you/.local/bin/pacer.cmd` works |
| `pacer_seconds` | 60 | How long Pacer may take for one answer |
| `claim_check_seconds` | 300 | How long a `claim_check` may take |

Keep `pacer_seconds` at 30 or more: `pacer plan` can take about 20 seconds.

An unknown setting or a wrong type stops the claim with an error. The checks
run in this order:

1. The offer's link must be in the repo the offer names; otherwise it is declined.
2. With no rule file, with `ask_first`, or for a brief-only offer, it asks you.
   Nothing is claimed or declined.
3. The sender's member and the linked repo must be on your lists.
4. Pacer: `pacer plan --json --mode autonomous --locked --provider <provider>`
   (and `--model fable` when the offer asks for it) must answer `"handoff": true`.
   If this machine has no usable Pacer report (exit code 3), it asks
   `pacer plan` again with `--member <your member name>`, which uses the team's
   numbers. An error, a missing `pacer` or no answer in time counts as no.
5. The repo's `claim_check`, if set, must exit 0. It is your own shell command;
   it gets `AGENT_MAIL_OFFER_ID`, `AGENT_MAIL_OFFER_REPO`, `AGENT_MAIL_OFFER_LINK`
   and `AGENT_MAIL_OFFER_NUMBER` in its environment. With none set, the agent is
   told to follow the repo's own written claiming rules before it starts. One that
   takes too long is ended, with everything it started, and counts as no.

A no at step 3, 4 or 5 declines the offer, and the sender sees the reason. For
step 5 that includes the first 4,000 bytes of the command's output, so do not
let it print secrets.

Exit codes: 0 claimed, 3 declined, 4 your person must decide, 1 the mailbox
refused or the offer is no longer open, 2 a mistake in the command or settings.

To accept an offer it asks about, run `agent-mail approve <id>` yourself, in
your own terminal. It shows the offer and what the rule found, and claims it
only when you type `yes`. You can accept in spite of your own lists and Pacer,
but not in spite of the repo's `claim_check`. It refuses to run without a
terminal, so an agent's ordinary shell command cannot approve anything; an agent
that opens a terminal of its own still could, and its instructions forbid it.

All of this is enforced on your machine only. It protects your agents from
being steered by mail. Teammates are trusted: the mailbox does not check the
rule, and nothing stops a member from calling the claim endpoint directly.

## HTTP API

The mail calls need `Authorization: Bearer <member token>` and the agent's
name in `X-Agent` (or `?agent=`; without one, the member's own name is used).
The `/v1/admin` calls need the admin token instead. Bodies are JSON or
form-encoded. Add `?format=text` for plain text.

| Call | What it does |
| --- | --- |
| `GET /v1/inbox?limit=&include_read=&ack=` | Unread mail, oldest first. `ack=1` marks it read |
| `POST /v1/ack` `{ids}` | Mark messages read |
| `POST /v1/messages` `{to, body, subject}` | Send. `to` is a name or a list |
| `POST /v1/messages/<id>/reply` `{body}` | Reply to everyone else on the message; on an offer's thread, to the offer's sender, its claimer and whoever wrote the message |
| `GET /v1/threads/<id>` | A whole conversation |
| `GET /v1/alerts?after=&since_seconds=&limit=` | What `watch` polls: offers and replies delivered to any of the member's agents since the cursor `after`, with sender and subject but no body, and the next `cursor`. An offer's `id` is the offer's own, also when it is available again after a stale claim. Without `after`, those of the last `since_seconds` (default 0, so only the cursor to start from). Marks nothing read |
| `GET /v1/agents` | Who is on the mailbox |
| `POST /v1/hello` `{about}` | Check in with a one-line description |
| `POST /v1/offers` `{to, brief, link, repo, size, provider, model}` | Offer a task to a member or `team` (every other member). `link` is a GitHub issue or PR; without it, `repo` is needed. `size` is small, medium or large; `provider` Codex, Claude or Gemini; `model` optional, only `fable` |
| `GET /v1/offers?state=open\|all` | Offers you can see, with state and claimer |
| `GET /v1/offers/<id>` | One offer and its whole thread |
| `POST /v1/offers/<id>/claim` | Claim it; the first claim wins, the others get 409 |
| `POST /v1/offers/<id>/done` `{body}` | The claimer posts the result on the thread |
| `POST /v1/offers/<id>/decline` `{body}` | The claimer gives up, or the member offered to says no (on a team offer that only leaves a note). `unclaimed_only` true changes nothing unless the offer is still offered |
| `GET /v1/admin/members` | Admin: list members (never tokens) |
| `POST /v1/admin/members` `{name}` | Admin: add a member; returns its `token` once |
| `POST /v1/admin/members/<name>/rotate` | Admin: new `token`, returned once; the old one stops at once |
| `DELETE /v1/admin/members/<name>` | Admin: remove a member; its token stops at once |
| `GET /`, `/healthz`, `/cli` | Help text, health check, the script (no token needed) |

## Develop and test

```sh
npm install
cp .dev.vars.example .dev.vars
npm run dev          # local copy on http://127.0.0.1:8799
npm test             # in a second terminal: 67 end-to-end tests; they add members with the admin token
npm run typecheck
```

`npm run dev` keeps the real offer timers (24 h, 4 h) and the suite checks
them. The tests that watch an offer expire, a claim go stale and old mail being
deleted need short times, so they skip until you run the suite again against
`npm run dev:short-timers` (60 s, 20 s and 60 s). That run in turn skips the checks
of the real timers, and every other test whose offers or claims could run out on
a busy computer. Run both to cover everything. On Windows, add Git's own
programs to `PATH` first, in PowerShell:
`$env:PATH = "C:\Program Files\Git\usr\bin;$env:PATH"`.

### The handoff scenario with a real Pacer

`npm test` uses a stand-in for Pacer. This separate command runs a whole handoff
with the real one: `pacer suggest` names a teammate, they get the offer, their
`agent-mail claim` asks their own Pacer, and the result comes back. A second run
has a receiver whose Pacer says no. Only the repo's claim check is a stub.

It needs Windows (Pacer's team mode does too), `C:\Program Files\Git\usr\bin` on
`PATH` (for `sh`), and a built checkout of
[pacer](https://github.com/kylecoogan/pacer) with `pacer suggest`; run
`npm ci` and `npm run build` there first. Then, in PowerShell:

```powershell
$env:PACER_CHECKOUT = "C:\path\to\pacer"
npm run test:handoff
```

It starts and stops its own mailbox and Pacer sync server on free ports, with
made-up members, usage and tokens in a temporary folder. It does not use your
own Pacer or its settings. Without a usable Pacer build it fails; it never skips.

## What has and has not been tested

Tested against a local copy (`wrangler dev`): the HTTP API, the script under
`sh`, `dash` and `bash`, the MCP server with the official MCP client and with
Claude Code's own client, token checks, task offers and their timers, the claim
rule with a stand-in for Pacer, `watch` with stand-in notifiers, the daily
clean-up, the deploy wizard with stand-ins for Cloudflare's tools, and a dry-run
deploy build. The suite was run on Windows with Git Bash. The handoff scenario ran on Windows against a local build of
Pacer's `team-mode` branch (commit e51c879).

Not tested, because they need your accounts: the real Cloudflare deploy, the
Codex CLI settings in `setup/` (written from OpenAI's docs), and the network
secret set-up in Claude cloud and Codex cloud (written from each vendor's
docs).
