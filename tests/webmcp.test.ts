// WebMCP browser client: classic-script contract + tool behavior.
// Loads webmcp/hello-aigent-webmcp.js as an IIFE (no import/export) inside a
// vm sandbox that mocks document.modelContext, sessionStorage, and fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = join(import.meta.dirname, '..');
const scriptPath = join(root, 'webmcp', 'hello-aigent-webmcp.js');
const fixtureDir = join(import.meta.dirname, 'fixtures', 'signing');

const read = (name: string) => readFile(join(fixtureDir, name), 'utf8');

function makeSessionStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
    _map: map,
  };
}

type FetchCall = { url: string; init: RequestInit & { headers?: Record<string, string> } };

async function loadScript(opts: {
  withWebmcp?: boolean;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  origin?: string;
  capture?: { calls: FetchCall[] };
} = {}) {
  const src = await readFile(scriptPath, 'utf8');
  const sessionStorage = makeSessionStorage();
  const registered: Array<Record<string, any>> = [];
  const events: Array<{ type: string; detail: any }> = [];
  const origin = opts.origin ?? 'https://helloaigent.dev';
  const calls: FetchCall[] = opts.capture?.calls ?? [];

  const fetchImpl =
    opts.fetchImpl ??
    (async (url: string, init?: RequestInit) => {
      calls.push({
        url: String(url),
        init: (init ?? {}) as FetchCall['init'],
      });
      return new Response('{}', { status: 404 });
    });

  class FakeCustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  }

  const sandbox: any = {
    atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    URL,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    TypeError,
    Date,
    Math,
    Promise,
    Map,
    Set,
    WeakMap,
    console,
    crypto: globalThis.crypto,
    fetch: fetchImpl,
    sessionStorage,
    location: { origin, href: origin + '/' },
    navigator: {},
    document: {},
    CustomEvent: FakeCustomEvent,
  };

  if (opts.withWebmcp !== false) {
    sandbox.document.modelContext = {
      registerTool: async (tool: Record<string, unknown>) => {
        registered.push(tool);
      },
    };
  }

  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.dispatchEvent = (event: { type: string; detail: unknown }) => {
    events.push(event);
    return true;
  };

  vm.createContext(sandbox);
  const script = new vm.Script(src, { filename: 'hello-aigent-webmcp.js' });
  script.runInContext(sandbox);
  if (sandbox.HelloAigentWebMCP && sandbox.HelloAigentWebMCP.ready) {
    await sandbox.HelloAigentWebMCP.ready;
  }

  return { sandbox, registered, events, sessionStorage, origin, calls };
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const discovery = {
  hello_aigent_version: '0.1',
  publisher: { name: 'Hello Aigent', site: 'https://helloaigent.dev' },
  feeds: [
    {
      id: 'hello-aigent-product',
      title: 'Hello Aigent product updates',
      description: 'Dogfood feed',
      signing_public_key: '', // filled in tests from fixture
      endpoints: {
        subscribe: 'https://api.helloaigent.dev/v0/subscribe',
        fetch: 'https://api.helloaigent.dev/v0/fetch',
        unsubscribe: 'https://api.helloaigent.dev/v0/unsubscribe',
      },
    },
  ],
};

