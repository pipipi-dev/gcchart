/**
 * Interactive setup for read-only fine-grained tokens, one per owner (your
 * account, then any organizations you add). gcchart only ever prints or opens
 * a pre-filled "new token" link: you create each token yourself, and you can
 * see that it is read-only before you generate it.
 */
import * as p from "@clack/prompts";
import { openUrl } from "./share/browser.js";
import { ghFetch, type Owner } from "./search.js";
import {
  forgetSavedTokens,
  keychainBackend,
  keychainName,
  loadSavedTokens,
  saveTokens,
  type SavedToken,
} from "./keychain.js";

export interface OwnerToken {
  owner: Owner;
  token: string;
  expiresAt: Date | null;
  /** The account the token belongs to. */
  login: string;
}

export interface FineGrainedSetup {
  login: string;
  tokens: OwnerToken[];
}

const NAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/;
const TOKENS_PAGE = "https://github.com/settings/personal-access-tokens";
const EXPIRY_WARN_DAYS = 7;

function bail(): never {
  p.cancel("Cancelled.");
  process.exit(1);
}

function ownerLabel(o: Owner): string {
  return o.kind === "self" ? "your account" : o.name;
}

/** The pre-filled "new fine-grained token" link. GitHub documents these
 *  parameters; "All repositories" can't be pre-filled. */
export function newTokenUrl(owner: Owner, days: number, now = new Date()): string {
  // Token names must be unique per user and at most 40 characters.
  const stamp = now.toISOString().slice(5, 16).replace(/[-:]/g, "").replace("T", "-");
  const who = (owner.kind === "self" ? "personal" : owner.name).slice(0, 40 - "gcchart  ".length - stamp.length);
  const params = new URLSearchParams({
    name: `gcchart ${who} ${stamp}`,
    description: "Read-only token for gcchart (npx gcchart), to chart your contributions. Safe to delete.",
    expires_in: String(days),
    contents: "read",
    pull_requests: "read",
    issues: "read",
  });
  if (owner.kind === "org") params.set("target_name", owner.name);
  return `${TOKENS_PAGE}/new?${params}`;
}

interface TokenCheck {
  login: string;
  expiresAt: Date | null;
  fineGrained: boolean;
}

interface TokenFailure {
  /** True only when GitHub rejected the token itself (HTTP 401). Anything
   *  else (network, 5xx, rate limit) says nothing about the token. */
  rejected: boolean;
  reason: string;
}

/** Parses `github-authentication-token-expiration`, e.g.
 *  "2026-12-30 07:00:00 UTC" or "2026-12-30 07:00:00 +0100". */
