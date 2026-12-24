/**
 * Standalone CLI for one-shot SVG generation. Distributed via npm so users can
 * run `npx gcchart` without cloning the repo. Reads real data from the GitHub
 * GraphQL API, writes every variant + an interactive preview page to a local
 * output directory, then optionally walks the user through sharing one of the
 * variants on X (Twitter) with the image pre-loaded into the clipboard.
 */
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import * as p from "@clack/prompts";
import { addPrivateCounts, fetchContributions, fetchUserCreatedAt } from "./github.js";
import { runFineGrainedSetup, type FineGrainedSetup } from "./finegrained.js";
import { fetchPrivateContributions, type DayCounts } from "./search.js";
import { renderAllVariants, buildPreviewHtml, VARIANTS } from "./preview.js";
import { runShareFlow } from "./share/index.js";

interface CliArgs {
  token: string;
  user: string;
  outDir: string;
  noShare: boolean;
}

const HELP = `
Usage:
  npx gcchart [options]

Options:
  -t, --token <token>     GitHub token (or GITHUB_TOKEN env, or prompt)
  -u, --user  <username>  GitHub username (or GITHUB_USER env, or prompt)
  -o, --out   <dir>       Output directory (default: ./contribution-chart)
      --no-share          Skip the "share to X" prompt at the end
  -h, --help              Show this help
  -v, --version           Show version

If --token / --user are omitted and the corresponding env vars aren't set,
they're requested interactively (the token prompt is hidden - it won't
appear in your shell history). In non-TTY environments (CI, pipes) you must
supply both via flag or env var.

With no token set, the CLI asks which kind of token to use:

  Read-only fine-grained tokens (recommended). gcchart opens a pre-filled
  "new token" page for your account, then for each organization you add; you
  create each token yourself and paste it. Counts public activity everywhere,
  plus private repos owned by you or those organizations. Tokens last 1 day,
  unless you choose to save them in your OS keychain (macOS Keychain, or
  libsecret on Linux) for as long as you pick.

  A classic token (below). Counts everything, but private access needs the
  repo scope, which grants full read/write.

Get a classic token at https://github.com/settings/tokens:
  - read:user            public contributions only
  - read:user + repo     public + private contributions (also requires the
                         "Include private contributions on my profile" toggle
                         in your GitHub profile settings)

Example:
  GITHUB_TOKEN=ghp_xxx GITHUB_USER=your-name npx gcchart
  npx gcchart -t ghp_xxx -u your-name -o ./out
`.trim();

function parseArgs(argv: string[]): { args: Partial<CliArgs>; help?: boolean; version?: boolean } {
  const out: Partial<CliArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v == null || v.startsWith("-")) {
        console.error(`Missing value for ${a}`);
        process.exit(2);
      }
      i++;
      return v;
    };
    switch (a) {
      case "-h":
      case "--help":
        return { args: out, help: true };
      case "-v":
      case "--version":
        return { args: out, version: true };
      case "-t":
      case "--token":
        out.token = next();
        break;
      case "-u":
      case "--user":
        out.user = next();
        break;
      case "-o":
      case "--out":
        out.outDir = next();
        break;
      case "--no-share":
        out.noShare = true;
        break;
      default:
        console.error(`Unknown option: ${a}`);
        console.error(HELP);
        process.exit(2);
    }
  }
  return { args: out };
}

/**
 * Resolves the GitHub token and username, prompting interactively for any that
 * weren't supplied via flag/env. The token prompt is hidden (no echo, no shell
 * history). In non-TTY environments we keep the old fail-fast behaviour because
 * prompts can't run there (CI, pipes, etc.).
 */
async function resolveCredentials(initial: {
  token: string | undefined;
  user: string | undefined;
}): Promise<{ token: string; user: string }> {
  let { token, user } = initial;

  if (!token || !user) {
    if (!process.stdout.isTTY) {
      p.log.error(
        "Both GITHUB_TOKEN and GITHUB_USER (or --token / --user) are required when stdin is not a TTY.",
      );
      process.exit(1);
    }
  }

  if (!user) {
    const answer = await p.text({
      message: "GitHub username:",
      placeholder: "your-handle",
      // GitHub username rules: alphanumeric + hyphens, no leading/trailing
      // hyphen, no consecutive hyphens, max 39 chars. Pre-validate so we
      // fail fast instead of bouncing off the GraphQL API.
      validate: (v) => {
        const t = v?.trim();
        if (!t) return "Required.";
        if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/.test(t)) {
          return "Invalid GitHub username (alphanumeric + non-consecutive hyphens, max 39 chars).";
        }
        return undefined;
      },
    });
    if (p.isCancel(answer)) {
      p.cancel("Cancelled.");
      process.exit(1);
    }
    user = answer.trim();
  }

  if (!token) {
    p.log.info(
      "Need a GitHub token. Create one at https://github.com/settings/tokens (classic):\n" +
        "  • read:user           public contributions\n" +
        "  • read:user + repo    + private contributions",
    );
    const answer = await p.password({
      message: "Paste your GitHub token:",
      validate: (v) => {
        if (!v) return "Required.";
        if (v.length < 20) return "Token looks too short.";
        return undefined;
      },
    });
    if (p.isCancel(answer)) {
      p.cancel("Cancelled.");
      process.exit(1);
    }
    token = answer;
  }

  return { token, user };
}

