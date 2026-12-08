// Shared subscribe/fetch plumbing used by both the MCP tools (index.ts) and
// watch mode (watch.ts). Every fetched envelope is signature-verified here;
// unverified envelopes have their actions stripped so they are never actionable.
import { verifyEnvelope } from './verify.js';
import { loadState, upsertSubscription, type StoredSubscription } from './state.js';

export const OFFICIAL_API_ORIGINS = new Set([
  'https://api.helloaigent.dev',
  'https://api-staging.helloaigent.dev',
]);

const MAX_DISCOVERY_REDIRECTS = 3;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BODY_BYTES = 1_048_576; // 1 MiB
/** Hold cursor on unverified envelopes for at most N consecutive passes before skipping (S1). */
export const MAX_UNVERIFIED_HOLD_PASSES = 2;

function requestTimeoutMs(): number {
  const raw = process.env.HELLO_AIGENT_TIMEOUT_MS;
  if (raw && /^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n >= 50 && n <= 120_000) return n;
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

function isSameSiteOrWwwSibling(a: URL, b: URL): boolean {
  if (a.origin === b.origin) return true;
  if (a.protocol !== b.protocol || a.port !== b.port) return false;
  const stripWww = (h: string) => h.toLowerCase().replace(/^www\./, '');
  return stripWww(a.hostname) === stripWww(b.hostname);
}

export function isBlockedSubscriberHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!raw) return true;
  if (raw === 'localhost' || raw.endsWith('.localhost')) return true;
  if (raw.endsWith('.local') || raw.endsWith('.internal')) return true;
  if (raw === 'metadata.google.internal' || raw === 'metadata') return true;
  // Block all raw IPv6 literals (URL#hostname retains brackets) and IPv4 literals.
  if (raw.includes(':') || raw.startsWith('[') || raw.endsWith(']')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(raw)) return true;
  if (/^\d+$/.test(raw)) return true;
  return false;
}

export interface ValidateUrlOpts {
  /** Allowed origins in addition to OFFICIAL_API_ORIGINS. */
  allowedOrigins?: string[];
  /**
   * When true, ALWAYS enforce origin binding even if `allowedOrigins` is empty
   * (failing closed to OFFICIAL_API_ORIGINS only — S6).
   */
  requireOriginMatch?: boolean;
}

/**
 * Validate a subscriber-facing URL (discovery, subscribe, fetch, unsubscribe).
 * Requires HTTPS and blocks loopback, `.local`/`.internal`, metadata, and raw
 * IP literals unless `HELLO_AIGENT_ALLOW_LOCALHOST=1` is explicitly set for
 * local smoke tests. When `requireOriginMatch` is true or `allowedOrigins` is
 * non-empty, the URL origin must match one of those origins or an official
 * Hello Aigent API origin.
 */
export function validateSubscriberUrl(
  rawUrl: string,
  opts: ValidateUrlOpts = {},
): { ok: true; url: URL } | { ok: false; message: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, message: `invalid URL: ${rawUrl}` };
  }
  if (url.username || url.password) {
    return { ok: false, message: 'URL must not contain userinfo credentials' };
  }

  const allowLocalhost = process.env.HELLO_AIGENT_ALLOW_LOCALHOST === '1';
  const loopback = isLoopbackHost(url.hostname);

  if (allowLocalhost && loopback) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, message: `unsupported URL scheme: ${url.protocol}` };
    }
  } else {
    if (url.protocol !== 'https:') {
      return { ok: false, message: `URL must use https: (got ${url.protocol})` };
    }
    if (isBlockedSubscriberHost(url.hostname)) {
      return { ok: false, message: `blocked host: ${url.hostname}` };
    }
  }

  const allowed = opts.allowedOrigins ?? [];
  const checkOrigins = opts.requireOriginMatch || allowed.length > 0;
  if (checkOrigins) {
    const originAllowed =
      allowed.includes(url.origin) ||
      OFFICIAL_API_ORIGINS.has(url.origin) ||
      (allowLocalhost &&
        loopback &&
        allowed.some((o) => {
          try {
            return isLoopbackHost(new URL(o).hostname);
          } catch {
            return false;
          }
        }));
    if (!originAllowed) {
      return {
        ok: false,
        message: `endpoint origin ${url.origin} does not match discovery origin or Hello Aigent API`,
      };
    }
  }

  return { ok: true, url };
}

/** Read response text up to `maxBytes` under an abort signal (S5). */
async function readBoundedText(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  const cl = res.headers.get('content-length');
  if (cl && /^\d+$/.test(cl) && Number(cl) > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { ok: false, message: `response exceeds ${maxBytes}-byte limit` };
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, message: `response exceeds ${maxBytes}-byte limit` };
    }
    return { ok: true, text };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, message: 'request timed out while reading response body' };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, message: `response exceeds ${maxBytes}-byte limit` };
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    return { ok: false, message: `response read error: ${String(err)}` };
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(combined) };
}

