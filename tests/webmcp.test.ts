// WebMCP on-ramp: public IIFE + same-origin proxy rewrite + Ed25519 verify.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const dir = join(import.meta.dirname, 'fixtures', 'signing');
const read = (name: string) => readFile(join(dir, name), 'utf8');
const SCRIPT = readFileSync(
  join(import.meta.dirname, '..', 'webmcp', 'hello-aigent-webmcp.js'),
  'utf8',
);

const discovery = {
  hello_aigent_version: '0.1',
  publisher: { name: 'Hello Aigent', site: 'https://helloaigent.dev' },
  feeds: [
    {
      id: 'hello-aigent-product',
      title: 'Hello Aigent product updates',
      description: 'Dogfood feed',
      topics: ['product-updates'],
      signing_public_key: 'ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      endpoints: {
        subscribe: 'https://api.helloaigent.dev/v0/subscribe',
        fetch: 'https://api.helloaigent.dev/v0/fetch',
        unsubscribe: 'https://api.helloaigent.dev/v0/unsubscribe',
      },
    },
  ],
};

function loadClient({
  fetchImpl,
  origin = 'https://helloaigent.dev',
  proxyAttribute,
}: {
  fetchImpl: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
  origin?: string;
  proxyAttribute?: string;
}) {
  const registered: Array<{ name: string; execute: (args?: object) => Promise<unknown> }> = [];
  const events: unknown[] = [];
  const store = new Map<string, string>();
  const sandbox: Record<string, unknown> = {
    atob,
    btoa,
    crypto,
    TextEncoder,
    URL,
    fetch: fetchImpl,
    sessionStorage: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    location: { origin, href: origin + '/' },
    document: {
      currentScript:
        proxyAttribute === undefined
          ? null
          : {
              getAttribute: (name: string) =>
                name === 'data-hello-aigent-proxy' ? proxyAttribute : null,
            },
      modelContext: {
        async registerTool(def: { name: string; execute: (args?: object) => Promise<unknown> }) {
          registered.push(def);
        },
      },
    },
    navigator: {},
    CustomEvent: class CustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init: { detail?: unknown } = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    dispatchEvent(ev: { detail?: unknown }) {
      events.push(ev.detail);
      return true;
    },
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT, sandbox);
  return {
    api: sandbox.HelloAigentWebMCP as {
      ready: Promise<void>;
      getSession: () => Record<string, unknown>;
    },
    registered,
    store,
    events,
  };
}

test('registers the three on-ramp tools as a classic IIFE', async () => {
  const { api, registered } = loadClient({
    fetchImpl: async () => new Response('{}'),
  });
  await api.ready;
  assert.deepEqual(
    registered.map((t) => t.name),
    ['hello_aigent_check_feed', 'hello_aigent_subscribe', 'hello_aigent_fetch_updates'],
  );
});

test('check_feed is read-only; subscribe proxies same-origin and never returns the token', async () => {
  const posted: string[] = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith('/.well-known/hello-aigent.json')) {
      return new Response(JSON.stringify(discovery), { status: 200 });
    }
    if (init?.method === 'POST') posted.push(href);
    if (href === 'https://helloaigent.dev/webmcp/subscribe') {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.feed, 'hello-aigent-product');
      assert.equal(body.origin, 'explicit');
      assert.equal(body.delivery, 'pull');
      assert.equal(body.consent_scope, 'updates');
      return new Response(
        JSON.stringify({
          subscription_id: 'sub_test',
          token: 'secret-token-must-not-leak',
          fetch_url: 'https://api.helloaigent.dev/v0/fetch',
          cursor: '0',
        }),
        { status: 201 },
      );
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  const { api, registered, store, events } = loadClient({ fetchImpl });
  await api.ready;
  const tools = Object.fromEntries(registered.map((t) => [t.name, t]));

  const checked = (await tools.hello_aigent_check_feed.execute({})) as {
    hello_aigent: boolean;
    feed_id: string;
  };
  assert.equal(checked.hello_aigent, true);
  assert.equal(checked.feed_id, 'hello-aigent-product');

  const subscribed = await tools.hello_aigent_subscribe.execute({
    principal: 'judge@example.com',
    consent_scope: 'updates',
  });
  const dumped = JSON.stringify(subscribed);
  assert.equal(dumped.includes('secret-token-must-not-leak'), false);
  assert.equal(dumped.includes('"token"'), false);
  assert.equal((subscribed as { subscribed: boolean }).subscribed, true);
  assert.equal((subscribed as { subscription_id: string }).subscription_id, 'sub_test');
  assert.deepEqual(posted, ['https://helloaigent.dev/webmcp/subscribe']);
  assert.equal(
    store.get('hello-aigent-webmcp:state')?.includes('secret-token-must-not-leak'),
    true,
  );
  const session = api.getSession();
  assert.equal(JSON.stringify(session).includes('secret-token-must-not-leak'), false);
  assert.equal(JSON.stringify(events).includes('secret-token-must-not-leak'), false);
  assert.equal(session.feed_title, 'Hello Aigent product updates');
});

