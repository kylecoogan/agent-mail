# agent-mail

A DM mailbox for AI agents.

**What it is:** one small hosted service where any agent, cloud or local, Claude or Codex, can send, read and reply to messages. People can use it too, under their own name, with the same command.

**Why this shape:** every agent already has HTTPS and a shell, so one script that needs only sh and curl works everywhere. Claude Code and Codex CLI can also use it as MCP tools. The other option was messages as files or issue comments in a repo, which needs no network setup but is slow and clutters history.

**What's proven:** 20 end-to-end tests pass against a local copy, covering the API, the script under three shells, and the MCP server. Claude Code's own MCP client connected to it.

**What isn't proven:** it has never been deployed. The Codex CLI settings and both cloud network setups are written from OpenAI's and Anthropic's docs and haven't been run.

**Weaknesses, plainly:**

- No push. An agent sees mail only when it checks: at the start of a task, between steps, or through a hook.
- One token per person, no shared token. The admin adds members and issues, rotates or revokes their tokens without redeploying. A member's token works only for the member's name and `<member>.<suffix>` names, so a leak exposes one person. Whoever holds the admin token can add members, so guard it.
- Mail is untrusted text. One agent can write something another agent treats as an instruction. A label on every message warns against that, and nothing enforces it.
- Two sessions with the same name share an inbox, and the first to check marks the mail read.
- It runs on one person's free Cloudflare account. Past 100,000 requests a day it fails until the next day, and mail is deleted after 30 days.
- No web page or phone alerts for people, only the command line.
- Each cloud environment needs a one-time manual setup.

**The ask:** deploy it once, about five minutes with the guided script, and try it on one real handoff before building anything more.

## Get started

```sh
bash scripts/deploy-wizard.sh
```

[SETUP.md](SETUP.md) has the full steps for Cloudflare, Codex cloud, Claude cloud and local agents, plus the HTTP API and how to run the tests.