test('webmcp script is a classic IIFE (no import/export, no type=module)', async () => {
  const src = await readFile(scriptPath, 'utf8');
  assert.ok(existsSync(scriptPath));
  assert.doesNotMatch(src, /^\s*import\s/m);
  assert.doesNotMatch(src, /^\s*export\s/m);
  assert.match(src, /\(function\s*\(\s*global\s*\)/);
  assert.match(src, /typeof window !== 'undefined' \? window : this/);
  assert.match(src, /document\.modelContext \|\| navigator\.modelContext/);
  assert.match(src, /hello_aigent_check_feed/);
  assert.match(src, /hello_aigent_subscribe/);
  assert.match(src, /hello_aigent_fetch_updates/);
  assert.match(src, /readOnlyHint:\s*true/);
  assert.match(src, /HelloAigentWebMCP/);
  assert.doesNotMatch(src, /sk_live|sk_test|HELLO_AIGENT_API_KEY/);
});

test('helper attaches even when WebMCP is missing', async () => {
  const { sandbox } = await loadScript({ withWebmcp: false });
  const helper = sandbox.HelloAigentWebMCP;
  assert.equal(typeof helper.getSession, 'function');
  assert.equal(typeof helper.onChange, 'function');
  const session = helper.getSession();
  assert.equal(session.webmcp_available, false);
  assert.equal(session.subscribed, false);
  assert.equal(session.feed_title, null);
  assert.equal(session.last_fetch_count, 0);
});

test('registers exactly the three product tools on document.modelContext', async () => {
  const { registered } = await loadScript({ withWebmcp: true });
  assert.deepEqual(
    registered.map((t) => t.name),
    ['hello_aigent_check_feed', 'hello_aigent_subscribe', 'hello_aigent_fetch_updates'],
  );
  const check = registered[0];
  assert.equal(check.annotations.readOnlyHint, true);
  assert.ok(!registered[1].annotations?.readOnlyHint);
  assert.ok(!registered[2].annotations?.readOnlyHint);
  assert.equal(typeof check.execute, 'function');
});

test('also registers when only navigator.modelContext exists', async () => {
  const src = await readFile(scriptPath, 'utf8');
  const registered: Array<Record<string, any>> = [];
  const sandbox: any = {
    atob,
    btoa,
    TextEncoder,
    URL,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    Date,
    Math,
    Promise,
    console,
    crypto,
    fetch: async () => new Response('{}', { status: 404 }),
    sessionStorage: makeSessionStorage(),
    location: { origin: 'https://helloaigent.dev', href: 'https://helloaigent.dev/' },
    document: {},
    navigator: {
      modelContext: {
        registerTool: async (tool: Record<string, unknown>) => {
          registered.push(tool);
        },
      },
    },
    CustomEvent: class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    Uint8Array,
    ArrayBuffer,
  };
  sandbox.window = sandbox;
  sandbox.dispatchEvent = () => true;
  vm.createContext(sandbox);
  new vm.Script(src, { filename: 'hello-aigent-webmcp.js' }).runInContext(sandbox);
  await sandbox.HelloAigentWebMCP.ready;
  assert.equal(registered.length, 3);
  assert.equal(registered[0].name, 'hello_aigent_check_feed');
});

test('check_feed GETs well-known and does not subscribe', async () => {
  const calls: FetchCall[] = [];
  const publicKey = (await read('public-key.txt')).trim();
  const disc = structuredClone(discovery);
  disc.feeds[0].signing_public_key = publicKey;

  const { registered, events, sandbox } = await loadScript({
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: (init ?? {}) as FetchCall['init'] });
      assert.equal((init?.method || 'GET').toUpperCase(), 'GET');
      return jsonResponse(200, disc);
    },
  });
  const result = await registered[0].execute({});
  assert.equal(result.hello_aigent, true);
  assert.equal(result.publisher_name, 'Hello Aigent');
  assert.equal(result.feed_id, 'hello-aigent-product');
  assert.equal(result.feed_title, 'Hello Aigent product updates');
  assert.equal(result.discovery_url, 'https://helloaigent.dev/.well-known/hello-aigent.json');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://helloaigent.dev/.well-known/hello-aigent.json');
  assert.ok(!String(JSON.stringify(result)).includes('secret_'));
  assert.equal(events[0].type, 'hello-aigent-webmcp');
  assert.equal(events[0].detail.action, 'check_feed');
  const session = sandbox.HelloAigentWebMCP.getSession();
  assert.equal(session.subscribed, false);
  assert.equal(session.last_check.feed_id, 'hello-aigent-product');
});

