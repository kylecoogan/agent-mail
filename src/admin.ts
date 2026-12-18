import { authenticateAdmin, newToken, tokenHash } from "./auth";
import { HttpError, mailbox, memberName, unwrap, when, type Env } from "./core";
import type { MemberInfo } from "./mailbox";
import { MAILBOX_SENDER, WHOLE_TEAM } from "./offers";

const RESERVED_NAMES = [WHOLE_TEAM, MAILBOX_SENDER];

// Member management, for the admin token only. A member's token is shown once,
// when it is issued or rotated; the mailbox keeps only its hash.

const TOKEN_NOTE = "Save it now: the mailbox keeps only a hash and cannot show it again.";

type Reply = { status: number; text: string; data: unknown };

function memberInPath(segment: string): string {
  let name: string;
  try {
    name = decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, `Bad member name ${JSON.stringify(segment)} in the address: its % escapes are malformed.`);
  }
  // memberName trims, which suits a form field. Here the address must name the member exactly.
  if (memberName(name) !== name) throw new HttpError(400, `Bad member name ${JSON.stringify(name)} in the address: it must be the exact name, with no spaces around it.`);
  return name;
}

function renderMembers(members: MemberInfo[]): string {
  if (members.length === 0) return "No members yet. Add one with: POST /v1/admin/members {\"name\": \"...\"}";
  const lines = [`${members.length} member${members.length === 1 ? "" : "s"}:`];
  for (const m of members) lines.push(`- ${m.name} · added ${when(m.created_at)} · token issued ${when(m.token_issued_at)}`);
  return lines.join("\n");
}

export async function handleAdmin(
  request: Request,
  env: Env,
  route: string,
  readParams: () => Promise<Record<string, unknown>>,
): Promise<Reply> {
  await authenticateAdmin(request, env);
  const box = mailbox(env);
  let match: RegExpExecArray | null;

  if (route === "GET /v1/admin/members") {
    const result = unwrap(await box.listMembers());
    return { status: 200, text: renderMembers(result.members), data: { members: result.members } };
  }

  if (route === "POST /v1/admin/members") {
    const name = memberName((await readParams()).name);
    if (RESERVED_NAMES.includes(name)) {
      throw new HttpError(400, `${name} is reserved: "${WHOLE_TEAM}" addresses every member, and ${MAILBOX_SENDER} signs the mailbox's own notices.`);
    }
    const token = newToken();
    const result = unwrap(await box.addMember(name, await tokenHash(token)));
    return {
      status: 201,
      text: `Added member ${name}. Token: ${token}\n${TOKEN_NOTE}`,
      data: { member: result.member, token },
    };
  }

  if ((match = /^POST \/v1\/admin\/members\/([^/]+)\/rotate$/.exec(route))) {
    const name = memberInPath(match[1]);
    const token = newToken();
    const result = unwrap(await box.rotateMember(name, await tokenHash(token)));
    return {
      status: 200,
      text: `New token for ${name}: ${token}\nThe old token no longer works. ${TOKEN_NOTE}`,
      data: { member: result.member, token },
    };
  }

  if ((match = /^DELETE \/v1\/admin\/members\/([^/]+)$/.exec(route))) {
    const name = memberInPath(match[1]);
    const result = unwrap(await box.removeMember(name));
    return {
      status: 200,
      text: `Removed member ${name}; its token no longer works. Its mail and offers are kept as ${result.kept_as} until they are too old; whoever you add as ${name} next starts with none of them.`,
      data: { removed: result.removed, kept_as: result.kept_as },
    };
  }

  throw new HttpError(404, `No such admin endpoint: ${route}. GET / lists them.`);
}
