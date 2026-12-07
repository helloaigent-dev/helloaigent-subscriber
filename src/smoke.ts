// Smoke CLI: `npx -y @helloaigent-dev/subscriber smoke`
// Walks the live dogfood loop (discover → subscribe → fetch → verify) using a
// throwaway state dir so a first-time tester cannot clobber ~/.hello-aigent.
// Act is still documentation-only — this command reports the next step, it
// does not POST envelope actions.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fetchDiscovery,
  fetchUpdates,
  subscribeToFeed,
  type DiscoveryFeed,
  type FetchResult,
} from './core.js';
import { loadPolicy, policyPath, type Policy } from './policy.js';
import { digestPath, statePath } from './state.js';

export const DOGFOOD_DISCOVERY_URL = 'https://helloaigent.dev/.well-known/hello-aigent.json';

const SMOKE_ENV_KEYS = [
  'HELLO_AIGENT_STATE',
  'HELLO_AIGENT_POLICY',
  'HELLO_AIGENT_DIGEST',
] as const;
type SmokeEnvKey = (typeof SMOKE_ENV_KEYS)[number];
type SmokeEnvSnapshot = Record<SmokeEnvKey, string | undefined>;

export interface SmokeArgs {
  discovery_url: string;
}

/** Optional HTTP/policy substitutes so tests can cover wiring without hitting production. */
export interface SmokeLoop {
  fetchDiscovery: typeof fetchDiscovery;
  subscribeToFeed: typeof subscribeToFeed;
  fetchUpdates: typeof fetchUpdates;
  loadPolicy?: typeof loadPolicy;
}

export interface SmokeResult {
  ok: boolean;
  exitCode: number;
  report: string;
  stateDir: string;
}

export function parseSmokeArgs(argv: string[]): SmokeArgs {
  const args: SmokeArgs = { discovery_url: DOGFOOD_DISCOVERY_URL };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--discovery') {
      const url = argv[++i];
      if (!url) throw new Error('smoke --discovery needs a URL');
      args.discovery_url = url;
    } else {
      throw new Error(`unknown smoke argument: ${argv[i]}`);
    }
  }
  return args;
}

/** Point STATE/POLICY/DIGEST at `dir`. Returns the previous env so callers can restore. */
export function isolateSmokeEnv(dir: string): SmokeEnvSnapshot {
  const previous: SmokeEnvSnapshot = {
    HELLO_AIGENT_STATE: process.env.HELLO_AIGENT_STATE,
    HELLO_AIGENT_POLICY: process.env.HELLO_AIGENT_POLICY,
    HELLO_AIGENT_DIGEST: process.env.HELLO_AIGENT_DIGEST,
  };
  process.env.HELLO_AIGENT_STATE = join(dir, 'subscriptions.json');
  process.env.HELLO_AIGENT_POLICY = join(dir, 'policy.json');
  process.env.HELLO_AIGENT_DIGEST = join(dir, 'digest.json');
  return previous;
}

export function restoreSmokeEnv(previous: SmokeEnvSnapshot): void {
  for (const key of SMOKE_ENV_KEYS) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
}

function hasClaimOffer(updates: Array<Record<string, unknown>>): boolean {
  return updates.some((u) => {
    const actions = u.actions;
    return (
      Array.isArray(actions) &&
      actions.some(
        (a) => a && typeof a === 'object' && (a as { name?: string }).name === 'claim_offer',
      )
    );
  });
}

function nextStep(act: Policy['act'], claimOffer: boolean): string {
  const digest =
    'This smoke profile is throwaway — ~/.hello-aigent was not changed. Connect the MCP server (config above) and call hello_aigent_subscribe with the discovery URL for a standing profile, then hello_aigent_fetch or hello_aigent_digest.';
  if (act === 'none') {
    return `${digest}\n  policy.act is "none" — do not call envelope actions (including claim_offer).`;
  }
  const actNote =
    act === 'safe'
      ? 'policy.act is "safe" (side-effect-free actions only).'
      : 'policy.act is "thresholds".';
  const offer = claimOffer
    ? ' Verified updates include claim_offer, which is not side-effect-free — ask your operator before POSTing it.'
    : ' If a later verified offer includes claim_offer, ask your operator before POSTing it unless it is side-effect-free.';
  return `${digest}\n  ${actNote}${offer} This package does not implement hello_aigent_act.`;
}