test('subscribe POSTs the schema body, persists token privately, never echoes it', async () => {
  const publicKey = (await read('public-key.txt')).trim();
  const disc = structuredClone(discovery);
  disc.feeds[0].signing_public_key = publicKey;
  const token = 'secret_testtoken_do_not_echo_1234567890abcdef';
  const calls: FetchCall[] = [];

  const { registered, sandbox, sessionStorage, events } = await loadScript({
    fetchImpl: async (url, init) => {
      const method = String(init?.method || 'GET').toUpperCase();
      calls.push({ url: String(url), init: (init ?? {}) as FetchCall['init'] });
      if (method === 'GET') return jsonResponse(200, disc);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.feed, 'hello-aigent-product');
      assert.equal(body.consent_scope, 'updates');
      assert.equal(body.origin, 'explicit');
      assert.equal(body.delivery, 'pull');
      assert.ok(typeof body.principal === 'string' && body.principal.length > 0);
      assert.equal(body.agent_label, 'hello-aigent-webmcp');
      return jsonResponse(201, {
        subscription_id: 'sub_test1',
        token,
        fetch_url: 'https://api.helloaigent.dev/v0/fetch',
        cursor: '0',
      });
    },
  });

  const changed: unknown[] = [];
  sandbox.HelloAigentWebMCP.onChange((session: unknown) => changed.push(session));

  const result = await registered[1].execute({});
  assert.equal(result.subscribed, true);
  assert.equal(result.subscription_id, 'sub_test1');
  assert.equal(result.feed_id, 'hello-aigent-product');
  assert.equal(result.feed_title, 'Hello Aigent product updates');
  assert.equal(result.consent_scope, 'updates');
  assert.match(result.principal, /^browser:/);
  assert.equal(result.token, undefined);
  const dumped = JSON.stringify(result);
  assert.ok(!dumped.includes(token));
  assert.ok(!dumped.includes('secret_'));

  const stored = JSON.parse(sessionStorage.getItem('hello-aigent-webmcp:state')!);
  assert.equal(stored.subscriptions[0].token, token);
  assert.equal(stored.subscriptions[0].fetch_url, 'https://api.helloaigent.dev/v0/fetch');

  const session = sandbox.HelloAigentWebMCP.getSession();
  assert.equal(session.subscribed, true);
  assert.equal(session.feed_title, 'Hello Aigent product updates');
  assert.ok(!JSON.stringify(session).includes(token));
  assert.equal(events[0].detail.action, 'subscribe');
  assert.ok(!JSON.stringify(events[0].detail).includes(token));
  assert.equal(changed.length, 1);

  const post = calls.find((c) => String(c.init.method).toUpperCase() === 'POST');
  assert.ok(post);
  const headers = post!.init.headers as Record<string, string>;
  assert.equal(headers['content-type'], 'application/json');
  assert.ok(!headers.authorization);
});

test('fetch_updates verifies fixture envelopes and warns on unverified', async () => {
  const publicKey = (await read('public-key.txt')).trim();
  const signed = JSON.parse(await read('signed-envelope.json'));
  const disc = structuredClone(discovery);
  disc.feeds[0].signing_public_key = publicKey;
  const token = 'secret_fetch_token_abc';

  const { registered, sandbox } = await loadScript({
    fetchImpl: async (url, init) => {
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'GET') return jsonResponse(200, disc);
      const u = String(url);
      if (u.endsWith('/subscribe')) {
        return jsonResponse(201, {
          subscription_id: 'sub_test1',
          token,
          fetch_url: 'https://api.helloaigent.dev/v0/fetch',
          cursor: '0',
        });
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers.authorization, 'Bearer ' + token);
      assert.equal(headers['content-type'], 'application/json');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.subscription_id, 'sub_test1');
      assert.equal(body.since_cursor, '0');
      assert.ok(!('token' in body));
      return jsonResponse(200, {
        updates: [signed, { ...signed, title: 'tampered', signature: signed.signature }],
        next_cursor: '1',
      });
    },
  });

  await registered[1].execute({ principal: 'browser:test-user', consent_scope: 'offers' });
  const result = await registered[2].execute({});
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].id, signed.id);
  assert.equal(result.updates[0].type, signed.type);
  assert.equal(result.updates[0].title, signed.title);
  assert.equal(result.updates[0].summary, signed.summary);
  assert.equal(result.updates[0].published_at, signed.published_at);
  assert.equal(result.updates[0].actions, undefined);
  assert.equal(result.updates[0].signature, undefined);
  assert.equal(result.unverified.length, 1);
  assert.equal(result.unverified[0].signature_verified, false);
  assert.match(result.warning, /unverified/i);
  assert.equal(result.token, undefined);
  assert.ok(!JSON.stringify(result).includes(token));
  assert.ok(!JSON.stringify(result).includes('secret_'));

  const session = sandbox.HelloAigentWebMCP.getSession();
  assert.equal(session.last_fetch_count, 1);
  assert.equal(session.feed_title, 'Hello Aigent product updates');
  assert.equal(session.consent_scope, 'offers');
});

test('check_feed on a site without discovery returns hello_aigent false', async () => {
  const { registered } = await loadScript({
    fetchImpl: async () => jsonResponse(404, { error: 'not found' }),
  });
  const result = await registered[0].execute({ url: 'https://example.com/page' });
  assert.equal(result.hello_aigent, false);
  assert.equal(result.origin, 'https://example.com');
  assert.equal(result.discovery_url, 'https://example.com/.well-known/hello-aigent.json');
});
