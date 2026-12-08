// Watch mode: `npx @helloaigent-dev/subscriber watch [--every 6h] [--once] [--exec "<cmd>"]`
// Polls all non-decayed subscriptions, verifies signatures, and appends verified
// updates to the digest file in the state dir before advancing cursors. The
// server-side mailbox means a missed run loses nothing — any cadence is reliable
// in effect. Schedulers call `watch --once`; `--exec` triggers a headless agent
// run when new updates land.
import { spawn } from 'node:child_process';
import {
  appendDigestEntries,
  digestPath,
  loadState,
  saveState,
  type DigestEntry,
} from './state.js';
import { activeSubscriptions, fetchUpdates, unsubscribe } from './core.js';
import { cadenceMs, decayStatus, DECAY_PRUNE_DAYS, loadPolicy } from './policy.js';

export interface PassSummary {
  polled: number;
  skipped_decayed: number;
  pruned: number;
  new_updates: number;
  errors: string[];
}

/**
 * One watch pass over all active subscriptions.
 * Persists digest entries BEFORE advancing cursor on a per-subscription basis
 * (S5) and deduplicates entries by `(subscription_id, id)` (S1), so a slow or
 * down feed never blocks saving updates from healthy feeds and a held cursor
 * never duplicates digest entries or re-triggers `--exec`.
 */
export async function watchPass(): Promise<PassSummary> {
  const summary: PassSummary = {
    polled: 0,
    skipped_decayed: 0,
    pruned: 0,
    new_updates: 0,
    errors: [],
  };
  const now = new Date().toISOString();

  for (const sub of await activeSubscriptions()) {
    try {
      const status = decayStatus(sub);
      if (status === 'decayed') {
        summary.skipped_decayed++;
        continue;
      }
      if (status === 'prunable') {
        const res = await unsubscribe(sub);
        if (res.ok) {
          summary.pruned++;
          await appendDigestEntries([
            {
              id: `prune-${sub.subscription_id}`,
              kind: 'system',
              subscription_id: sub.subscription_id,
              feed_id: sub.feed_id,
              feed_title: sub.feed_title,
              received_at: now,
              surfaced_at: null,
              note: `Unsubscribed from "${sub.feed_title}" (${sub.feed_id}): nothing surfaced in ${DECAY_PRUNE_DAYS} days. Resubscribe any time with hello_aigent_subscribe.`,
            },
          ]);
        } else {
          summary.errors.push(`${sub.feed_id}: ${res.message}`);
        }
        continue;
      }
      summary.polled++;
      // Defer cursor save until this feed's digest write succeeds so a crash or
      // write failure can never acknowledge updates that were not persisted.
      const res = await fetchUpdates(sub, 50, { deferCursorSave: true });
      if (!res.ok) {
        summary.errors.push(`${sub.feed_id}: ${res.message}`);
        continue;
      }

      const feedEntries: DigestEntry[] = [];
      for (const update of res.result.verified) {
        const updateId = typeof update.id === 'string' ? update.id : undefined;
        const updateTracked = updateId ? res.result.tracked_actions?.[updateId] : undefined;
        feedEntries.push({
          id: updateId ?? `${sub.feed_id}-${res.result.next_cursor}`,
          kind: 'update',
          subscription_id: sub.subscription_id,
          feed_id: sub.feed_id,
          feed_title: sub.feed_title,
          received_at: now,
          surfaced_at: null,
          update,
          ...(updateTracked && Object.keys(updateTracked).length > 0
            ? { tracked_actions: updateTracked }
            : {}),
        });
      }
      if (res.result.skipped_unverified) {
        feedEntries.push({
          id: `skip-unverified-${sub.subscription_id}-${res.result.next_cursor}`,
          kind: 'system',
          subscription_id: sub.subscription_id,
          feed_id: sub.feed_id,
          feed_title: sub.feed_title,
          received_at: now,
          surfaced_at: null,
          note: `Skipped ${res.result.unverified.length} unverifiable envelope(s) on "${sub.feed_title}" (${sub.feed_id}) after repeated signature verification failures and advanced cursor to ${res.result.next_cursor}.`,
        });
      }
      if (res.result.unverified.length) {
        summary.errors.push(
          res.result.skipped_unverified
            ? `${sub.feed_id}: ${res.result.unverified.length} envelope(s) failed signature verification (skipped after repeated failures)`
            : `${sub.feed_id}: ${res.result.unverified.length} envelope(s) failed signature verification (dropped; cursor held)`,
        );
      }

      // Persist this feed's deduped digest entries FIRST, then commit cursor & hold count.
      const added = await appendDigestEntries(feedEntries);
      summary.new_updates += added - (res.result.skipped_unverified && added > 0 ? 1 : 0);
      if (summary.new_updates < 0) summary.new_updates = 0;

      const nextCursor = res.result.cursor_advanced ? res.result.next_cursor : sub.cursor;
      const nextHold = res.result.next_hold_count || undefined;
      if (nextCursor !== sub.cursor || sub.unverified_hold_count !== nextHold) {
        // R2: re-read state and patch ONLY cursor/hold fields on the live record
        // so a concurrent local unsubscribe (revoked_at) is never overwritten.
        const freshState = await loadState();
        const liveSub = freshState.subscriptions.find(
          (s) => s.subscription_id === sub.subscription_id,
        );
        if (liveSub && !liveSub.revoked_at) {
          liveSub.cursor = nextCursor;
          liveSub.unverified_hold_count = nextHold;
          await saveState(freshState);
        }
      }
    } catch (err) {
      summary.errors.push(`${sub.feed_id}: unexpected error: ${String(err)}`);
    }
  }

  return summary;
}

