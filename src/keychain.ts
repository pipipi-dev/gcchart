/**
 * Saves fine-grained tokens in the OS keychain, never in a file.
 *
 * Tokens always travel to the keychain tool on stdin, never in argv, where
 * other local users could read them from the process list.
 * - macOS: `security -i` reads its command from stdin.
 * - Linux: `secret-tool store` reads the secret from stdin (libsecret).
 * - Anything else: saving isn't offered.
 *
 * Each token is its own item, under a name unique to the save that wrote
 * it. A small index item (base64 JSON, no tokens) names the current items.
 * A save writes new items first and switches the index last, so a failure
 * part-way never overwrites or loses the previous set. Values are limited to
 * characters that are safe on the `security -i` command line.
 */
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const SERVICE = "gcchart";
const ACCOUNT = "fine-grained-tokens";

export interface SavedToken {
  kind: "self" | "org";
  owner: string;
  /** Empty when the keychain couldn't return it. Passing such an entry back
   *  to saveTokens keeps its stored item as it is. */
  token: string;
  /** ISO timestamp, or null for a token without expiry. */
  expiresAt: string | null;
  /** The keychain item holding the token. Set by loadSavedTokens. */
  account?: string;
}

export interface SavedTokens {
  version: 1;
  login: string;
  tokens: SavedToken[];
}

type Backend = "macos" | "linux";

export function keychainBackend(): Backend | null {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "linux") {
    const probe = spawnSync("secret-tool", ["--help"], { stdio: "ignore" });
    return probe.error ? null : "linux";
  }
  return null;
}

export function keychainName(): string {
  return keychainBackend() === "macos" ? "macOS Keychain" : "your system keyring";
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], input?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.on("error", () => {}); // the tool may exit before reading stdin
    child.stdin.end(input ?? "");
  });
}

/** `security -i` reads one command line of at most ~4 KB, so every item
 *  is kept small: one per token, plus an index without tokens. */
const MAX_VALUE = 3500;
/** `security find-generic-password` exits 44 when the item doesn't exist. */
const MACOS_NOT_FOUND = 44;

/** Returns the item's value, or null if it doesn't exist. Throws when the
 *  keychain can't answer (locked, access denied), which is not "absent". */
async function readItem(backend: Backend, account: string): Promise<string | null> {
  const res =
    backend === "macos"
      ? await run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"])
      : await run("secret-tool", ["lookup", "service", SERVICE, "account", account]);
  const value = res.stdout.trim();
  if (res.code === 0 && value) return value;
  // secret-tool exits 1 with no output when nothing matches.
  const absent = backend === "macos" ? res.code === MACOS_NOT_FOUND : res.code === 1 && !res.stderr.trim();
  if (absent) return null;
  throw new Error(`${keychainName()} didn't answer (exit ${res.code}). It may be locked.`);
}

/** Writes one item and reads it back. `value` must be base64 or a token. */
async function writeItem(backend: Backend, account: string, value: string): Promise<void> {
  if (value.length > MAX_VALUE) throw new Error("Too much to store in one keychain item.");
  if (backend === "macos") {
    // -U updates the item if it already exists.
    await run("security", ["-i"], `add-generic-password -U -s ${SERVICE} -a ${account} -l ${SERVICE} -w ${value}\n`);
  } else {
    await run("secret-tool", ["store", `--label=${SERVICE}`, "service", SERVICE, "account", account], value);
  }
  if ((await readItem(backend, account)) !== value) throw new Error("The keychain didn't keep the tokens.");
}

