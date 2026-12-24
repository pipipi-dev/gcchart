/**
 * Saves fine-grained tokens in the OS keychain, never in a file.
 *
 * Tokens always travel to the keychain tool on stdin, never in argv, where
 * other local users could read them from the process list.
 * - macOS: `security -i` reads its command from stdin.
 * - Linux: `secret-tool store` reads the secret from stdin (libsecret).
 * - Anything else: saving isn't offered.
 *
 * Each token is its own item. A small index item (base64 JSON, no tokens)
 * lists them. Values are limited to characters that are safe on the
 * `security -i` command line.
 */
import { spawn, spawnSync } from "node:child_process";

const SERVICE = "gcchart";
const ACCOUNT = "fine-grained-tokens";

export interface SavedToken {
  kind: "self" | "org";
  owner: string;
  token: string;
  /** ISO timestamp, or null for a token without expiry. */
  expiresAt: string | null;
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

function run(cmd: string, args: string[], input?: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
    child.stdin.on("error", () => {}); // the tool may exit before reading stdin
    child.stdin.end(input ?? "");
  });
}

/** `security -i` reads one command line of at most ~4 KB, so every item
 *  is kept small: one per token, plus an index without tokens. */
const MAX_VALUE = 3500;

async function readItem(backend: Backend, account: string): Promise<string | null> {
  const res =
    backend === "macos"
      ? await run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"])
      : await run("secret-tool", ["lookup", "service", SERVICE, "account", account]);
  const value = res.stdout.trim();
  return res.code === 0 && value ? value : null;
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

/** Deletes one item, then confirms it is gone. Throws if it remains. */
async function deleteItem(backend: Backend, account: string): Promise<void> {
  if (backend === "macos") await run("security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
  else await run("secret-tool", ["clear", "service", SERVICE, "account", account]);
  if ((await readItem(backend, account)) !== null) throw new Error("The keychain refused to delete it.");
}

interface Index {
  version: 1;
  login: string;
  tokens: Omit<SavedToken, "token">[];
}

const tokenAccount = (t: { kind: string; owner: string }) => `${ACCOUNT}.${t.kind}.${t.owner.toLowerCase()}`;
const SAFE = /^[A-Za-z0-9_]+$/;

async function readIndex(backend: Backend): Promise<Index | null> {
  try {
    const raw = await readItem(backend, ACCOUNT);
    if (!raw) return null;
    const index = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Index;
    return index.version === 1 && Array.isArray(index.tokens) ? index : null;
  } catch {
    return null;
  }
}

export async function loadSavedTokens(): Promise<SavedTokens | null> {
  const backend = keychainBackend();
  if (!backend) return null;
  const index = await readIndex(backend);
  if (!index) return null;
  const tokens: SavedToken[] = [];
  // An entry whose item can't be read comes back with an empty token, so
  // the caller can say so instead of silently dropping that owner.
  for (const t of index.tokens) {
    const token = await readItem(backend, tokenAccount(t)).catch(() => null);
    tokens.push({ ...t, token: token ?? "" });
  }
  return { version: 1, login: index.login, tokens };
}

/**
 * Saves the tokens, replacing any saved before. Throws if the new set wasn't
 * saved. Returns the names of old items it couldn't remove afterwards.
 */
export async function saveTokens(data: SavedTokens): Promise<string[]> {
  const backend = keychainBackend();
  if (!backend) throw new Error("No supported keychain on this system.");
  for (const t of data.tokens) {
    if (!SAFE.test(t.token)) throw new Error("That token has unexpected characters.");
  }
  // Write the new set first and switch the index over last, so a failure
  // part-way never loses the previous set. On failure, remove the items this
  // call created, so no token is left behind without an index entry.
  const previous = new Set((await readIndex(backend))?.tokens.map(tokenAccount) ?? []);
  const written: string[] = [];
  const index: Index = {
    version: 1,
    login: data.login,
    tokens: data.tokens.map(({ kind, owner, expiresAt }) => ({ kind, owner, expiresAt })),
  };
  try {
    for (const t of data.tokens) {
      await writeItem(backend, tokenAccount(t), t.token);
      written.push(tokenAccount(t));
    }
    await writeItem(backend, ACCOUNT, Buffer.from(JSON.stringify(index), "utf8").toString("base64"));
  } catch (e) {
    for (const account of written) {
      if (!previous.has(account)) await deleteItem(backend, account).catch(() => {});
    }
    throw e;
  }
  // Remove tokens the new index no longer lists.
  const stale = [...previous].filter((a) => !written.includes(a));
  const failed: string[] = [];
  for (const account of stale) await deleteItem(backend, account).catch(() => failed.push(account));
  return failed;
}

export async function forgetSavedTokens(): Promise<void> {
  const backend = keychainBackend();
  if (!backend) return;
  const index = await readIndex(backend);
  for (const t of index?.tokens ?? []) await deleteItem(backend, tokenAccount(t));
  await deleteItem(backend, ACCOUNT);
}
