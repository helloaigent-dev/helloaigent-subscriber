// Wiring tests for the smoke CLI. Injected HTTP so CI never hits production.
// Imports the compiled dist (src uses .js specifiers; type-stripping cannot
// resolve those to .ts), which `npm test` builds first.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DOGFOOD_DISCOVERY_URL,
  formatSmokeReport,
  isolateSmokeEnv,
  parseSmokeArgs,
  restoreSmokeEnv,
  runSmoke,
} from '../dist/smoke.js';
import type { DiscoveryFeed } from '../dist/core.js';
import type { Policy } from '../dist/policy.js';
import type { StoredSubscription } from '../dist/state.js';

const feed: DiscoveryFeed = {
  id: 'hello-aigent-product',
  title: 'Hello Aigent product updates',
  signing_public_key: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  endpoints: {
    subscribe: 'https://example.test/v0/subscribe',
    fetch: 'https://example.test/v0/fetch',
    unsubscribe: 'https://example.test/v0/unsubscribe',
  },
};

const sub: StoredSubscription = {
  subscription_id: 'sub_test',
  token: 'secret-token-should-not-appear',
  fetch_url: feed.endpoints.fetch,
  unsubscribe_url: feed.endpoints.unsubscribe,
  cursor: 'c0',
  feed_id: feed.id,
  feed_title: feed.title,
  discovery_url: DOGFOOD_DISCOVERY_URL,
  signing_public_key: feed.signing_public_key,
  principal: 'tester@host',
  consent_scope: 'updates',
  origin: 'explicit',
  subscribed_at: '2026-08-22T00:00:00.000Z',
};

const policy = (act: Policy['act']): Policy => ({
  version: 1,
  principal: 'smoke-tester@example',
  auto_subscribe: 'on',
  watch_cadence: 'daily',
  act,
  pseudonymous: false,
  created_at: '2026-08-22T00:00:00.000Z',
});