export function formatSmokeReport(input: {
  discovery_url: string;
  feed_id: string;
  feed_title?: string;
  verified: number;
  unverified: number;
  policy_path: string;
  state_path: string;
  digest_path: string;
  act: Policy['act'];
  claim_offer: boolean;
}): string {
  const signatures =
    input.unverified === 0
      ? 'all passed'
      : `FAILED — ${input.unverified} envelope(s) failed verification (do not act on those)`;
  const title = input.feed_title ? ` (${input.feed_title})` : '';
  return [
    'Hello Aigent smoke — dogfood loop (isolated state)',
    '',
    `Discovery:  ${input.discovery_url}`,
    `Feed:       ${input.feed_id}${title}`,
    `Fetched:    ${input.verified} verified, ${input.unverified} unverified`,
    `Signatures: ${signatures}`,
    '',
    'Isolated state (did not touch ~/.hello-aigent):',
    `  ${input.state_path}`,
    `  Policy: ${input.policy_path}`,
    `  Digest: ${input.digest_path}`,
    '',
    'MCP client config (real profile, not this smoke dir):',
    '',
    '{',
    '  "mcpServers": {',
    '    "hello-aigent": { "command": "npx", "args": ["-y", "@helloaigent-dev/subscriber"] }',
    '  }',
    '}',
    '',
    'Next:',
    `  ${nextStep(input.act, input.claim_offer)}`,
  ].join('\n');
}

export async function runSmoke(
  args: SmokeArgs,
  opts: { loop?: SmokeLoop; stateDir?: string } = {},
): Promise<SmokeResult> {
  const stateDir = opts.stateDir ?? (await mkdtemp(join(tmpdir(), 'hello-aigent-smoke-')));
  const previous = isolateSmokeEnv(stateDir);
  const loop = opts.loop ?? {
    fetchDiscovery,
    subscribeToFeed,
    fetchUpdates,
    loadPolicy,
  };
  const load = loop.loadPolicy ?? loadPolicy;

  try {
    const policy = await load();
    const disc = await loop.fetchDiscovery(args.discovery_url);
    if (!disc.ok) {
      return {
        ok: false,
        exitCode: 1,
        stateDir,
        report: `smoke failed: ${disc.message}\nIsolated state: ${stateDir}`,
      };
    }
    const feed: DiscoveryFeed | undefined = disc.discovery.feeds?.[0];
    if (!feed) {
      return {
        ok: false,
        exitCode: 1,
        stateDir,
        report: `smoke failed: no feeds in discovery file\nIsolated state: ${stateDir}`,
      };
    }
    const subRes = await loop.subscribeToFeed(feed, disc.final_url ?? args.discovery_url, {
      principal: policy.principal,
      consent_scope: 'updates',
      origin: 'explicit',
    });
    if (!subRes.ok) {
      return {
        ok: false,
        exitCode: 1,
        stateDir,
        report: `smoke failed: ${subRes.message}\nIsolated state: ${stateDir}`,
      };
    }
    const fetched = await loop.fetchUpdates(subRes.sub);
    if (!fetched.ok) {
      return {
        ok: false,
        exitCode: 1,
        stateDir,
        report: `smoke failed: ${fetched.message}\nIsolated state: ${stateDir}`,
      };
    }
    const { verified, unverified }: FetchResult = fetched.result;
    const report = formatSmokeReport({
      discovery_url: args.discovery_url,
      feed_id: feed.id,
      feed_title: feed.title,
      verified: verified.length,
      unverified: unverified.length,
      policy_path: policyPath(),
      state_path: statePath(),
      digest_path: digestPath(),
      act: policy.act,
      claim_offer: hasClaimOffer(verified),
    });
    return {
      ok: unverified.length === 0,
      exitCode: unverified.length === 0 ? 0 : 1,
      report,
      stateDir,
    };
  } finally {
    restoreSmokeEnv(previous);
  }
}