function runExec(cmd: string, summary: PassSummary): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, {
      shell: true,
      stdio: 'inherit',
      env: {
        ...process.env,
        HELLO_AIGENT_NEW_UPDATES: String(summary.new_updates),
        HELLO_AIGENT_DIGEST: digestPath(),
      },
    });
    child.on('close', (code) => resolve(code ?? 0));
  });
}

export interface WatchArgs {
  once: boolean;
  every?: string;
  exec?: string;
}

export function parseWatchArgs(argv: string[]): WatchArgs {
  const args: WatchArgs = { once: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--once') args.once = true;
    else if (argv[i] === '--every') args.every = argv[++i];
    else if (argv[i] === '--exec') args.exec = argv[++i];
    else throw new Error(`unknown watch argument: ${argv[i]}`);
  }
  return args;
}

export async function runWatch(args: WatchArgs): Promise<void> {
  const policy = await loadPolicy();
  const intervalMs = cadenceMs(args.every ?? policy.watch_cadence);

  const pass = async () => {
    const summary = await watchPass();
    const line = `[hello-aigent watch] polled=${summary.polled} new=${summary.new_updates} skipped_decayed=${summary.skipped_decayed} pruned=${summary.pruned}`;
    console.error(summary.errors.length ? `${line} errors=${summary.errors.join('; ')}` : line);
    if (summary.polled === 0 && summary.skipped_decayed === 0 && summary.pruned === 0) {
      console.error(
        '[hello-aigent watch] no active subscriptions — subscribe first with hello_aigent_subscribe ' +
          '(MCP) or by discovering a feed and calling POST /v0/subscribe.',
      );
    }
    if (args.exec && summary.new_updates > 0) await runExec(args.exec, summary);
    return summary;
  };

  let inFlight = false;
  const safePass = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await pass();
    } catch (err) {
      console.error(`[hello-aigent watch] pass error: ${String(err)}`);
    } finally {
      inFlight = false;
    }
  };

  if (args.once) {
    await pass();
    return;
  }
  await safePass();
  console.error(
    `[hello-aigent watch] watching every ${Math.round(intervalMs / 60_000)}m (digest: ${digestPath()})`,
  );
  // Simple interval loop; the mailbox makes catch-up automatic if a pass is missed.
  await new Promise<void>(() => {
    setInterval(() => void safePass(), intervalMs);
  });
}