describe('smoke CLI wiring', { concurrency: 1 }, () => {
  test('parseSmokeArgs defaults to the live dogfood discovery URL', () => {
    assert.deepEqual(parseSmokeArgs([]), { discovery_url: DOGFOOD_DISCOVERY_URL });
    assert.deepEqual(parseSmokeArgs(['--discovery', 'https://example.test/ha.json']), {
      discovery_url: 'https://example.test/ha.json',
    });
    assert.throws(() => parseSmokeArgs(['--nope']), /unknown smoke argument/);
  });

  test('isolateSmokeEnv points STATE/POLICY/DIGEST at the given dir, not ~/.hello-aigent', () => {
    const dir = join(tmpdir(), 'hello-aigent-smoke-isolate-test');
    const previous = isolateSmokeEnv(dir);
    try {
      const home = join(homedir(), '.hello-aigent');
      assert.equal(process.env.HELLO_AIGENT_STATE, join(dir, 'subscriptions.json'));
      assert.equal(process.env.HELLO_AIGENT_POLICY, join(dir, 'policy.json'));
      assert.equal(process.env.HELLO_AIGENT_DIGEST, join(dir, 'digest.json'));
      assert.ok(!process.env.HELLO_AIGENT_STATE!.startsWith(home));
    } finally {
      restoreSmokeEnv(previous);
    }
    assert.equal(process.env.HELLO_AIGENT_STATE, previous.HELLO_AIGENT_STATE);
  });

  test('formatSmokeReport includes npx -y config and gates claim_offer on policy.act', () => {
    const base = {
      discovery_url: DOGFOOD_DISCOVERY_URL,
      feed_id: 'hello-aigent-product',
      feed_title: 'Hello Aigent product updates',
      verified: 2,
      unverified: 0,
      policy_path: '/tmp/smoke/policy.json',
      state_path: '/tmp/smoke/subscriptions.json',
      digest_path: '/tmp/smoke/digest.json',
      claim_offer: true,
    };
    const allowed = formatSmokeReport({ ...base, act: 'safe' });
    assert.match(allowed, /2 verified, 0 unverified/);
    assert.match(allowed, /Signatures: all passed/);
    assert.match(allowed, /"args": \["-y", "@helloaigent-dev\/subscriber"\]/);
    assert.match(allowed, /policy\.act is "safe"/);
    assert.match(allowed, /claim_offer/);
    assert.match(allowed, /does not implement hello_aigent_act/);

    const blocked = formatSmokeReport({ ...base, act: 'none', unverified: 1, verified: 1 });
    assert.match(blocked, /Signatures: FAILED/);
    assert.match(
      blocked,
      /policy\.act is "none" — do not call envelope actions \(including claim_offer\)/,
    );
  });

  test('runSmoke uses isolated state, injected HTTP, and does not clobber a prior env profile', async () => {
    const priorState = join(homedir(), '.hello-aigent', 'subscriptions.json');
    process.env.HELLO_AIGENT_STATE = priorState;
    const stateDir = await mkdtemp(join(tmpdir(), 'hello-aigent-smoke-test-'));
    let subscribedUrl = '';
    try {
      const result = await runSmoke(
        { discovery_url: DOGFOOD_DISCOVERY_URL },
        {
          stateDir,
          loop: {
            fetchDiscovery: async () => ({ ok: true, discovery: { feeds: [feed] } }),
            subscribeToFeed: async (_feed, discovery_url) => {
              subscribedUrl = discovery_url;
              return { ok: true, sub };
            },
            fetchUpdates: async () => ({
              ok: true,
              result: {
                verified: [
                  {
                    id: 'msg_1',
                    actions: [{ name: 'claim_offer', endpoint: 'https://example.test/claim' }],
                  },
                ],
                unverified: [],
                next_cursor: 'c1',
              },
            }),
            loadPolicy: async () => policy('safe'),
          },
        },
      );
      assert.equal(result.exitCode, 0);
      assert.equal(subscribedUrl, DOGFOOD_DISCOVERY_URL);
      assert.equal(result.stateDir, stateDir);
      assert.match(result.report, /1 verified, 0 unverified/);
      assert.match(result.report, /"args": \["-y", "@helloaigent-dev\/subscriber"\]/);
      assert.match(result.report, /did not touch ~\/\.hello-aigent/);
      assert.ok(!result.report.includes('secret-token-should-not-appear'));
      assert.equal(process.env.HELLO_AIGENT_STATE, priorState);
      assert.ok(result.report.includes(join(stateDir, 'subscriptions.json')));
    } finally {
      delete process.env.HELLO_AIGENT_STATE;
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test('runSmoke with policy.act none tells the tester not to call claim_offer', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'hello-aigent-smoke-none-'));
    try {
      const result = await runSmoke(
        { discovery_url: DOGFOOD_DISCOVERY_URL },
        {
          stateDir,
          loop: {
            fetchDiscovery: async () => ({ ok: true, discovery: { feeds: [feed] } }),
            subscribeToFeed: async () => ({ ok: true, sub }),
            fetchUpdates: async () => ({
              ok: true,
              result: {
                verified: [{ id: 'msg_1', actions: [{ name: 'claim_offer' }] }],
                unverified: [],
                next_cursor: 'c1',
              },
            }),
            loadPolicy: async () => policy('none'),
          },
        },
      );
      assert.equal(result.exitCode, 0);
      assert.match(result.report, /policy\.act is "none"/);
      assert.match(result.report, /do not call envelope actions/);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test('runSmoke reports injected discovery failure without calling subscribe/fetch', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'hello-aigent-smoke-fail-'));
    let subscribed = false;
    let fetched = false;
    try {
      const result = await runSmoke(
        { discovery_url: 'https://example.test/.well-known/hello-aigent.json' },
        {
          stateDir,
          loop: {
            fetchDiscovery: async () => ({
              ok: false,
              message: 'discovery fetch failed: HTTP 404',
            }),
            subscribeToFeed: async () => {
              subscribed = true;
              return { ok: true, sub };
            },
            fetchUpdates: async () => {
              fetched = true;
              return { ok: true, result: { verified: [], unverified: [], next_cursor: 'c0' } };
            },
            loadPolicy: async () => policy('safe'),
          },
        },
      );
      assert.equal(result.exitCode, 1);
      assert.match(result.report, /smoke failed: discovery fetch failed: HTTP 404/);
      assert.match(result.report, /Isolated state:/);
      assert.equal(subscribed, false);
      assert.equal(fetched, false);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