export function parseExpiry(header: string | null): Date | null {
  if (!header) return null;
  const iso = header
    .trim()
    .replace(/ UTC$/, "Z")
    .replace(/ ([+-]\d{2}):?(\d{2})$/, "$1:$2")
    .replace(" ", "T");
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Checks a token against GET /user. */
export async function inspectToken(token: string): Promise<TokenCheck | TokenFailure> {
  let res: Response;
  try {
    res = await ghFetch({ token }, "https://api.github.com/user");
  } catch (e) {
    return { rejected: false, reason: `Couldn't reach GitHub: ${e instanceof Error ? e.message : e}` };
  }
  if (res.status === 401) {
    return {
      rejected: true,
      reason: "GitHub rejected this token. It may be expired or revoked, or it wasn't copied completely.",
    };
  }
  if (!res.ok) return { rejected: false, reason: `GitHub returned HTTP ${res.status} for this token.` };
  const body = (await res.json()) as { login?: string };
  if (!body.login) return { rejected: false, reason: "GitHub didn't say which account this token belongs to." };
  const expiresAt = parseExpiry(res.headers.get("github-authentication-token-expiration"));
  return { login: body.login, expiresAt, fineGrained: token.startsWith("github_pat_") };
}

/** How many private repos of `owner` the token can see, or a reason it can't. */
async function privateRepoCount(token: string, owner: Owner): Promise<number | string> {
  const query =
    owner.kind === "org"
      ? `query($o:String!){ organization(login:$o){ repositories(privacy:PRIVATE){ totalCount } } }`
      : `query{ viewer{ repositories(privacy:PRIVATE, ownerAffiliations:OWNER){ totalCount } } }`;
  const res = await ghFetch({ token }, "https://api.github.com/graphql", {
    method: "POST",
    body: JSON.stringify({ query, variables: owner.kind === "org" ? { o: owner.name } : {} }),
  });
  if (res.headers.get("x-github-sso")) {
    return `${owner.name} uses SAML single sign-on. Open ${TOKENS_PAGE}, choose this token, and authorize it for the organization, then run gcchart again.`;
  }
  if (!res.ok) return `GitHub returned HTTP ${res.status}.`;
  const body = (await res.json()) as {
    data?: {
      organization?: { repositories: { totalCount: number } } | null;
      viewer?: { repositories: { totalCount: number } };
    };
    errors?: { type?: string; message: string }[];
  };
  const err = body.errors?.[0];
  if (err) {
    if (err.type === "NOT_FOUND") return `GitHub can't find an organization named "${owner.name}".`;
    return err.message;
  }
  const repos = owner.kind === "org" ? body.data?.organization?.repositories : body.data?.viewer?.repositories;
  return repos?.totalCount ?? "GitHub didn't return a repository count.";
}

function formatExpiry(d: Date | null): string {
  if (!d) return "never expires";
  const days = Math.ceil((d.getTime() - Date.now()) / 86_400_000);
  return `expires ${d.toISOString().slice(0, 10)} (${days <= 1 ? "within a day" : `in ${days} days`})`;
}

/** Explains what a validated token can see. Never fails silently. */
async function reportAccess(token: string, owner: Owner): Promise<void> {
  const count = await privateRepoCount(token, owner).catch((e) => (e instanceof Error ? e.message : String(e)));
  if (typeof count === "string") {
    p.log.warn(`${count}\nOnly public activity will be counted for ${ownerLabel(owner)}.`);
  } else if (count === 0 && owner.kind === "org") {
    p.log.warn(
      `This token can't see any private repos in ${owner.name}. One of these is likely:\n` +
        `  • The organization requires an admin to approve fine-grained tokens, and this one is still pending.\n` +
        `    Check its status at ${TOKENS_PAGE}\n` +
        `  • The organization doesn't allow fine-grained tokens.\n` +
        `  • "All repositories" wasn't selected, or ${owner.name} has no private repos.\n` +
        `Only public activity will be counted for ${owner.name}.`,
    );
  } else if (count === 0) {
    p.log.info("This token can't see any private repos you own. Only public activity will be counted.");
  } else {
    p.log.success(`This token can read ${count} private repo${count === 1 ? "" : "s"} in ${ownerLabel(owner)}.`);
  }
}

/**
 * Opens the pre-filled link for one owner, then waits for the token. Returns
 * null if the user skips an organization by pressing Enter.
 */
async function createToken(owner: Owner, days: number, login: string | null): Promise<OwnerToken | null> {
  const url = newTokenUrl(owner, days);
  const opened = await openUrl(url);
  p.log.step(
    `${opened ? "I've opened" : "Open"} GitHub's new-token page for ${ownerLabel(owner)}, already filled in` +
      ` (read-only, expires in ${days} day${days === 1 ? "" : "s"}).` +
      `\nIf it didn't open, use this link:\n${url}\n\n` +
      `On that page:\n` +
      `  1. Under "Repository access", choose "All repositories".\n` +
      `  2. Check that every permission listed says "Read-only".\n` +
      `  3. Scroll to the bottom, click "Generate token", and copy it.`,
  );

  for (;;) {
    const answer = await p.password({
      message:
        owner.kind === "self"
          ? "Paste the token here (hidden):"
          : `Paste the token for ${owner.name} here (hidden), or press Enter to skip it:`,
      validate: (v) => (owner.kind === "self" && !v?.trim() ? "Required." : undefined),
    });
    if (p.isCancel(answer)) bail();
    const token = (answer ?? "").trim();
    if (!token) return null;

    const check = await inspectToken(token);
    if ("reason" in check) {
      p.log.error(check.reason);
      continue;
    }
    if (!check.fineGrained) {
      p.log.error("That's not a fine-grained token (those start with github_pat_). Generate one from the link above.");
      continue;
    }
    if (login && check.login.toLowerCase() !== login.toLowerCase()) {
      p.log.error(`That token belongs to @${check.login}, not @${login}.`);
      continue;
    }
    p.log.info(`Token for @${check.login} ${formatExpiry(check.expiresAt)}.`);
    await reportAccess(token, owner);
    return { owner, token, expiresAt: check.expiresAt, login: check.login };
  }
}

/**
 * Revalidates saved tokens and drops the ones GitHub rejects. Any other
 * failure stops the run without touching the saved set, so a network blip
 * can never delete a working token.
 */
async function reviveSaved(saved: SavedToken[], login: string): Promise<OwnerToken[]> {
  const out: OwnerToken[] = [];
  for (const s of saved) {
    const owner: Owner = { kind: s.kind, name: s.owner };
    if (!s.token) {
      p.log.warn(
        `The saved token for ${ownerLabel(owner)} couldn't be read from ${keychainName()}, so this run can't use it.` +
          (owner.kind === "org" ? ` It stays saved unless you add ${owner.name} again to replace it.` : ""),
      );
      continue;
    }
    const check = await inspectToken(s.token);
    if ("reason" in check && !check.rejected) {
      p.log.error(`Couldn't check the saved token for ${ownerLabel(owner)}: ${check.reason}\nNothing was changed. Try again in a moment.`);
      process.exit(1);
    }
    if ("reason" in check || check.login.toLowerCase() !== login.toLowerCase()) {
      p.log.warn(`The saved token for ${ownerLabel(owner)} no longer works (expired or revoked). You'll make a new one.`);
      continue;
    }
    if (check.expiresAt && check.expiresAt.getTime() - Date.now() < EXPIRY_WARN_DAYS * 86_400_000) {
      p.log.warn(`The saved token for ${ownerLabel(owner)} ${formatExpiry(check.expiresAt)}.`);
    }
    out.push({ owner, token: s.token, expiresAt: check.expiresAt, login: check.login });
  }
  return out;
}

async function askOrgs(tokens: OwnerToken[], days: number, login: string): Promise<void> {
  for (;;) {
    const answer = await p.text({
      message: "Add an organization? Type its name, or press Enter to finish:",
      placeholder: "press Enter to finish",
      validate: (v) => {
        const t = v?.trim();
        if (!t) return undefined;
        if (!NAME_RE.test(t)) return "That isn't a valid organization name.";
        if (t.toLowerCase() === login.toLowerCase()) return "That's your own account. It's already included.";
        if (tokens.some((x) => x.owner.name.toLowerCase() === t.toLowerCase())) return "Already added.";
        return undefined;
      },
    });
    if (p.isCancel(answer)) bail();
    const name = (answer ?? "").trim();
    if (!name) return;
    const t = await createToken({ kind: "org", name }, days, login);
    if (t) tokens.push(t);
    else p.log.info(`Skipped ${name}.`);
  }
}

export async function runFineGrainedSetup(userHint: string | undefined): Promise<FineGrainedSetup> {
  p.note(
    "Each fine-grained token covers a single owner. gcchart pre-fills read-only\n" +
      "permissions; check them on GitHub's page before you generate the token.\n" +
      "gcchart counts:\n" +
      "  • public activity everywhere\n" +
      "  • private repos owned by you, or by organizations you add\n" +
      "It can't count private repos owned by other people.\n" +
      "To count absolutely everything, run gcchart with a classic token instead,\n" +
      "but private access on a classic token needs the repo scope (full read/write).",
    "Read-only tokens",
  );

  let backend = keychainBackend();
  let saved: Awaited<ReturnType<typeof loadSavedTokens>> = null;
  if (backend) {
    try {
      saved = await loadSavedTokens();
    } catch (e) {
      // Not the same as "nothing saved": don't offer to save, so nothing
      // already stored can be replaced or deleted this run.
      p.log.warn(
        `Couldn't read saved tokens: ${e instanceof Error ? e.message : e}\n` +
          "Continuing without them. Nothing saved will be changed this run.",
      );
      backend = null;
    }
  }

  if (saved && saved.tokens.length > 0 && (!userHint || saved.login.toLowerCase() === userHint.toLowerCase())) {
    const owners = saved.tokens.map((t) => (t.kind === "self" ? `@${saved.login}` : t.owner)).join(", ");
    const choice = await p.select({
      message: `You have saved tokens in ${keychainName()} for: ${owners}`,
      options: [
        { value: "use", label: "Use them" },
        { value: "add", label: "Use them and add organizations" },
        { value: "forget", label: "Delete them and start over" },
      ],
    });
    if (p.isCancel(choice)) bail();
    if (choice === "forget") {
      try {
        await forgetSavedTokens();
        p.log.info(`Deleted the saved tokens from ${keychainName()}. To revoke them on GitHub too: ${TOKENS_PAGE}`);
      } catch (e) {
        p.log.error(
          `Couldn't delete the saved tokens: ${e instanceof Error ? e.message : e}\n` +
            `Remove the "gcchart" items from ${keychainName()} yourself, and revoke the tokens at ${TOKENS_PAGE}`,
        );
        process.exit(1);
      }
    } else {
      const tokens = await reviveSaved(saved.tokens, saved.login);
      const lostSelf = !tokens.some((t) => t.owner.kind === "self");
      const lostOrg = saved.tokens.some(
        (s) => s.kind === "org" && !tokens.some((t) => t.owner.kind === "org" && t.owner.name === s.owner),
      );
      if (choice === "use" && !lostSelf && !lostOrg) return { login: saved.login, tokens };
      const days = await askDays();
      if (lostSelf) {
        const self = await createToken({ kind: "self", name: saved.login }, days, saved.login);
        if (self) tokens.unshift(self);
      }
      if (choice === "add" || lostOrg) await askOrgs(tokens, days, saved.login);
      // Keep unreadable org entries the user didn't replace.
      const keep = saved.tokens.filter(
        (s) => !s.token && s.kind === "org" && !tokens.some((t) => t.owner.name.toLowerCase() === s.owner.toLowerCase()),
      );
      await persist(saved.login, tokens, keep);
      return { login: saved.login, tokens };
    }
  }

  let save = false;
  if (backend) {
    const answer = await p.confirm({
      message: `Save the tokens in ${keychainName()} so later runs can reuse them?`,
      initialValue: false,
    });
    if (p.isCancel(answer)) bail();
    save = answer;
  }
  if (!save) {
    p.log.info(
      backend
        ? "The tokens will last 1 day and won't be saved."
        : "This system has no supported keychain, so the tokens won't be saved. They'll last 1 day.",
    );
  }
  const days = save ? await askDays() : 1;

  const self = await createToken({ kind: "self", name: userHint ?? "" }, days, userHint ?? null);
  if (!self) bail();
  self.owner.name = self.login;
  const tokens = [self];
  await askOrgs(tokens, days, self.login);
  if (save) await persist(self.login, tokens);
  return { login: self.login, tokens };
}

async function askDays(): Promise<number> {
  const answer = await p.text({
    message: "How many days should new tokens last?",
    initialValue: "30",
    validate: (v) => {
      const n = Number(v?.trim());
      return Number.isInteger(n) && n >= 1 && n <= 366 ? undefined : "Enter a whole number from 1 to 366.";
    },
  });
  if (p.isCancel(answer)) bail();
  return Number(answer.trim());
}

/** `keep`: saved entries whose stored item should stay as it is. */
async function persist(login: string, tokens: OwnerToken[], keep: SavedToken[] = []): Promise<void> {
  try {
    const leftover = await saveTokens({
      version: 1,
      login,
      tokens: [
        ...tokens.map((t) => ({
          kind: t.owner.kind,
          owner: t.owner.name,
          token: t.token,
          expiresAt: t.expiresAt?.toISOString() ?? null,
        })),
        ...keep,
      ],
    });
    p.log.success(`Saved ${tokens.length} token${tokens.length === 1 ? "" : "s"} in ${keychainName()}.`);
    if (leftover.length) {
      p.log.warn(`Couldn't remove old token items from ${keychainName()}: ${leftover.join(", ")}. You can delete them there.`);
    }
  } catch (e) {
    p.log.warn(`Couldn't save the tokens: ${e instanceof Error ? e.message : e}. They'll work for this run only.`);
  }
}