/**
 * Safe GET helper that validates every redirect hop against SSRF rules, enforces
 * a per-call timeout and response-size cap (S5), and optionally forbids
 * cross-origin redirects (S7).
 */
export async function safeGet(
  rawUrl: string,
  opts: ValidateUrlOpts & { sameSiteRedirectOnly?: boolean; maxBytes?: number } = {},
): Promise<
  | { ok: true; status: number; okStatus: boolean; text: string; finalUrl: string }
  | { ok: false; message: string }
> {
  const timeoutMs = requestTimeoutMs();
  const maxBytes = opts.maxBytes ?? MAX_RESPONSE_BODY_BYTES;
  let current = rawUrl;
  let initialUrl: URL | null = null;

  for (let hop = 0; hop <= MAX_DISCOVERY_REDIRECTS; hop++) {
    const checked = validateSubscriberUrl(current, hop === 0 ? opts : {});
    if (!checked.ok) return checked;
    if (hop === 0) {
      initialUrl = checked.url;
    } else if (
      opts.sameSiteRedirectOnly &&
      initialUrl &&
      !isSameSiteOrWwwSibling(initialUrl, checked.url) &&
      !OFFICIAL_API_ORIGINS.has(checked.url.origin)
    ) {
      return {
        ok: false,
        message: `cross-origin discovery redirect rejected (${initialUrl.origin} -> ${checked.url.origin})`,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let res: Response;
      try {
        res = await fetch(checked.url.toString(), {
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        return {
          ok: false,
          message: `network error fetching ${checked.url.origin}: ${String(err)}`,
        };
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          return { ok: false, message: `redirect without location (HTTP ${res.status})` };
        }
        try {
          current = new URL(location, checked.url).toString();
        } catch {
          return { ok: false, message: `invalid redirect location: ${location}` };
        }
        continue;
      }
      const body = await readBoundedText(res, maxBytes, controller.signal);
      if (!body.ok) return body;
      return {
        ok: true,
        status: res.status,
        okStatus: res.ok,
        text: body.text,
        finalUrl: checked.url.toString(),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, message: `too many redirects (>${MAX_DISCOVERY_REDIRECTS})` };
}

export async function api(url: string, body: unknown, token?: string) {
  const timeoutMs = requestTimeoutMs();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      return { status: 0, json: null, error: String(err) };
    }
    const read = await readBoundedText(res, MAX_RESPONSE_BODY_BYTES, controller.signal);
    if (!read.ok) {
      return { status: res.status, json: null, error: read.message };
    }
    let json: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(read.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      json = null;
    }
    return { status: res.status, json, error: undefined };
  } finally {
    clearTimeout(timer);
  }
}

export interface DiscoveryFeed {
  id: string;
  title: string;
  description?: string;
  topics?: string[];
  signing_public_key: string;
  endpoints: { subscribe: string; fetch: string; unsubscribe: string };
}

export interface Discovery {
  feeds?: DiscoveryFeed[];
}

export async function fetchDiscovery(
  discovery_url: string,
): Promise<{ ok: true; discovery: Discovery; final_url: string } | { ok: false; message: string }> {
  const got = await safeGet(discovery_url, { sameSiteRedirectOnly: true });
  if (!got.ok) return { ok: false, message: `discovery fetch failed: ${got.message}` };
  if (!got.okStatus) return { ok: false, message: `discovery fetch failed: HTTP ${got.status}` };
  let discovery: Discovery | null = null;
  try {
    const parsed = JSON.parse(got.text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      discovery = parsed as Discovery;
    }
  } catch {
    discovery = null;
  }
  if (!discovery) return { ok: false, message: 'discovery file is not valid JSON' };
  return { ok: true, discovery, final_url: got.finalUrl };
}

export async function subscribeToFeed(
  feed: DiscoveryFeed,
  discovery_url: string,
  opts: { principal: string; consent_scope: string; origin: 'explicit' | 'auto' },
): Promise<{ ok: true; sub: StoredSubscription } | { ok: false; message: string }> {
  if (!feed.signing_public_key || !feed.endpoints?.subscribe) {
    return { ok: false, message: 'discovery feed is missing signing_public_key or endpoints' };
  }
  const discCheck = validateSubscriberUrl(discovery_url);
  if (!discCheck.ok) {
    return { ok: false, message: `rejected discovery_url: ${discCheck.message}` };
  }
  const discOrigin = discCheck.url.origin;
  const subUrlCheck = validateSubscriberUrl(feed.endpoints.subscribe, {
    allowedOrigins: [discOrigin],
    requireOriginMatch: true,
  });
  if (!subUrlCheck.ok) {
    return { ok: false, message: `rejected subscribe endpoint: ${subUrlCheck.message}` };
  }
  const unsubUrl = feed.endpoints.unsubscribe;
  if (unsubUrl) {
    const unsubCheck = validateSubscriberUrl(unsubUrl, {
      allowedOrigins: [discOrigin],
      requireOriginMatch: true,
    });
    if (!unsubCheck.ok) {
      return { ok: false, message: `rejected unsubscribe endpoint: ${unsubCheck.message}` };
    }
  }

  const { status, json, error } = await api(subUrlCheck.url.toString(), {
    feed: feed.id,
    principal: opts.principal,
    consent_scope: opts.consent_scope,
    agent_label: 'hello-aigent-reference-subscriber',
    origin: opts.origin,
  });
  if (error) {
    return { ok: false, message: `subscribe network error: ${error}` };
  }
  if (status !== 201 || !json) {
    return { ok: false, message: `subscribe failed: HTTP ${status} ${JSON.stringify(json)}` };
  }
  if (
    typeof json.subscription_id !== 'string' ||
    !json.subscription_id ||
    typeof json.token !== 'string' ||
    !json.token ||
    typeof json.cursor !== 'string' ||
    typeof json.fetch_url !== 'string'
  ) {
    return { ok: false, message: 'subscribe response missing required string fields' };
  }
  const fetchUrlCheck = validateSubscriberUrl(json.fetch_url, {
    allowedOrigins: [discOrigin, subUrlCheck.url.origin],
    requireOriginMatch: true,
  });
  if (!fetchUrlCheck.ok) {
    return {
      ok: false,
      message: `rejected fetch_url from subscribe response: ${fetchUrlCheck.message}`,
    };
  }
  const sub: StoredSubscription = {
    subscription_id: json.subscription_id,
    token: json.token,
    fetch_url: fetchUrlCheck.url.toString(),
    unsubscribe_url: unsubUrl,
    cursor: json.cursor,
    feed_id: feed.id,
    feed_title: feed.title,
    discovery_url: discCheck.url.toString(),
    signing_public_key: feed.signing_public_key,
    principal: opts.principal,
    consent_scope: opts.consent_scope,
    origin: opts.origin,
    subscribed_at: new Date().toISOString(),
  };
  await upsertSubscription(sub);
  return { ok: true, sub };
}

export interface FetchResult {
  verified: Array<Record<string, unknown>>;
  unverified: Array<Record<string, unknown>>;
  /** Optional per-update tracked action redirect URLs (same origin as fetch_url). */
  tracked_actions?: Record<string, Record<string, string>>;
  next_cursor: string;
  cursor_advanced: boolean;
  /** True when the cursor advanced past unverified envelopes after hitting MAX_UNVERIFIED_HOLD_PASSES (S1). */
  skipped_unverified: boolean;
  /** Updated consecutive hold count to persist alongside the cursor. */
  next_hold_count: number;
}

export interface FetchUpdatesOpts {
  /** When true, do not persist the updated cursor yet (caller saves after digest write). */
  deferCursorSave?: boolean;
}

function discoveryAllowedOrigins(discoveryUrl: string | undefined): string[] {
  if (!discoveryUrl) return [];
  const checked = validateSubscriberUrl(discoveryUrl);
  return checked.ok ? [checked.url.origin] : [];
}

/**
 * Fetch new updates for a subscription, verify signatures, and advance the cursor.
 * Holds the cursor for up to MAX_UNVERIFIED_HOLD_PASSES consecutive passes when
 * any envelope fails verification, then advances past the stuck batch so one bad
 * envelope can never permanently stall a subscription (S1).
 */
export async function fetchUpdates(
  sub: StoredSubscription,
  max?: number,
  opts: FetchUpdatesOpts = {},
): Promise<{ ok: true; result: FetchResult } | { ok: false; message: string }> {
  // S6: requireOriginMatch fails closed to OFFICIAL_API_ORIGINS when discovery_url is missing/invalid.
  const fetchCheck = validateSubscriberUrl(sub.fetch_url, {
    allowedOrigins: discoveryAllowedOrigins(sub.discovery_url),
    requireOriginMatch: true,
  });
  if (!fetchCheck.ok) {
    return { ok: false, message: `rejected fetch_url: ${fetchCheck.message}` };
  }

  const { status, json, error } = await api(
    fetchCheck.url.toString(),
    { subscription_id: sub.subscription_id, since_cursor: sub.cursor, ...(max ? { max } : {}) },
    sub.token,
  );
  if (error) {
    return { ok: false, message: `fetch network error: ${error}` };
  }
  if (status !== 200 || !json) {
    return { ok: false, message: `fetch failed: HTTP ${status} ${JSON.stringify(json)}` };
  }
  if (json.updates !== undefined && !Array.isArray(json.updates)) {
    return { ok: false, message: 'fetch response has non-array updates field' };
  }
  const updates = (json.updates as unknown[]) ?? [];
  const verified: Array<Record<string, unknown>> = [];
  const unverified: Array<Record<string, unknown>> = [];
  for (const raw of updates) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      unverified.push({ raw, actions: [], signature_verified: false });
      continue;
    }
    const envelope = raw as Record<string, unknown>;
    if (await verifyEnvelope(envelope, sub.signing_public_key)) verified.push(envelope);
    else unverified.push({ ...envelope, actions: [], signature_verified: false });
  }

  const hasValidNextCursor = typeof json.next_cursor === 'string' && json.next_cursor.length > 0;
  let canAdvance = false;
  let skippedUnverified = false;
  let nextHoldCount = 0;

  if (unverified.length === 0) {
    canAdvance = hasValidNextCursor;
    nextHoldCount = 0;
  } else {
    const held = (sub.unverified_hold_count ?? 0) + 1;
    if (held > MAX_UNVERIFIED_HOLD_PASSES && hasValidNextCursor) {
      // S1: escape hatch after MAX_UNVERIFIED_HOLD_PASSES consecutive holds so one
      // corrupted/mismatched envelope cannot permanently wedge the subscription.
      canAdvance = true;
      skippedUnverified = true;
      nextHoldCount = 0;
    } else {
      canAdvance = false;
      nextHoldCount = held;
    }
  }

  const nextCursor = canAdvance ? (json.next_cursor as string) : sub.cursor;
  if (!opts.deferCursorSave) {
    const changed = nextCursor !== sub.cursor || (sub.unverified_hold_count ?? 0) !== nextHoldCount;
    sub.cursor = nextCursor;
    sub.unverified_hold_count = nextHoldCount || undefined;
    if (changed) await upsertSubscription(sub);
  }
  // S4: Preserve optional `tracked_actions` only for verified updates and only when
  // each tracked URL shares the exact origin of `fetch_url` (never third-party links).
  const verifiedIds = new Set(
    verified.map((u) => (typeof u.id === 'string' ? u.id : '')).filter(Boolean),
  );
  let trackedActions: Record<string, Record<string, string>> | undefined;
  if (
    json.tracked_actions &&
    typeof json.tracked_actions === 'object' &&
    !Array.isArray(json.tracked_actions)
  ) {
    const cleanMap: Record<string, Record<string, string>> = {};
    for (const [uid, actMap] of Object.entries(json.tracked_actions as Record<string, unknown>)) {
      if (!verifiedIds.has(uid) || !actMap || typeof actMap !== 'object' || Array.isArray(actMap)) {
        continue;
      }
      const perUpdate: Record<string, string> = {};
      for (const [actName, rawUrl] of Object.entries(actMap as Record<string, unknown>)) {
        if (typeof rawUrl !== 'string') continue;
        const checked = validateSubscriberUrl(rawUrl, {
          allowedOrigins: [fetchCheck.url.origin],
          requireOriginMatch: true,
        });
        if (checked.ok) perUpdate[actName] = checked.url.toString();
      }
      if (Object.keys(perUpdate).length > 0) cleanMap[uid] = perUpdate;
    }
    if (Object.keys(cleanMap).length > 0) trackedActions = cleanMap;
  }

  return {
    ok: true,
    result: {
      verified,
      unverified,
      ...(trackedActions ? { tracked_actions: trackedActions } : {}),
      next_cursor: nextCursor,
      cursor_advanced: canAdvance,
      skipped_unverified: skippedUnverified,
      next_hold_count: nextHoldCount,
    },
  };
}

/** Active (non-revoked) subscriptions. */
export async function activeSubscriptions(): Promise<StoredSubscription[]> {
  const state = await loadState();
  return state.subscriptions.filter((s) => !s.revoked_at);
}

/** Unsubscribe a stored subscription (idempotent server-side). */
export async function unsubscribe(
  sub: StoredSubscription,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const unsubCheck = validateSubscriberUrl(sub.unsubscribe_url, {
    allowedOrigins: discoveryAllowedOrigins(sub.discovery_url),
    requireOriginMatch: true,
  });
  if (!unsubCheck.ok) {
    return { ok: false, message: `rejected unsubscribe_url: ${unsubCheck.message}` };
  }

  const { status, json, error } = await api(
    unsubCheck.url.toString(),
    { subscription_id: sub.subscription_id },
    sub.token,
  );
  if (error) {
    return { ok: false, message: `unsubscribe network error: ${error}` };
  }
  if (status !== 200) {
    return { ok: false, message: `unsubscribe failed: HTTP ${status} ${JSON.stringify(json)}` };
  }
  sub.revoked_at = new Date().toISOString();
  await upsertSubscription(sub);
  return { ok: true };
}
