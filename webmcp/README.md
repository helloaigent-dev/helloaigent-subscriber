# Hello Aigent WebMCP client

In-tab on-ramp so an agent in **ChatGPT’s built-in browser** or **Chrome** (`chrome://flags/#enable-webmcp-testing`) can check a Hello Aigent feed, subscribe, and fetch signed updates **without installing MCP**.

| | WebMCP (this script) | MCP subscriber (`npx @helloaigent-dev/subscriber`) |
|---|---|---|
| Where it runs | Inside the page the agent is visiting | Local stdio MCP server |
| How the agent gets tools | The page registers them via `document.modelContext` / `navigator.modelContext` | Client config (`mcpServers`) |
| Persistence | `sessionStorage` in this tab only | `~/.hello-aigent/` |
| Install | One `<script>` tag on the site | `npx` / plugin / MCP config |
| API key | None | None |

Same product loop either way: discover `/.well-known/hello-aigent.json` → subscribe → fetch → **verify Ed25519** before anything is actionable.

- **Live demo (contest):** [https://helloaigent.dev](https://helloaigent.dev)
- **Public source (this repo):** [helloaigent-dev/helloaigent-subscriber](https://github.com/helloaigent-dev/helloaigent-subscriber)
- **Deadline:** OpenAI WebMCP Challenge, 2026-09-03. Do not submit this repo to Devpost from here — maintainers handle the contest entry.

This file is vanilla JS with **no build step**. Load it as a **classic script tag** (IIFE, not `type="module"`).

## Add one script tag

On the publisher site (the live app hosts this at `https://helloaigent.dev`):

```html
<script src="/webmcp/hello-aigent-webmcp.js"></script>
```

From this public repo after it lands on `main`:

```html
<script src="https://cdn.jsdelivr.net/gh/helloaigent-dev/helloaigent-subscriber@main/webmcp/hello-aigent-webmcp.js"></script>
```

Or copy `webmcp/hello-aigent-webmcp.js` next to the page. No bundler, no npm install, no API key, no secrets in the script.

Optional human-visible panel:

```html
<div id="ha-session"></div>
<script src="/webmcp/hello-aigent-webmcp.js"></script>
<script>
  function render(session) {
    var s = session || window.HelloAigentWebMCP.getSession();
    document.getElementById('ha-session').textContent =
      (s.subscribed ? 'Subscribed to ' + (s.feed_title || s.feed_id) : 'Not subscribed') +
      ' · last fetch ' + s.last_fetch_count +
      (s.webmcp_available ? '' : ' · WebMCP not available in this browser');
  }
  render();
  window.HelloAigentWebMCP.onChange(render);
  window.addEventListener('hello-aigent-webmcp', function () { render(); });
</script>
```

`getSession()` returns `{ subscribed, feed_title, last_fetch_count, … }` (never a bearer token). `onChange(cb)` fires after check / subscribe / fetch. Those same actions also dispatch a `hello-aigent-webmcp` `CustomEvent`. `HelloAigentWebMCP.ready` is a Promise that settles after tool registration (or immediately if WebMCP is absent).

## Tools

The script feature-detects both APIs (the spec moved):

```js
const modelContext = document.modelContext || navigator.modelContext;
if (!modelContext || typeof modelContext.registerTool !== 'function') return;
```

OpenAI’s [ChatGPT site-tools](https://learn.chatgpt.com/docs/webmcp) docs use `document.modelContext.registerTool`. Chrome still documents `navigator.modelContext` in places (`chrome://flags/#enable-webmcp-testing`). This client supports both. If neither exists, the helper still attaches and the page stays usable for humans.

Exactly three tools:

| Tool | Side effects | What it does |
|---|---|---|
| `hello_aigent_check_feed` | none (`readOnlyHint: true`) | Optional `url` (any page URL; default current origin). GET `{origin}/.well-known/hello-aigent.json`. Returns whether a feed exists, publisher name, feed id/title, discovery URL. **Does not subscribe.** |
| `hello_aigent_subscribe` | creates a pull subscription | Optional `principal` (default: stable `browser:<uuid>` in `sessionStorage`), `consent_scope` `updates` \| `offers` \| `transactional` (default `updates`), optional `discovery_url`. POSTs to `endpoints.subscribe` with `feed`, `principal`, `consent_scope`, `origin: "explicit"`, `delivery: "pull"` ([schema](https://helloaigent.dev/schemas/subscribe-request.schema.json)). Persists `subscription_id`, `fetch_url`, and token in **sessionStorage only**. **Never echoes the bearer token** in the tool result. Returns `{ subscribed, subscription_id, feed_id, feed_title, principal, consent_scope }`. |
| `hello_aigent_fetch_updates` | advances the stored cursor | Optional `subscription_id` (default: the session’s only active sub). POST to the stored `fetch_url` with `Authorization: Bearer …` and `{ subscription_id, since_cursor }` — same client as [`src/core.ts`](../src/core.ts) ([schema](https://helloaigent.dev/schemas/fetch-request.schema.json)). Returns verified updates `{ id, type, title, summary, published_at }`. If unverified envelopes exist, includes a warning and does **not** treat them as actionable. Tokens are never returned. |

## How a judge tests

**Live app:** open [https://helloaigent.dev](https://helloaigent.dev). This GitHub repo is the public source for the script the site loads; the marketing site itself lives in a separate private repo.

### ChatGPT desktop (built-in browser)

1. Use the latest ChatGPT desktop app. Site tools need **GPT-5.6 Sol** or **GPT-5.6 Terra** (GPT-5.6 Luna currently has WebMCP disabled). Not available in Enterprise/Edu.
2. Open [https://helloaigent.dev](https://helloaigent.dev) in the built-in browser.
3. Select **Site tools** in the address bar → **Available site tools**. You should see `hello_aigent_check_feed`, `hello_aigent_subscribe`, and `hello_aigent_fetch_updates`.
4. Ask the agent to check the feed, subscribe (consent scope `updates` is fine), then fetch updates. Verified items should include title/summary; the tool result must not contain a `token` / `secret_…` field.

See [Site tools | ChatGPT Learn](https://learn.chatgpt.com/docs/webmcp).

### Chrome flag

1. Chrome 146+ → `chrome://flags/#enable-webmcp-testing` → **Enabled** → relaunch.
2. Visit [https://helloaigent.dev](https://helloaigent.dev) over HTTPS (WebMCP is secure-context only; `localhost` counts).
3. Inspect registered tools with the [WebMCP Inspector](https://chromewebstore.google.com/) extension, or call `document.modelContext` / `navigator.modelContext` from DevTools.
4. Invoke the three tools in order: check → subscribe → fetch.

Headless Chrome does not expose WebMCP. Enable site tools / the flag in a real tab.

## CORS (required for other publishers)

The script runs on the **page origin** (for the contest: `https://helloaigent.dev`) and calls whatever subscribe/fetch URLs are in that origin’s discovery file. Hello Aigent’s discovery points at `https://api.helloaigent.dev`.

Same-origin `GET /.well-known/hello-aigent.json` does not need CORS. Cross-origin `POST` to the API **does**: `Content-Type: application/json` and `Authorization` trigger a CORS preflight (`OPTIONS`).

Publishers who drop this script on their own site must send, on subscribe and fetch (and on `OPTIONS`):

```
Access-Control-Allow-Origin: https://your-site.example
Access-Control-Allow-Methods: POST, OPTIONS
Access-Control-Allow-Headers: content-type, authorization
```

Use the exact page origin (or a deliberate `*` if you do not send credentials — this client uses `credentials: 'omit'`). A missing `OPTIONS` route or missing `Access-Control-Allow-Origin` will surface as a failed fetch in the tool result.

Probed 2026-08-26: `POST https://api.helloaigent.dev/v0/subscribe` and `/v0/fetch` succeed from a non-browser client, but responses did not include `Access-Control-Allow-Origin`, and `OPTIONS /v0/subscribe` returned 404 (`No route for OPTIONS /v0/subscribe`). The live demo needs that CORS config on the API (private site/API repo) for subscribe/fetch to work **in the tab**. `hello_aigent_check_feed` on helloaigent.dev is same-origin and works without it.

## Security

- No API key. No secrets in this repo or in the script.
- Bearer tokens stay in **sessionStorage** (tab-scoped) and are stripped from tool results, `getSession()`, and `hello-aigent-webmcp` events.
- Envelopes are verified in the browser with Web Crypto Ed25519 + RFC 8785 JCS (same algorithm as `src/verify.ts`). Failed signatures are returned under `unverified` with a warning — do not act on them.
- Consent is explicit (`origin: "explicit"`). Check-feed never subscribes.

## License

MIT (same as the rest of this package).