/** Deletes one item, then confirms it is gone. Throws if it may remain. */
async function deleteItem(backend: Backend, account: string): Promise<void> {
  if (backend === "macos") await run("security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
  else await run("secret-tool", ["clear", "service", SERVICE, "account", account]);
  if ((await readItem(backend, account)) !== null) throw new Error("The keychain refused to delete it.");
}

interface IndexEntry {
  kind: "self" | "org";
  owner: string;
  expiresAt: string | null;
  account: string;
}

interface Index {
  version: 2;
  login: string;
  tokens: IndexEntry[];
}

const SAFE = /^[A-Za-z0-9_]+$/;

/** Returns null when there is no index. Throws when the keychain can't answer. */
async function readIndex(backend: Backend): Promise<Index | null> {
  const raw = await readItem(backend, ACCOUNT);
  if (!raw) return null;
  try {
    const index = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Index;
    const valid =
      index.version === 2 &&
      Array.isArray(index.tokens) &&
      index.tokens.every((t) => typeof t.account === "string" && t.account.startsWith(`${ACCOUNT}.`));
    return valid ? index : null;
  } catch {
    return null;
  }
}

/** Throws when the keychain can't answer, so a locked keychain isn't
 *  mistaken for "nothing saved". */
export async function loadSavedTokens(): Promise<SavedTokens | null> {
  const backend = keychainBackend();
  if (!backend) return null;
  const index = await readIndex(backend);
  if (!index) return null;
  const tokens: SavedToken[] = [];
  for (const t of index.tokens) {
    const token = await readItem(backend, t.account).catch(() => null);
    tokens.push({ ...t, token: token ?? "" });
  }
  return { version: 1, login: index.login, tokens };
}

/**
 * Saves the tokens, replacing any saved before. Entries with an empty token
 * and an `account` keep their stored item untouched. Throws if the new set
 * wasn't saved; the previous set is then left as it was. Returns the names
 * of old items it couldn't remove afterwards.
 */
export async function saveTokens(data: SavedTokens): Promise<string[]> {
  const backend = keychainBackend();
  if (!backend) throw new Error("No supported keychain on this system.");
  const toWrite = data.tokens.filter((t) => t.token);
  const kept = data.tokens.filter((t) => !t.token && t.account);
  for (const t of toWrite) {
    if (!SAFE.test(t.token)) throw new Error("That token has unexpected characters.");
  }

  const previous = await readIndex(backend);
  const previousAccounts = new Set(previous?.tokens.map((t) => t.account) ?? []);
  const generation = randomBytes(4).toString("hex");
  const attempted: string[] = [];
  const entries: IndexEntry[] = [];

  try {
    for (const t of toWrite) {
      const account = `${ACCOUNT}.${t.kind}.${t.owner.toLowerCase()}.${generation}`;
      attempted.push(account); // before the write, so cleanup covers a failed read-back
      await writeItem(backend, account, t.token);
      entries.push({ kind: t.kind, owner: t.owner, expiresAt: t.expiresAt, account });
    }
    // Kept entries go last, so the order of the new tokens is preserved.
    for (const { kind, owner, expiresAt, account } of kept) entries.push({ kind, owner, expiresAt, account: account! });
    const index: Index = { version: 2, login: data.login, tokens: entries };
    await writeItem(backend, ACCOUNT, Buffer.from(JSON.stringify(index), "utf8").toString("base64"));
  } catch (e) {
    // Whatever index exists now decides which new items must stay.
    let referenced = previousAccounts;
    try {
      const now = await readIndex(backend);
      if (now) referenced = new Set(now.tokens.map((t) => t.account));
    } catch {
      referenced = new Set(attempted); // can't tell, so delete nothing
    }
    const leftover: string[] = [];
    for (const account of attempted) {
      if (!referenced.has(account)) await deleteItem(backend, account).catch(() => leftover.push(account));
    }
    const reason = e instanceof Error ? e.message : String(e);
    if (leftover.length) {
      throw new Error(`${reason} Also couldn't remove these new items from ${keychainName()}: ${leftover.join(", ")}.`);
    }
    throw e;
  }

  const current = new Set(entries.map((t) => t.account));
  const failed: string[] = [];
  for (const account of previousAccounts) {
    if (!current.has(account)) await deleteItem(backend, account).catch(() => failed.push(account));
  }
  return failed;
}

/** Deletes every saved token and the index. Throws if any may remain. */
export async function forgetSavedTokens(): Promise<void> {
  const backend = keychainBackend();
  if (!backend) return;
  const index = await readIndex(backend);
  for (const t of index?.tokens ?? []) await deleteItem(backend, t.account);
  await deleteItem(backend, ACCOUNT);
}