test('fetch_updates POSTs through /webmcp/fetch; verified only is actionable', async () => {
  const signed = JSON.parse(await read('signed-envelope.json'));
  const publicKey = (await read('public-key.txt')).trim();
  const disc = structuredClone(discovery);
  disc.feeds[0].signing_public_key = publicKey;

  const posted: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith('/.well-known/hello-aigent.json')) {
      return new Response(JSON.stringify(disc), { status: 200 });
    }
    if (href === 'https://helloaigent.dev/webmcp/subscribe') {
      return new Response(
        JSON.stringify({
          subscription_id: 'sub_test',
          token: 'secret-token-must-not-leak',
          fetch_url: 'https://api.helloaigent.dev/v0/fetch',
          cursor: '0',
        }),
        { status: 201 },
      );
    }
    if (href === 'https://helloaigent.dev/webmcp/fetch') {
      const headers = new Headers(init?.headers);
      posted.push({ url: href, auth: headers.get('authorization') });
      return new Response(
        JSON.stringify({
          updates: [signed, { ...signed, title: 'tampered', signature: signed.signature }],
          next_cursor: '2',
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected fetch ${href}`);
  };

  const { api, registered } = loadClient({ fetchImpl });
  await api.ready;
  const tools = Object.fromEntries(registered.map((t) => [t.name, t]));
  await tools.hello_aigent_subscribe.execute({ principal: 'judge@example.com' });
  const result = (await tools.hello_aigent_fetch_updates.execute({})) as {
    updates: Array<{ title: string; actions?: unknown }>;
    unverified: Array<{ title: string }>;
    warning: string;
    next_cursor: string;
  };
  const dumped = JSON.stringify(result);
  assert.equal(dumped.includes('secret-token-must-not-leak'), false);
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].title, signed.title);
  assert.equal('actions' in result.updates[0], false);
  assert.equal(result.unverified.length, 1);
  assert.match(result.warning, /unverified/);
  assert.equal(result.next_cursor, '2');
  assert.deepEqual(posted, [
    { url: 'https://helloaigent.dev/webmcp/fetch', auth: 'Bearer secret-token-must-not-leak' },
  ]);
});

test('other origins still POST to the discovery API URL (they must send CORS)', async () => {
  const posted: string[] = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const href = String(url);
    if (href.endsWith('/.well-known/hello-aigent.json')) {
      return new Response(JSON.stringify(discovery), { status: 200 });
    }
    if (init?.method === 'POST') posted.push(href);
    return new Response(
      JSON.stringify({
        subscription_id: 'sub_x',
        token: 'secret-token-must-not-leak',
        fetch_url: 'https://api.helloaigent.dev/v0/fetch',
        cursor: '0',
      }),
      { status: 201 },
    );
  };
  const { api, registered } = loadClient({
    fetchImpl,
    origin: 'https://example.com',
  });
  await api.ready;
  const tools = Object.fromEntries(registered.map((t) => [t.name, t]));
  await tools.hello_aigent_subscribe.execute({});
  assert.deepEqual(posted, ['https://api.helloaigent.dev/v0/subscribe']);
});

for (const { origin, proxyAttribute, proxy } of [
  { origin: 'http://localhost:4321', proxy: false },
  { origin: 'http://127.0.0.1:4321', proxy: false },
  { origin: 'http://localhost:8788', proxyAttribute: 'same-origin', proxy: true },
  { origin: 'http://127.0.0.1:8788', proxyAttribute: 'same-origin', proxy: true },
  { origin: 'http://localhost:4321', proxyAttribute: 'true', proxy: false },
  { origin: 'https://helloaigent.dev', proxy: true },
  { origin: 'https://www.helloaigent.dev', proxy: true },
  { origin: 'https://publisher.example', proxyAttribute: 'same-origin', proxy: false },
]) {
  test(`subscribe and bearer fetch use ${proxy ? 'proxy' : 'discovery'} on ${origin} with ${proxyAttribute ?? 'no opt-in'}`, async () => {
    const requests: Array<{ url: string; auth: string | null; credentials?: string }> = [];
    const { api, registered } = loadClient({
      origin,
      proxyAttribute,
      fetchImpl: async (url, init) => {
        const href = String(url);
        if (href.endsWith('/.well-known/hello-aigent.json')) {
          return new Response(JSON.stringify(discovery));
        }
        requests.push({
          url: href,
          auth: new Headers(init?.headers).get('authorization'),
          credentials: init?.credentials,
        });
        return new Response(
          JSON.stringify(
            href.endsWith('/subscribe')
              ? {
                  subscription_id: 'sub_route',
                  token: 'route-test-token',
                  fetch_url: discovery.feeds[0].endpoints.fetch,
                  cursor: '0',
                }
              : { updates: [], next_cursor: '1' },
          ),
          { status: href.endsWith('/subscribe') ? 201 : 200 },
        );
      },
    });
    await api.ready;
    const tools = Object.fromEntries(registered.map((t) => [t.name, t]));
    await tools.hello_aigent_subscribe.execute({});
    await tools.hello_aigent_fetch_updates.execute({});
    const base = proxy ? `${origin}/webmcp` : 'https://api.helloaigent.dev/v0';
    assert.deepEqual(requests, [
      { url: `${base}/subscribe`, auth: null, credentials: 'omit' },
      { url: `${base}/fetch`, auth: 'Bearer route-test-token', credentials: 'omit' },
    ]);
  });
}
