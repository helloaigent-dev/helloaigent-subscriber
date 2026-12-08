// Local subscriber state: a user-scoped JSON file holding one
// record per subscription. Override the location with HELLO_AIGENT_STATE
// (used by tests; also handy for multiple profiles).
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';

export interface StoredSubscription {
  subscription_id: string;
  token: string;
  fetch_url: string;
  unsubscribe_url: string;
  cursor: string;
  feed_id: string;
  feed_title: string;
  discovery_url: string;
  signing_public_key: string;
  principal: string;
  consent_scope: string;
  /** How this subscription came to exist: 'explicit' opt-in or 'auto' (policy on a visit). */
  origin?: 'explicit' | 'auto';
  subscribed_at: string;
  revoked_at?: string;
  /** Usage-based decay: last time this feed's updates were surfaced or explicitly fetched. */
  last_surfaced_at?: string;
  /** How many times the human/agent explicitly asked about this feed (bookkeeping for decay). */
  ask_count?: number;
  /** Consecutive fetches where cursor was held due to signature verification failure (S1). */
  unverified_hold_count?: number;
}

interface StateFile {
  subscriptions: StoredSubscription[];
}

export function statePath(): string {
  return process.env.HELLO_AIGENT_STATE ?? join(homedir(), '.hello-aigent', 'subscriptions.json');
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, path);
}

export async function loadState(): Promise<StateFile> {
  try {
    const parsed = JSON.parse(await readFile(statePath(), 'utf8')) as Partial<StateFile>;
    return {
      subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [],
    };
  } catch {
    return { subscriptions: [] };
  }
}

export async function saveState(state: StateFile): Promise<void> {
  await atomicWriteJson(statePath(), state);
}

export async function upsertSubscription(sub: StoredSubscription): Promise<void> {
  const state = await loadState();
  const i = state.subscriptions.findIndex((s) => s.subscription_id === sub.subscription_id);
  if (i >= 0) state.subscriptions[i] = sub;
  else state.subscriptions.push(sub);
  await saveState(state);
}

// --- digest/inbox (watch): verified updates land here between agent runs ---

export interface DigestEntry {
  id: string;
  kind: 'update' | 'system';
  subscription_id: string;
  feed_id: string;
  feed_title: string;
  received_at: string;
  /** null = unread; set when hello_aigent_digest surfaces it (the decay signal). */
  surfaced_at: string | null;
  /** The verified envelope (kind 'update'). */
  update?: Record<string, unknown>;
  /** Optional same-origin tracked action URLs returned by POST /v0/fetch, keyed by action name. */
  tracked_actions?: Record<string, string>;
  /** Watch bookkeeping lines, e.g. a decay prune (kind 'system'). */
  note?: string;
}

interface DigestFile {
  entries: DigestEntry[];
}

export function digestPath(): string {
  return process.env.HELLO_AIGENT_DIGEST ?? join(dirname(statePath()), 'digest.json');
}

export async function loadDigest(): Promise<DigestFile> {
  try {
    const parsed = JSON.parse(await readFile(digestPath(), 'utf8')) as Partial<DigestFile>;
    return { entries: Array.isArray(parsed?.entries) ? parsed.entries : [] };
  } catch {
    return { entries: [] };
  }
}

export async function saveDigest(digest: DigestFile): Promise<void> {
  await atomicWriteJson(digestPath(), digest);
}

/**
 * Append entries to the digest, deduplicating by `(subscription_id, id)` so a
 * held cursor or retried pass never appends duplicates or re-triggers `--exec` (S1).
 * Returns the number of newly added entries.
 */
export async function appendDigestEntries(entries: DigestEntry[]): Promise<number> {
  if (!entries.length) return 0;
  const digest = await loadDigest();
  const seen = new Set(digest.entries.map((e) => `${e.subscription_id}\0${e.id}`));
  let added = 0;
  for (const entry of entries) {
    const key = `${entry.subscription_id}\0${entry.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    digest.entries.push(entry);
    added++;
  }
  if (added > 0) await saveDigest(digest);
  return added;
}
