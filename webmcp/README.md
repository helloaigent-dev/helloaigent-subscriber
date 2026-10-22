# Hello Aigent WebMCP client

In-tab on-ramp so an agent in **ChatGPT’s built-in browser** or **Chrome** (`chrome://flags/#enable-webmcp-testing`) can check a Hello Aigent feed, subscribe, and fetch signed updates **without installing MCP**.

This directory is the **public source of truth** for the script (released to [helloaigent-dev/helloaigent-subscriber](https://github.com/helloaigent-dev/helloaigent-subscriber)). helloaigent.dev vendors a copy so production does not wait on a CDN.

Load it as a **classic script tag** (IIFE, not `type="module"`):

```html
<script src="/webmcp/hello-aigent-webmcp.js"></script>
```

## Tools

| Tool                         | What it does                                                                                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hello_aigent_check_feed`    | Read-only `GET /.well-known/hello-aigent.json`                                                                                                            |
| `hello_aigent_subscribe`     | `POST` subscribe (`feed`, `principal`, `consent_scope`; `origin: explicit`, `delivery: pull`). Token is stored in `sessionStorage` and **never** returned |
| `hello_aigent_fetch_updates` | Fetch via the stored cursor/token; return **verified** updates as actionable; warn on unverified                                                          |

`window.HelloAigentWebMCP` exposes `getSession()`, `onChange(cb)`, and `ready`. `getSession()` never includes a bearer token.

## Same-origin proxy on helloaigent.dev

`POST https://api.helloaigent.dev/v0/subscribe` (and fetch) has **no CORS** — `OPTIONS /v0/subscribe` is 404. Same-origin `GET /.well-known/hello-aigent.json` already works.

On `https://helloaigent.dev` and `https://www.helloaigent.dev` the script rewrites those POSTs to:

- `POST /webmcp/subscribe` → Worker `POST /v0/subscribe`
- `POST /webmcp/fetch` → Worker `POST /v0/fetch` (forwards `Authorization`)

Cloudflare Pages Functions in `site/functions/webmcp/` implement that proxy. Auth is not loosened. Other publishers still call discovery URLs directly and must send CORS.

On `localhost` and `127.0.0.1`, discovery URLs are used directly by default. When running the Hello Aigent site with its local Pages Functions proxy, explicitly opt in on the classic script tag:

```html
<script src="/webmcp/hello-aigent-webmcp.js" data-hello-aigent-proxy="same-origin"></script>
```

The owned site's Agent session component includes this attribute. It enables the proxy only on those two loopback hosts; it does not enable proxying on other publishers' hosts. An Astro-only development server does not provide Pages Functions.

## How to test (ChatGPT desktop)

1. Open https://helloaigent.dev in ChatGPT’s built-in browser.
2. Confirm **Site tools** in the address bar lists the three `hello_aigent_*` tools.
3. Chat: **Does this site have a Hello Aigent feed? Subscribe me and fetch updates.**
4. The on-page **Agent session** panel should show WebMCP on, the feed title, and a last-fetch summary.

Do not submit this to Devpost.
