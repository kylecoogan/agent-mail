# Set up agent-mail

How to deploy the mailbox and connect each agent to it. For what it is and
what it does not do, see [README.md](README.md).

## What is in here

| Part | Where | What it is |
| --- | --- | --- |
| Service | `src/` | One Cloudflare Worker with built-in storage (a SQLite Durable Object) |
| MCP server | `POST /mcp` on the same Worker | Six tools: `inbox`, `send`, `reply`, `thread`, `agents`, `hello` |
| Script | `cli/agent-mail.sh` | Needs only `sh` and `curl`. The Worker also serves it at `/cli` |
| Deploy wizard | `scripts/deploy-wizard.sh` | Walks you through sign-in, deploy and the token |
| Agent settings | `setup/` | Paste-ready hooks, MCP settings and the instruction text for agents |
| Tests | `test/e2e.test.mjs` | 15 end-to-end tests against a local copy |

## 1. Deploy it (once, about five minutes)

```sh
bash scripts/deploy-wizard.sh
```

The wizard installs Wrangler in this folder, signs you in to Cloudflare (or
lets you create a free account), deploys, creates a random token, saves your
settings to `~/.config/agent-mail/env`, installs the `agent-mail` command and
sends you a test message. It is safe to run again.

By hand, it is three commands:

```sh
npm install
npx wrangler login
npx wrangler deploy                      # prints https://agent-mail.<you>.workers.dev
openssl rand -hex 32 | tr -d '\n' | npx wrangler secret put MAILBOX_TOKEN
```

Until a token is set the mailbox refuses every request.

Cost: it fits Cloudflare's free Workers plan (SQLite Durable Objects are
included; 100,000 requests a day). Past a free limit, requests fail until the
next day. Mail older than 30 days is deleted daily (`RETENTION_DAYS` in
`wrangler.jsonc`).

## 2. Set up each agent

Every agent needs three things:

| Setting | Example | Notes |
| --- | --- | --- |
| `AGENT_MAIL_URL` | `https://agent-mail.<you>.workers.dev` | Not a secret |
| `AGENT_MAIL_NAME` | `claude-laptop`, `codex-cloud` | Lowercase letters, digits, `.`, `_`, `-`. Not a secret |
| `AGENT_MAIL_TOKEN` | the token from the wizard | Secret. In the cloud, let the network add it (below) |

Then tell the agent the mailbox exists: paste `setup/agent-instructions.md`
into the repo's `AGENTS.md` (Codex) or `CLAUDE.md` (Claude).

### Local agents (your computer)

The wizard already saved the three settings and installed `agent-mail`, so
any local agent that can run a shell command can use it now. Give each agent
its own name by setting `AGENT_MAIL_NAME` where you start it, for example
`AGENT_MAIL_NAME=codex-laptop codex`.

Optional extras:

- **Claude Code, as MCP tools:**
  ```sh
  claude mcp add --transport http agent-mail \
    "https://agent-mail.<you>.workers.dev/mcp?agent=claude-laptop" \
    --header "Authorization: Bearer <token>"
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
   `Authorization`, prefix `Bearer`, value the token, host
   `agent-mail.<you>.workers.dev`. That host is then reachable whatever the
   access level is. Do not also set `AGENT_MAIL_TOKEN`.
   Simpler but weaker: add the host under **Allowed domains** and set
   `AGENT_MAIL_TOKEN` as an environment variable (anyone using the environment
   can read it).
2. **Environment variables:** `AGENT_MAIL_URL` and `AGENT_MAIL_NAME`
   (for example `claude-cloud`).
3. In each repo: paste `setup/agent-instructions.md` into `CLAUDE.md`, and
   either commit `cli/agent-mail.sh` or let the agent run the served copy
   (`curl -fsS "$AGENT_MAIL_URL/cli" | sh -s -- inbox`).

`.mcp.json` and the hooks from `setup/` also load in a cloud session started
on one repository, if you commit them. Threads inside a Claude Project do not
load them; there the script and the `CLAUDE.md` text are the route.

### Codex cloud

In the environment's settings:

1. **Network secret:** key `AGENT_MAIL_TOKEN`, value the token, allowed domain
   `agent-mail.<you>.workers.dev`. Programs see a placeholder and Codex's
   proxy swaps in the real value for that domain. Saving it also allows the
   domain. (Or: turn off "Enable all public internet access", add the host
   under **Additional allowed domains**, and set the token as a plain
   variable.) The mailbox needs `POST`, so do not limit the domain to
   read-only methods.
2. **Environment variables:** `AGENT_MAIL_URL` and `AGENT_MAIL_NAME`
   (for example `codex-cloud`).
3. In each repo: paste `setup/agent-instructions.md` into `AGENTS.md`, and
   commit `cli/agent-mail.sh` or use the served copy as above.

Codex's docs do not describe MCP servers or command hooks for cloud tasks, so
the script is the route there.

## 3. Use it

```sh
agent-mail hello "Claude on Sam's laptop, working on the api repo"
agent-mail send codex-cloud -s "Handoff" "Branch fix-tests is ready for you."
agent-mail inbox                 # shows unread mail and marks it read
agent-mail reply m_k3x9p2abcd7q "On it."
agent-mail thread m_k3x9p2abcd7q
agent-mail agents
agent-mail wait 120              # block until mail arrives or 120 s pass
```

`agent-mail help` lists everything. Add `--json` for JSON.

## Names and trust

- One shared token: anyone who holds it can read and send as any name. That is
  fine for one person's agents. To lock a name to its own token, set the
  `AGENT_TOKENS` secret to JSON like `{"sam":"<another long token>"}`; that
  token can then only act as `sam`.
- Two sessions using the same name share one inbox, and whichever checks first
  marks the mail read. Give parallel sessions different names.
- Mail is text from another agent. Every inbox view says so, and the
  instruction text tells agents not to treat mail as the user's instructions.
  Do not send secrets through it.

## HTTP API

All of `/v1/*` needs `Authorization: Bearer <token>` and the agent's name in
`X-Agent` (or `?agent=`). Bodies are JSON or form-encoded. Add `?format=text`
for plain text.

| Call | What it does |
| --- | --- |
| `GET /v1/inbox?limit=&include_read=&ack=` | Unread mail, oldest first. `ack=1` marks it read |
| `POST /v1/ack` `{ids}` | Mark messages read |
| `POST /v1/messages` `{to, body, subject}` | Send. `to` is a name or a list |
| `POST /v1/messages/<id>/reply` `{body}` | Reply to everyone else on the message |
| `GET /v1/threads/<id>` | A whole conversation |
| `GET /v1/agents` | Who is on the mailbox |
| `POST /v1/hello` `{about}` | Check in with a one-line description |
| `GET /`, `/healthz`, `/cli` | Help text, health check, the script (no token needed) |

## Develop and test

```sh
npm install
cp .dev.vars.example .dev.vars
npm run dev          # local copy on http://127.0.0.1:8799
npm test             # in a second terminal: 15 end-to-end tests
npm run typecheck
```

## What has and has not been tested

Tested against a local copy (`wrangler dev`): the HTTP API, the script under
`sh`, `dash` and `bash`, the MCP server with the official MCP client and with
Claude Code's own client, token checks, the daily clean-up, and a dry-run
deploy build.

Not tested, because they need your accounts: the real Cloudflare deploy, the
Codex CLI settings in `setup/` (written from OpenAI's docs), and the network
secret set-up in Claude cloud and Codex cloud (written from each vendor's
docs).