/** Searches each owner's private repos with that owner's token. A failure
 *  for one owner is reported and skipped, never silently dropped. */
async function fetchAllPrivate(setup: FineGrainedSetup, from: string, to: string): Promise<DayCounts[]> {
  const out: DayCounts[] = [];
  for (const t of setup.tokens) {
    const label = t.owner.kind === "self" ? "your private repos" : `private repos in ${t.owner.name}`;
    const spin = p.spinner();
    const warnings: string[] = [];
    spin.start(`Searching ${label}…`);
    try {
      const counts = await fetchPrivateContributions(
        {
          token: t.token,
          onProgress: (what) => spin.message(`Searching ${label}: ${what}…`),
          onWait: (secs) => spin.message(`Searching ${label}: GitHub's search rate limit, waiting ${secs}s…`),
          onWarn: (msg) => warnings.push(msg),
        },
        setup.login,
        t.owner,
        from,
        to,
      );
      let n = 0;
      for (const c of counts.values()) n += c.commit + c.pr + c.issue + c.review;
      spin.stop(`Found ${n.toLocaleString("en-US")} contributions in ${label}.`);
      for (const w of new Set(warnings)) p.log.warn(w);
      out.push(counts);
    } catch (e) {
      spin.error(`Couldn't search ${label}: ${e instanceof Error ? e.message : e}`);
      p.log.warn(`The chart won't include ${label}.`);
    }
  }
  return out;
}

async function readPackageVersion(): Promise<string> {
  try {
    const url = new URL("../package.json", import.meta.url);
    const { readFile } = await import("node:fs/promises");
    const pkg = JSON.parse(await readFile(url, "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));

  if (parsed.help) {
    console.log(HELP);
    return;
  }
  if (parsed.version) {
    console.log(await readPackageVersion());
    return;
  }

  const outDir = path.resolve(process.cwd(), parsed.args.outDir ?? "contribution-chart");

  p.intro("gcchart");

  const envToken = parsed.args.token ?? process.env.GITHUB_TOKEN;
  const userHint = parsed.args.user ?? process.env.GITHUB_USER;

  // With no token supplied, offer read-only fine-grained tokens. A token
  // from the flag or env keeps the classic single-token flow unchanged.
  let fineGrained: FineGrainedSetup | null = null;
  if (!envToken && process.stdout.isTTY) {
    const kind = await p.select({
      message: "Which kind of GitHub token do you want to use?",
      options: [
        {
          value: "fine",
          label: "Read-only fine-grained tokens (recommended)",
          hint: "public activity, plus private repos owned by you or organizations you add",
        },
        {
          value: "classic",
          label: "Classic token",
          hint: "counts everything, but private repos need the repo scope (full read/write)",
        },
      ],
    });
    if (p.isCancel(kind)) {
      p.cancel("Cancelled.");
      process.exit(1);
    }
    if (kind === "fine") fineGrained = await runFineGrainedSetup(userHint);
  }

  const { token, user } = fineGrained
    ? { token: fineGrained.tokens.find((t) => t.owner.kind === "self")!.token, user: fineGrained.login }
    : await resolveCredentials({ token: envToken, user: userHint });

  p.log.step(`Fetching contributions for @${user}…`);

  const created = await fetchUserCreatedAt(user, token);
  p.log.info(`Account created on ${created}`);

  const maxPeriod = Math.max(...VARIANTS.map((v) => v.period));
  const today = new Date();
  const earliest = new Date(`${created}T00:00:00Z`);
  const desiredFrom = new Date(today);
  desiredFrom.setUTCDate(desiredFrom.getUTCDate() - (maxPeriod - 1));
  const from = (desiredFrom < earliest ? earliest : desiredFrom).toISOString().slice(0, 10);
  const to = today.toISOString().slice(0, 10);

  p.log.info(`Range: ${from} → ${to} (${maxPeriod} days max)`);
  let series = await fetchContributions(user, token, from, to, { publicReposOnly: !!fineGrained });
  if (fineGrained) series = addPrivateCounts(series, await fetchAllPrivate(fineGrained, from, to));
  const total = series.daily.reduce((a, d) => a + d.commit + d.pr + d.issue + d.review, 0);
  p.log.success(`Fetched ${series.daily.length} days, ${total.toLocaleString("en-US")} contributions.`);

  await mkdir(outDir, { recursive: true });
  const variantBuckets = await renderAllVariants(series, outDir, user);
  const html = buildPreviewHtml(`gcchart / @${user}`, user, series, variantBuckets);
  await writeFile(path.join(outDir, "index.html"), html, "utf8");
  p.log.success(`Wrote ${VARIANTS.length * 2} SVGs + index.html to ${outDir}`);

  // Skip the share prompt entirely if --no-share or non-TTY (CI / piped use).
  const interactive = process.stdout.isTTY && !parsed.args.noShare;
  if (!interactive) {
    p.outro(`Open ${path.join(outDir, "index.html")} in a browser to preview.`);
    return;
  }

  const wantShare = await p.confirm({
    message: "Share one of these on X (Twitter)?",
    initialValue: true,
  });
  if (p.isCancel(wantShare) || !wantShare) {
    p.outro(`Open ${path.join(outDir, "index.html")} in a browser to preview.`);
    return;
  }

  await runShareFlow({ series, outDir });
  p.outro("Done.");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
