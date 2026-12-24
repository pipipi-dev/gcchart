/**
 * Private-repo contributions through the search API, one owner at a time.
 *
 * Why not contributionsCollection: GitHub's contributions API ignores a
 * fine-grained token's access to private repos. It reports that private work
 * only as `restrictedContributionsCount`, even when the token can read those
 * repos. The search API does honor the token, and on public repos it returns
 * the same commit and PR counts as contributionsCollection.
 *
 * Every query is scoped to one owner (`org:x` or `user:me`) and to
 * `-is:public` (private and internal repos; GraphQL's `isPrivate` means the
 * same), so results never overlap the public data from
 * contributionsCollection or another owner's search.
 */
import type { ContribType } from "./types.js";

export type DayCounts = Map<string, Record<ContribType, number>>;

export interface Owner {
  kind: "self" | "org";
  name: string;
}

export interface SearchContext {
  token: string;
  /** Called when GitHub's rate limit forces a pause. */
  onWait?: (seconds: number) => void;
  /** Called with a short description of what is being fetched. */
  onProgress?: (message: string) => void;
  /** Called when results may be incomplete. Counts are still used. */
  onWarn?: (message: string) => void;
}

const API = "https://api.github.com";
/** The search API never returns more than 1000 results for one query. */
const SEARCH_CAP = 1000;
const PER_PAGE = 100;
const MAX_WAIT_SECONDS = 600;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function headers(token: string): Record<string, string> {
  return {
    authorization: `bearer ${token}`,
    accept: "application/vnd.github+json",
    "user-agent": "gcchart",
    "x-github-api-version": "2022-11-28",
  };
}

/** fetch() that waits out primary and secondary rate limits. */
export async function ghFetch(ctx: SearchContext, url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const res = await fetch(url, { ...init, headers: { ...headers(ctx.token), ...(init?.headers ?? {}) } });
    if (res.status !== 403 && res.status !== 429) return res;

    let wait = 0;
    const retryAfter = Number(res.headers.get("retry-after"));
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    if (retryAfter > 0) wait = retryAfter;
    else if (remaining === "0" && reset > 0) wait = Math.max(1, Math.ceil(reset - Date.now() / 1000) + 1);
    else {
      const text = await res.clone().text();
      if (/secondary rate limit/i.test(text)) wait = 60;
    }
    if (wait <= 0 || wait > MAX_WAIT_SECONDS) return res;
    ctx.onWait?.(wait);
    await sleep(wait * 1000);
  }
  throw new Error("GitHub kept rate-limiting the search API. Wait a few minutes and run gcchart again.");
}

async function errorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { message?: string };
  return `GitHub returned HTTP ${res.status}${body.message ? `: ${body.message}` : ""}`;
}

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

function utcDate(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

interface SearchPage<T> {
  total_count: number;
  incomplete_results: boolean;
  items: T[];
}

/**
 * Runs `query(from, to)` over [from, to], halving the date range whenever a
 * slice has more results than the search API will return.
 */
async function searchAll<T>(
  ctx: SearchContext,
  endpoint: "issues" | "commits",
  query: (from: string, to: string) => string,
  from: string,
  to: string,
): Promise<T[]> {
  // A search that hits GitHub's time limit still succeeds, with
  // `incomplete_results` set. Retry a couple of times, then warn.
  const fetchPage = async (q: string, page: number): Promise<SearchPage<T>> => {
    const url = `${API}/search/${endpoint}?q=${encodeURIComponent(q)}&per_page=${PER_PAGE}&page=${page}`;
    let body: SearchPage<T> | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await ghFetch(ctx, url);
      if (!res.ok) throw new Error(`Search failed. ${await errorMessage(res)}`);
      body = (await res.json()) as SearchPage<T>;
      if (!body.incomplete_results) return body;
      await sleep(2000);
    }
    ctx.onWarn?.(`GitHub's search timed out on part of ${from}..${to}, so some ${endpoint} there may be missing.`);
    return body!;
  };

  const q = query(from, to);
  const first = await fetchPage(q, 1);
  if (first.total_count > SEARCH_CAP && from < to) {
    const mid = addDays(from, Math.floor(daysBetween(from, to) / 2));
    const left = await searchAll<T>(ctx, endpoint, query, from, mid);
    const right = await searchAll<T>(ctx, endpoint, query, addDays(mid, 1), to);
    return [...left, ...right];
  }
  if (first.total_count > SEARCH_CAP) {
    ctx.onWarn?.(
      `More than ${SEARCH_CAP} ${endpoint} on ${from}; GitHub's search returns only ${SEARCH_CAP}, so that day is undercounted.`,
    );
  }
  const items = [...first.items];
  const total = Math.min(first.total_count, SEARCH_CAP);
  for (let page = 2; items.length < total && first.items.length > 0; page++) {
    const next = await fetchPage(q, page);
    if (next.items.length === 0) break;
    items.push(...next.items);
  }
  return items;
}

