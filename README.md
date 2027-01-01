# RouterPlus Pass Usage for OpenChamber

Shows how much of your RouterPlus Pass allowance is left as a usage provider next to OpenChamber's built-in providers, and bundles the OpenCode provider plugin for RouterPlus. OpenChamber draws the usage card itself on **Settings → Usage**, where the provider is listed as **RouterPlus Pass**, and can also show it in the header, Work Status, the phone and the desktop tray.

There is no rail panel and no panel block: the extension is a service-only usage provider plus an embedded OpenCode plugin (`routerplus-opencode-plugin/`).

## What it reads

The local service reads the same quota source RouterPlus provides for T3 Code (`GET https://api.routerplus.com/v1/usage/t3code`) with the API key OpenCode holds:

| OpenChamber row | RouterPlus window id | Notes |
| --- | --- | --- |
| Monthly | `pass` | The month's RouterPlus Pass allowance as `usedPercent`, with its `resetsAt` renewal time. |
| First day limit | `pass-first-day` | The part of a new pass that is open in its first 24 hours, shown only while its reset time is still in the future. |
| Key Limit | `key-limit` | The key's own spend limit. |
| Key monthly cap | `key-monthly-cap` | The key's monthly spend cap. Pass-paid requests do not count toward it. |
| Org Monthly Cap | `org-monthly-cap` | The organization's monthly spend cap. |
| Credit | `credit` | Prepaid credit as `usedPercent`. |

Unknown window ids are kept as snake_case rows, so new limits RouterPlus adds still show up. A key that uses only BYOK connections reports no windows and gets an explanatory error instead of an empty card. RouterPlus rate limits and guardrail budgets are not part of this endpoint and are not shown.

## Requirements

- OpenChamber **2.7.1 or newer**.
- A RouterPlus API key. For RouterPlus Pass, use an eligible organization key: RouterPlus says credit-only keys and keys with a routing policy use prepaid credit instead of the Pass.

## Install

1. In OpenChamber, open **Settings → Extensions**.
2. Add the extension from this repository, a local folder, or a `.zip`:

   ```text
   https://github.com/kydorn/routerplus-openchamber-extension
   ```
3. Approve both requested grants: the local usage service (the dialog lists the `routerplus-pass` provider whose credential it may read) and the embedded OpenCode plugin.
4. Open **Settings → Usage**, pick **RouterPlus Pass**, and tick **Show in Work Status** if you want it in the header too.
5. In **Settings → Providers**, connect **RouterPlus Pass** with your RouterPlus API key (or run `/connect` in OpenCode, choose **Other**, enter `routerplus-pass` and paste the key). Then pick the model `routerplus-pass/deepseek/deepseek-v4.1-flash-1214`.

The embedded plugin registers the OpenCode provider **`routerplus-pass`** with only `deepseek/deepseek-v4.1-flash-1214` (DeepSeek V4.1 Flash 1214). The non-pass `routerplus` provider is left alone, so both services can be configured side by side. If a manual `routerplus-pass` provider block is still in `opencode.jsonc`, remove it so only the plugin's provider remains and the key lives in one place.

The OpenChamber-managed OpenCode loads the plugin automatically; in `restart` or `none` delivery modes use **Add to global config** on the extension's page.

## How the key reaches both surfaces

There is no second sign-in file to manage. Connect the key once for the `routerplus-pass` provider in OpenCode; the embedded plugin registers the provider's API key method and applies the active key to every model request (a configured `apiKey` on the provider still works as a fallback). The usage service receives the same active credential from OpenChamber on each refresh and sends it as a bearer to RouterPlus. Switching the key in Settings → Providers updates both the model requests and the usage card.

## Where the numbers come from

The local service on `127.0.0.1` makes one read-only request to RouterPlus:

```text
OpenChamber ──▶ local service (127.0.0.1) ──▶ api.routerplus.com/v1/usage/t3code
```

Each request gives up after 10 seconds. Nothing is written upstream.

## Privacy

- The API key stays in OpenCode's credential store and is read by the local service and embedded plugin on your machine; it never reaches OpenChamber's page.
- The service listens on `127.0.0.1` only and refuses requests without the bearer token OpenChamber gives it.
- Your usage numbers never leave your machine.

## Embedded OpenCode plugin

`routerplus-opencode-plugin/index.js` is the OpenCode 2 provider for RouterPlus Pass. It registers:

- integration `routerplus-pass` with an API key sign-in method,
- provider `routerplus-pass` named **RouterPlus Pass** (package `aisdk:@ai-sdk/openai-compatible@2.0.41`, base URL `https://api.routerplus.com/v1`),
- the single model `deepseek/deepseek-v4.1-flash-1214` named **DeepSeek V4.1 Flash 1214**: text and image input, context 1,048,576 and output 393,216 tokens, thinking levels `none`, `low`, `high`, `max`, and the peak Pass price ($0.30 input, $0.006 cached input, $1.20 output per 1M tokens).

`routerplus.svg` is a monochrome `currentColor` version of the Router+ favicon from `https://app.routerplus.com/favicon.svg`, used as the extension icon and the provider logo for `routerplus-pass`.

## Development

The service is plain ESM in `service/main.js`, shipped ready to run; there is no build step.

```sh
bun install
bun test        # mapping, HTTP service, plugin registration and manifest checks
bun run check   # OpenChamber's guest checker
```

`ROUTERPLUS_API_BASE` overrides the API base for local testing.
