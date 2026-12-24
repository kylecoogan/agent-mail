// Deploy agent-mail without a browser sign-in on this computer.
//
//   node scripts/deploy-with-token.mjs <file with a Cloudflare API token> <member name>
//
// The guided wizard (deploy-wizard.sh) needs a browser on the same computer. This does the
// same steps from an API token made anywhere, for example on a phone. It is safe to run
// again: it keeps saved mailbox tokens that still work. It never prints a token.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [tokenFile, member] = process.argv.slice(2);
if (!tokenFile || !/^[a-z0-9][a-z0-9_-]*$/.test(member ?? "")) {
  console.error("usage: node scripts/deploy-with-token.mjs <token file> <member name>");
  process.exit(2);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const settings = join(homedir(), ".config", "agent-mail");
const cloudflareToken = readFileSync(tokenFile, "utf8").trim();
const secrets = [cloudflareToken];

const clean = (text) => secrets.reduce((out, secret) => out.split(secret).join("<secret>"), String(text));
function stop(message) {
  console.error("STOP: " + clean(message));
  process.exit(1);
}

async function cloudflare(method, path, body) {
  const response = await fetch("https://api.cloudflare.com/client/v4" + path, {
    method,
    headers: { authorization: `Bearer ${cloudflareToken}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, result: data.result, errors: (data.errors ?? []).map((e) => `${e.code} ${e.message}`).join("; ") };
}

function wrangler(accountId, args, input) {
  const done = spawnSync(process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"), ...args], {
    cwd: root,
    input: input ?? "",
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, CLOUDFLARE_API_TOKEN: cloudflareToken, CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_HIDE_BANNER: "true", CI: "1" },
  });
  if (done.status !== 0) stop(`wrangler ${args[0]} failed:\n${done.stdout}\n${done.stderr}`);
}

function readSettings(name) {
  const file = join(settings, name);
  if (!existsSync(file)) return {};
  return Object.fromEntries(
    readFileSync(file, "utf8").split(/\r?\n/).flatMap((line) => {
      const match = line.match(/^([A-Z_]+)=(.*)$/);
      return match ? [[match[1], match[2].replace(/^'(.*)'$/, "$1")]] : [];
    }),
  );
}
function saveSettings(name, values) {
  mkdirSync(settings, { recursive: true });
  const all = { ...readSettings(name), ...values };
  writeFileSync(join(settings, name), Object.entries(all).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600 });
}

// 1. The account
const accounts = await cloudflare("GET", "/accounts");
if (accounts.status !== 200 || !accounts.result?.length) stop(`Cloudflare did not accept the token (HTTP ${accounts.status}). ${accounts.errors}`);
if (accounts.result.length > 1) stop("The token reaches more than one account. Make one that is limited to a single account.");
const accountId = accounts.result[0].id;
console.log("1. Cloudflare accepted the token");

// 2. The workers.dev address, which a new account does not have yet
let subdomain = (await cloudflare("GET", `/accounts/${accountId}/workers/subdomain`)).result?.subdomain;
if (!subdomain) {
  const made = await cloudflare("PUT", `/accounts/${accountId}/workers/subdomain`, { subdomain: "agents-" + randomBytes(3).toString("hex") });
  subdomain = made.result?.subdomain;
  if (!subdomain) stop(`Could not register a workers.dev address (HTTP ${made.status}). ${made.errors}`);
}
const url = `https://agent-mail.${subdomain}.workers.dev`;
console.log(`2. Address: ${url}`);

// 3. The mailbox
wrangler(accountId, ["deploy"]);
console.log("3. Deployed");

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
async function mail(method, path, token, body, agent) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(agent ? { "x-agent": agent } : {}) },
      body: body && JSON.stringify(body),
    }).catch((error) => ({ status: 0, text: async () => String(error) }));
    // A new address or secret can take a while to reach every Cloudflare location.
    const settling = [0, 401, 404, 500, 503, 522, 530].includes(response.status);
    if (!settling || attempt >= 20) {
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 300) }; }
      return { status: response.status, data };
    }
    await wait(3000);
  }
}

// 4. The admin token
let admin = readSettings("admin.env").AGENT_MAIL_ADMIN_TOKEN;
if (!admin) {
  admin = randomBytes(32).toString("hex");
  // Saved first: a token that Cloudflare has and this computer lost could not be recovered.
  saveSettings("admin.env", { AGENT_MAIL_ADMIN_TOKEN: admin });
}
secrets.push(admin);
saveSettings("admin.env", { AGENT_MAIL_URL: url });
wrangler(accountId, ["secret", "put", "ADMIN_TOKEN"], admin);
const members = await mail("GET", "/v1/admin/members", admin);
if (members.status !== 200) stop(`The mailbox did not accept the admin token (HTTP ${members.status}). ${JSON.stringify(members.data)}`);
console.log("4. Admin token set");

// 5. The first member
let token = readSettings("env").AGENT_MAIL_TOKEN;
const works = token && (await mail("GET", "/v1/agents", token, undefined, member)).status === 200;
if (!works) {
  let issued = await mail("POST", "/v1/admin/members", admin, { name: member });
  if (issued.status === 409) issued = await mail("POST", `/v1/admin/members/${member}/rotate`, admin, {});
  token = issued.data.token;
  if (!token) stop(`No member token was issued (HTTP ${issued.status}).`);
}
secrets.push(token);
saveSettings("env", { AGENT_MAIL_URL: url, AGENT_MAIL_NAME: member, AGENT_MAIL_TOKEN: token });
console.log(`5. Member ${member} is ready`);

// 6. A real round trip
const [from, to] = [`${member}.deploy-check-a`, `${member}.deploy-check-b`];
const sent = await mail("POST", "/v1/messages", token, { to, subject: "Deploy check", body: "Can you read this?" }, from);
const inbox = await mail("GET", "/v1/inbox?ack=1", token, undefined, to);
const arrived = inbox.data.messages?.find((message) => message.subject === "Deploy check");
if (!arrived) stop(`The test message did not arrive (send HTTP ${sent.status}, inbox HTTP ${inbox.status}).`);
const reply = await mail("POST", `/v1/messages/${arrived.id}/reply`, token, { body: "Yes." }, to);
const back = await mail("GET", "/v1/inbox?ack=1", token, undefined, from);
if (!back.data.messages?.some((message) => message.body === "Yes.")) stop(`The test reply did not arrive (reply HTTP ${reply.status}).`);
console.log("6. A test message and its reply went through the live mailbox");
