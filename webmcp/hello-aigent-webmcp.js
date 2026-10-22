/**
 * Hello Aigent WebMCP client — in-tab subscribe for AI agents.
 *
 * Public source: https://github.com/helloaigent-dev/helloaigent-subscriber
 * Live demo:     https://helloaigent.dev
 * License:       MIT
 *
 * Load as a classic script tag (no bundler, no type="module"):
 *   <script src="/webmcp/hello-aigent-webmcp.js"></script>
 *
 * On https://helloaigent.dev (and explicitly opted-in local Pages), POSTs are
 * rewritten to same-origin /webmcp/subscribe and /webmcp/fetch because
 * api.helloaigent.dev/v0 has no CORS (OPTIONS /v0/subscribe is 404).
 *
 * Feature-detects document.modelContext (ChatGPT site tools / current spec)
 * and navigator.modelContext (Chrome #enable-webmcp-testing / older drafts).
 * Without a WebMCP host the helper still attaches so a human-visible panel
 * can render; tool registration is a no-op.
 */
(function (global) {
  'use strict';

  var STORAGE_PRINCIPAL = 'hello-aigent-webmcp:principal';
  var STORAGE_STATE = 'hello-aigent-webmcp:state';
  var AGENT_LABEL = 'hello-aigent-webmcp';
  var EVENT_NAME = 'hello-aigent-webmcp';
  var CONSENT_SCOPES = { updates: true, offers: true, transactional: true };
  // currentScript is only available while this classic script is executing.
  var script = global.document && global.document.currentScript;
  var localProxyOptIn =
    script &&
    typeof script.getAttribute === 'function' &&
    script.getAttribute('data-hello-aigent-proxy') === 'same-origin';

  var listeners = [];

  function locationOrigin() {
    try {
      if (global.location && global.location.origin) return String(global.location.origin);
    } catch (_err) {
      /* ignore */
    }
    return '';
  }

  function wellKnownUrl(origin) {
    return String(origin).replace(/\/+$/, '') + '/.well-known/hello-aigent.json';
  }

  function storageGet(key) {
    try {
      return global.sessionStorage.getItem(key);
    } catch (_err) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      global.sessionStorage.setItem(key, value);
      return true;
    } catch (_err) {
      return false;
    }
  }

  function loadState() {
    try {
      var raw = storageGet(STORAGE_STATE);
      if (!raw) return { subscriptions: [], last_fetch_count: 0, last_check: null };
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') {
        return { subscriptions: [], last_fetch_count: 0, last_check: null };
      }
      if (!Array.isArray(parsed.subscriptions)) parsed.subscriptions = [];
      if (typeof parsed.last_fetch_count !== 'number') parsed.last_fetch_count = 0;
      if (!('last_check' in parsed)) parsed.last_check = null;
      return parsed;
    } catch (_err) {
      return { subscriptions: [], last_fetch_count: 0, last_check: null };
    }
  }

  function saveState(state) {
    storageSet(STORAGE_STATE, JSON.stringify(state));
  }

  function randomId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    var bytes = new Uint8Array(16);
    if (global.crypto && typeof global.crypto.getRandomValues === 'function') {
      global.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < 16; i++) bytes[i] = (Math.random() * 256) | 0;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = [];
    for (var j = 0; j < 16; j++) hex.push((bytes[j] + 0x100).toString(16).slice(1));
    return (
      hex.slice(0, 4).join('') +
      '-' +
      hex.slice(4, 6).join('') +
      '-' +
      hex.slice(6, 8).join('') +
      '-' +
      hex.slice(8, 10).join('') +
      '-' +
      hex.slice(10, 16).join('')
    );
  }

  function getOrCreatePrincipal() {
    var existing = storageGet(STORAGE_PRINCIPAL);
    if (existing && existing.length) return existing;
    var created = 'browser:' + randomId();
    storageSet(STORAGE_PRINCIPAL, created);
    return created;
  }

  function activeSubscriptions(state) {
    var list = (state || loadState()).subscriptions || [];
    return list.filter(function (s) {
      return s && s.subscription_id && !s.revoked_at;
    });
  }

  function upsertSubscription(sub) {
    var state = loadState();
    var i = state.subscriptions.findIndex(function (s) {
      return s.subscription_id === sub.subscription_id;
    });
    if (i >= 0) state.subscriptions[i] = sub;
    else state.subscriptions.push(sub);
    saveState(state);
    return state;
  }

  function redact(value) {
    return String(value)
      .replace(/secret_[A-Za-z0-9]+/g, 'secret_[redacted]')
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  }

  function fail(message) {
    return { error: redact(message) };
  }

  function getSession() {
    var state = loadState();
    var active = activeSubscriptions(state);
    var one = active.length === 1 ? active[0] : active.length > 0 ? active[0] : null;
    return {
      webmcp_available: !!getModelContext(),
      subscribed: active.length > 0,
      feed_title: one ? one.feed_title || null : null,
      feed_id: one ? one.feed_id || null : null,
      subscription_id: one ? one.subscription_id || null : null,
      principal: storageGet(STORAGE_PRINCIPAL) || (one && one.principal) || null,
      consent_scope: one ? one.consent_scope || null : null,
      last_fetch_count: state.last_fetch_count || 0,
      last_check: state.last_check || null,
    };
  }

  function onChange(cb) {
    if (typeof cb !== 'function') return function () {};
    listeners.push(cb);
    return function unsubscribe() {
      listeners = listeners.filter(function (fn) {
        return fn !== cb;
      });
    };
  }

  function emit(action, result) {
    var detail = { action: action, result: result };
    try {
      if (typeof global.CustomEvent === 'function' && typeof global.dispatchEvent === 'function') {
        global.dispatchEvent(new global.CustomEvent(EVENT_NAME, { detail: detail }));
      }
    } catch (_err) {
      /* ignore */
    }
    var session = getSession();
    listeners.slice().forEach(function (cb) {
      try {
        cb(session, detail);
      } catch (_err2) {
        /* listener errors must not break tools */
      }
    });
  }

  function getModelContext() {
    var document = global.document || {};
    var navigator = global.navigator || {};
    // Spec moved: ChatGPT site-tools use document.modelContext; Chrome still
    // documents navigator.modelContext in places. Support both.
    var modelContext = document.modelContext || navigator.modelContext;
    if (!modelContext || typeof modelContext.registerTool !== 'function') return null;
    return modelContext;
  }

  function originFromUrl(url, fallbackOrigin) {
    if (!url) return fallbackOrigin;
    try {
      return new URL(String(url), fallbackOrigin || undefined).origin;
    } catch (_err) {
      return null;
    }
  }

  function discoveryUrlFromInput(discovery_url, pageUrl) {
    if (discovery_url) {
      try {
        return new URL(String(discovery_url), locationOrigin() || undefined).toString();
      } catch (_err) {
        return null;
      }
    }
    var origin = originFromUrl(pageUrl, locationOrigin()) || locationOrigin();
    if (!origin) return null;
    return wellKnownUrl(origin);
  }

  async function readJsonResponse(res) {
    var json = await res.json().catch(function () {
      return null;
    });
    return { status: res.status, json: json };
  }

  function corsHint(err) {
    var msg = String(err && err.message ? err.message : err);
    if (/Failed to fetch|NetworkError|Load failed|CORS/i.test(msg)) {
      return (
        'request failed (often CORS). This page origin must be allowed on the ' +
        'feed subscribe/fetch endpoints (Access-Control-Allow-Origin, POST + OPTIONS, ' +
        'headers content-type and authorization). ' +
        redact(msg)
      );
    }
    return redact(msg);
  }

  async function getJson(url) {
    var res;
    try {
      res = await fetch(url, { method: 'GET', credentials: 'omit' });
    } catch (err) {
      return { ok: false, message: 'GET ' + url + ' failed: ' + corsHint(err) };
    }
    var body = await readJsonResponse(res);
    if (!res.ok) {
      return {
        ok: false,
        message:
          'GET ' + url + ' failed: HTTP ' + body.status + ' ' + redact(JSON.stringify(body.json)),
      };
    }
    if (!body.json || typeof body.json !== 'object') {
      return { ok: false, message: url + ' is not valid JSON' };
    }
    return { ok: true, json: body.json };
  }

  /**
   * Browser POST to api.helloaigent.dev/v0 is CORS-blocked. On the live demo
   * origin (and opted-in local Pages), send subscribe/fetch to the same-origin proxy
   * instead. Other publishers still hit discovery URLs (they must send CORS).
   */
  function sameOriginProxyUrl(url) {
    var pageOrigin = locationOrigin();
    if (!pageOrigin) return url;
    try {
      var page = new URL(pageOrigin);
      var target = new URL(String(url), pageOrigin);
      if (target.origin === page.origin) return target.toString();
      var host = page.hostname;
      var demo =
        host === 'helloaigent.dev' ||
        host === 'www.helloaigent.dev' ||
        (localProxyOptIn && (host === 'localhost' || host === '127.0.0.1'));
      if (!demo) return url;
      if (target.pathname === '/v0/subscribe') return page.origin + '/webmcp/subscribe';
      if (target.pathname === '/v0/fetch') return page.origin + '/webmcp/fetch';
    } catch (_err) {
      /* keep original */
    }
    return url;
  }

  /**
   * Same HTTP client as src/core.ts `api()`: POST application/json,
   * optional Bearer token. Browser and MCP subscriber hit the same API.
   */
  async function api(url, body, token) {
    url = sameOriginProxyUrl(url);
    var headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = 'Bearer ' + token;
    var res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: headers,
        credentials: 'omit',
        body: JSON.stringify(body),
      });
    } catch (err) {
      return { status: 0, json: null, error: corsHint(err) };
    }
    var parsed = await readJsonResponse(res);
    return { status: parsed.status, json: parsed.json, error: null };
  }

  // Independent RFC 8785 JCS + Ed25519 verify (same algorithm as src/verify.ts).
  function jcsCanonicalize(value) {
    if (value === undefined) throw new Error('cannot canonicalize undefined');
    if (value === null || typeof value === 'boolean' || typeof value === 'string') {
      return JSON.stringify(value);
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new Error('cannot canonicalize non-finite number');
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return (
        '[' +
        value
          .map(function (v) {
            return jcsCanonicalize(v === undefined ? null : v);
          })
          .join(',') +
        ']'
      );
    }
    if (typeof value === 'object') {
      var obj = value;
      var keys = Object.keys(obj)
        .filter(function (k) {
          return obj[k] !== undefined;
        })
        .sort();
      return (
        '{' +
        keys
          .map(function (k) {
            return JSON.stringify(k) + ':' + jcsCanonicalize(obj[k]);
          })
          .join(',') +
        '}'
      );
    }
    throw new Error('cannot canonicalize value of type ' + typeof value);
  }

  function b64ToBytes(s) {
    var bin = global.atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function verifyEnvelope(envelope, publicKey) {
    if (!envelope || typeof envelope !== 'object') return false;
    var signature = envelope.signature;
    if (typeof signature !== 'string' || signature.indexOf('ed25519:') !== 0) return false;
    if (!publicKey || typeof publicKey !== 'string') return false;
    if (!global.crypto || !global.crypto.subtle) return false;
    try {
      var rest = {};
      Object.keys(envelope).forEach(function (k) {
        if (k !== 'signature') rest[k] = envelope[k];
      });
      var sigBytes = b64ToBytes(signature.slice('ed25519:'.length));
      var keyBytes = b64ToBytes(publicKey.replace(/^ed25519:/, ''));
      var key = await global.crypto.subtle.importKey('raw', keyBytes, { name: 'Ed25519' }, false, [
        'verify',
      ]);
      return await global.crypto.subtle.verify(
        'Ed25519',
        key,
        sigBytes,
        new TextEncoder().encode(jcsCanonicalize(rest)),
      );
    } catch (_err) {
      return false;
    }
  }

  function summarizeUpdate(envelope) {
    return {
      id: envelope.id,
      type: envelope.type,
      title: envelope.title,
      summary: envelope.summary,
      published_at: envelope.published_at,
    };
  }

  async function fetchDiscovery(url) {
    var got = await getJson(url);
    if (!got.ok) return got;
    return { ok: true, discovery: got.json };
  }

  function pickFeed(discovery) {
    var feeds = (discovery && discovery.feeds) || [];
    return feeds[0] || null;
  }

  async function checkFeed(input) {
    input = input || {};
    var origin = originFromUrl(input.url, locationOrigin()) || locationOrigin();
    if (!origin) return fail('could not determine origin (pass url, or run this on a page)');
    var discovery_url = wellKnownUrl(origin);
    var disc = await fetchDiscovery(discovery_url);
    if (!disc.ok) {
      var miss = {
        hello_aigent: false,
        origin: origin,
        discovery_url: discovery_url,
        note: disc.message,
      };
      var stateMiss = loadState();
      stateMiss.last_check = miss;
      saveState(stateMiss);
      emit('check_feed', miss);
      return miss;
    }
    var publisher = disc.discovery.publisher || {};
    var feed = pickFeed(disc.discovery);
    if (!feed) {
      var empty = {
        hello_aigent: false,
        origin: origin,
        discovery_url: discovery_url,
        publisher_name: publisher.name || null,
        note: 'discovery file has no feeds',
      };
      var stateEmpty = loadState();
      stateEmpty.last_check = empty;
      saveState(stateEmpty);
      emit('check_feed', empty);
      return empty;
    }
    var feeds = disc.discovery.feeds || [];
    var hit = {
      hello_aigent: true,
      origin: origin,
      publisher_name: publisher.name || null,
      feed_id: feed.id,
      feed_title: feed.title,
      discovery_url: discovery_url,
    };
    if (feeds.length > 1) {
      hit.other_feeds = feeds.slice(1).map(function (f) {
        return { id: f.id, title: f.title };
      });
    }
    var stateHit = loadState();
    stateHit.last_check = hit;
    saveState(stateHit);
    emit('check_feed', hit);
    return hit;
  }

  async function subscribe(input) {
    input = input || {};
    var consent_scope = input.consent_scope || 'updates';
    if (!CONSENT_SCOPES[consent_scope]) {
      return fail('consent_scope must be one of updates, offers, transactional');
    }
    var principal =
      input.principal && String(input.principal).trim()
        ? String(input.principal).trim()
        : getOrCreatePrincipal();
    if (input.principal && String(input.principal).trim()) {
      storageSet(STORAGE_PRINCIPAL, principal);
    } else {
      getOrCreatePrincipal();
    }
    var discovery_url = discoveryUrlFromInput(input.discovery_url, null);
    if (!discovery_url) return fail('could not determine discovery_url');
    var disc = await fetchDiscovery(discovery_url);
    if (!disc.ok) return fail(disc.message);
    var feed = pickFeed(disc.discovery);
    if (!feed) return fail('no feeds in discovery file');
    if (!feed.signing_public_key || !feed.endpoints || !feed.endpoints.subscribe) {
      return fail('discovery feed is missing signing_public_key or endpoints');
    }

    // Matches https://helloaigent.dev/schemas/subscribe-request.schema.json
    var body = {
      feed: feed.id,
      principal: principal,
      consent_scope: consent_scope,
      origin: 'explicit',
      delivery: 'pull',
      agent_label: AGENT_LABEL,
    };
    var res = await api(feed.endpoints.subscribe, body);
    if (res.error) return fail('subscribe failed: ' + res.error);
    if (res.status !== 201 || !res.json) {
      return fail('subscribe failed: HTTP ' + res.status + ' ' + JSON.stringify(res.json));
    }
    var json = res.json;
    if (!json.subscription_id || !json.token || !json.fetch_url) {
      return fail('subscribe response missing subscription_id, token, or fetch_url');
    }

    var sub = {
      subscription_id: json.subscription_id,
      token: json.token,
      fetch_url: json.fetch_url,
      unsubscribe_url: feed.endpoints.unsubscribe,
      cursor: json.cursor || '',
      feed_id: feed.id,
      feed_title: feed.title,
      discovery_url: discovery_url,
      signing_public_key: feed.signing_public_key,
      principal: principal,
      consent_scope: consent_scope,
      origin: 'explicit',
      subscribed_at: new Date().toISOString(),
    };
    upsertSubscription(sub);

    var result = {
      subscribed: true,
      subscription_id: sub.subscription_id,
      feed_id: sub.feed_id,
      feed_title: sub.feed_title,
      principal: sub.principal,
      consent_scope: sub.consent_scope,
    };
    emit('subscribe', result);
    return result;
  }

  function resolveSubscription(subscription_id) {
    var state = loadState();
    var active = activeSubscriptions(state);
    if (subscription_id) {
      var found = state.subscriptions.find(function (s) {
        return s.subscription_id === subscription_id;
      });
      if (!found) return { ok: false, message: 'unknown subscription: ' + subscription_id };
      return { ok: true, sub: found };
    }
    if (active.length === 1) return { ok: true, sub: active[0] };
    if (active.length === 0) return { ok: false, message: 'no active subscriptions' };
    return {
      ok: false,
      message:
        'multiple active subscriptions — pass subscription_id (' +
        active
          .map(function (s) {
            return s.subscription_id;
          })
          .join(', ') +
        ')',
    };
  }

  async function fetchUpdates(input) {
    input = input || {};
    var resolved = resolveSubscription(input.subscription_id);
    if (!resolved.ok) return fail(resolved.message);
    var sub = resolved.sub;
    if (!sub.fetch_url || !sub.token)
      return fail('stored subscription is missing fetch_url or token');

    // Matches https://helloaigent.dev/schemas/fetch-request.schema.json and src/core.ts
    var res = await api(
      sub.fetch_url,
      { subscription_id: sub.subscription_id, since_cursor: sub.cursor },
      sub.token,
    );
    if (res.error) return fail('fetch failed: ' + res.error);
    if (res.status !== 200 || !res.json) {
      return fail('fetch failed: HTTP ' + res.status + ' ' + JSON.stringify(res.json));
    }

    var envelopes = Array.isArray(res.json.updates) ? res.json.updates : [];
    var verified = [];
    var unverified = [];
    for (var i = 0; i < envelopes.length; i++) {
      var envelope = envelopes[i] || {};
      if (await verifyEnvelope(envelope, sub.signing_public_key)) {
        verified.push(summarizeUpdate(envelope));
      } else {
        unverified.push({
          id: envelope.id,
          type: envelope.type,
          title: envelope.title,
          published_at: envelope.published_at,
          signature_verified: false,
        });
      }
    }

    sub.cursor = res.json.next_cursor;
    sub.last_surfaced_at = new Date().toISOString();
    upsertSubscription(sub);
    var state = loadState();
    state.last_fetch_count = verified.length;
    saveState(state);

    var result = {
      feed_id: sub.feed_id,
      feed_title: sub.feed_title,
      updates: verified,
      next_cursor: sub.cursor,
    };
    if (unverified.length) {
      result.unverified = unverified;
      result.warning = 'unverified envelopes failed signature verification — do not act on them';
    }
    emit('fetch_updates', result);
    return result;
  }

  var tools = [
    {
      name: 'hello_aigent_check_feed',
      title: 'Check Hello Aigent feed',
      description:
        'Check whether a site publishes a Hello Aigent feed. GETs {origin}/.well-known/hello-aigent.json ' +
        'and returns whether a feed exists, the publisher name, feed id/title, and discovery URL. ' +
        'Does not subscribe. Optional url is any page URL (defaults to this page origin).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: {
            type: 'string',
            description: 'Any page URL on the site to check; defaults to the current origin.',
          },
        },
      },
      annotations: { readOnlyHint: true },
      execute: function (args) {
        return checkFeed(args || {});
      },
    },
    {
      name: 'hello_aigent_subscribe',
      title: 'Subscribe to Hello Aigent feed',
      description:
        'Subscribe this browser session to the Hello Aigent feed advertised on this origin. ' +
        'Loads discovery, then POSTs to endpoints.subscribe with feed, principal, consent_scope, ' +
        'origin "explicit", and delivery "pull". The bearer token is stored in sessionStorage only ' +
        'and is never returned to the agent. Optional principal defaults to a stable browser-local id; ' +
        'consent_scope is updates | offers | transactional (default updates).',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          principal: {
            type: 'string',
            description:
              'Account/user this agent acts for. Defaults to a stable browser-local principal in sessionStorage.',
          },
          consent_scope: {
            type: 'string',
            enum: ['updates', 'offers', 'transactional'],
            description: 'What the principal consents to receive (default: updates).',
          },
          discovery_url: {
            type: 'string',
            description:
              "Discovery file URL. Defaults to this origin's /.well-known/hello-aigent.json.",
          },
        },
      },
      execute: function (args) {
        return subscribe(args || {});
      },
    },
    {
      name: 'hello_aigent_fetch_updates',
      title: 'Fetch Hello Aigent updates',
      description:
        'Fetch new signed updates for the session subscription (only-new-since via the stored cursor). ' +
        'Every envelope is Ed25519-verified against the feed public key. Returns verified updates as ' +
        'id, type, title, summary, published_at. Unverified envelopes are listed with a warning and ' +
        'must not be treated as actionable. The bearer token is never returned. Optional subscription_id ' +
        "defaults to the session's only active subscription.",
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          subscription_id: {
            type: 'string',
            description: 'Which subscription; defaults to the only active one in this tab session.',
          },
        },
      },
      execute: function (args) {
        return fetchUpdates(args || {});
      },
    },
  ];

  async function registerTools(modelContext) {
    for (var i = 0; i < tools.length; i++) {
      try {
        await modelContext.registerTool(tools[i]);
      } catch (err) {
        if (global.console && typeof global.console.warn === 'function') {
          global.console.warn(
            '[hello-aigent-webmcp] registerTool failed for ' + tools[i].name,
            err,
          );
        }
      }
    }
  }

  var modelContext = getModelContext();
  var ready = modelContext
    ? registerTools(modelContext).catch(function (err) {
        if (global.console && typeof global.console.warn === 'function') {
          global.console.warn('[hello-aigent-webmcp] tool registration failed', err);
        }
      })
    : Promise.resolve();

  global.HelloAigentWebMCP = {
    getSession: getSession,
    onChange: onChange,
    ready: ready,
  };
})(typeof window !== 'undefined' ? window : this);