interface IssueItem {
  id: number;
  node_id: string;
  created_at: string;
}
interface CommitItem {
  sha: string;
  repository: { full_name: string };
  commit: { author: { date: string } | null };
}

/**
 * Counts the user's commits, PRs, issues and reviews in one owner's private
 * repos for [from, to] inclusive (YYYY-MM-DD), bucketed by UTC day.
 */
export async function fetchPrivateContributions(
  ctx: SearchContext,
  login: string,
  owner: Owner,
  from: string,
  to: string,
): Promise<DayCounts> {
  const scope = owner.kind === "org" ? `org:${owner.name}` : `user:${login}`;
  const counts: DayCounts = new Map();
  const bump = (date: string, type: ContribType, n = 1) => {
    if (date < from || date > to) return;
    let day = counts.get(date);
    if (!day) {
      day = { commit: 0, pr: 0, issue: 0, review: 0 };
      counts.set(date, day);
    }
    day[type] += n;
  };

  // Commit search covers default branches only, which is also the rule
  // GitHub uses when it counts commits as contributions.
  ctx.onProgress?.("commits");
  const commits = await searchAll<CommitItem>(
    ctx, "commits", (f, t) => `author:${login} ${scope} -is:public author-date:${f}..${t}`, from, to,
  );
  const seenCommits = new Set<string>();
  for (const c of commits) {
    const key = `${c.repository.full_name}@${c.sha}`;
    if (seenCommits.has(key) || !c.commit.author) continue;
    seenCommits.add(key);
    bump(utcDate(c.commit.author.date), "commit");
  }

  for (const [type, kind] of [["pr", "pr"], ["issue", "issue"]] as const) {
    ctx.onProgress?.(type === "pr" ? "pull requests" : "issues");
    const items = await searchAll<IssueItem>(
      ctx, "issues", (f, t) => `is:${kind} author:${login} ${scope} -is:public created:${f}..${t}`, from, to,
    );
    const seen = new Set<number>();
    for (const it of items) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      bump(utcDate(it.created_at), type);
    }
  }

  // Search finds the PRs you reviewed but not when; a batched GraphQL call
  // gets your review dates. A review updates its PR, so `updated:` in the
  // range finds every PR with a review in the range. Your own PRs are left
  // out: comments there aren't reviews of someone else's work.
  ctx.onProgress?.("reviews");
  const reviewed = await searchAll<IssueItem>(
    ctx, "issues",
    (f, t) => `is:pr reviewed-by:${login} -author:${login} ${scope} -is:public updated:${f}..${t}`,
    from, to,
  );
  const ids = [...new Set(reviewed.map((r) => r.node_id))];
  for (let i = 0; i < ids.length; i += 50) {
    for (const submittedAt of await fetchReviewDates(ctx, login, ids.slice(i, i + 50))) {
      bump(utcDate(submittedAt), "review");
    }
  }

  return counts;
}

const QUERY_REVIEWS = /* GraphQL */ `
  query ($ids: [ID!]!, $login: String!) {
    nodes(ids: $ids) {
      ... on PullRequest {
        reviews(author: $login, first: 100) {
          nodes { submittedAt }
        }
      }
    }
  }
`;

async function fetchReviewDates(ctx: SearchContext, login: string, ids: string[]): Promise<string[]> {
  const res = await ghFetch(ctx, `${API}/graphql`, {
    method: "POST",
    body: JSON.stringify({ query: QUERY_REVIEWS, variables: { ids, login } }),
  });
  if (!res.ok) throw new Error(`Fetching review dates failed. ${await errorMessage(res)}`);
  const body = (await res.json()) as {
    data?: { nodes: ({ reviews?: { nodes: { submittedAt: string | null }[] } } | null)[] };
    errors?: { message: string }[];
  };
  if (!body.data) throw new Error(`Fetching review dates failed: ${body.errors?.[0]?.message ?? "no data"}`);
  if (body.errors?.length) {
    ctx.onWarn?.(`Some review dates couldn't be read (${body.errors[0].message}), so reviews may be undercounted.`);
  }
  const dates: string[] = [];
  for (const node of body.data.nodes) {
    for (const r of node?.reviews?.nodes ?? []) if (r.submittedAt) dates.push(r.submittedAt);
  }
  return dates;
}
