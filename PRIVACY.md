# Privacy Policy

**Last updated: 2026-12-28**

See the [full privacy policy](https://tabtii.github.io/browser-mcp/privacy.html) for recording, tab access and storage details. Recordings can include typed text. Your connected client may forward results to other providers.

## What BrowserMCP collects

BrowserMCP does not send browsing history, page content, screenshots or form data to the publisher and has no analytics. Optional Pro licensing processes the license key and a random device-local license instance identifier as described below.

## What BrowserMCP does

BrowserMCP is a local-only bridge between AI agents (Claude, Cursor, Hermes) and your Chrome browser.

- **Tool calls** (navigate, click, type, screenshot) are processed locally
- **The Python relay** binds to `127.0.0.1:9274` — not accessible from the internet
- **Screenshots** are captured locally and sent to the MCP client you connected — not stored

## License validation

If you purchase BrowserMCP Pro:

- Your license key and LemonSqueezy instance identifier are sent to `api.lemonsqueezy.com` over HTTPS for activation, validation, and deactivation
- The license key, local validity cache, and LemonSqueezy instance identifier are stored in `chrome.storage.local`
- When Chrome Sync is enabled, only the license key is stored through Google's `chrome.storage.sync` so it can be recovered after reinstalling the extension; device instance identifiers are never synced
- No browsing data, page content, URLs, screenshots, or recording data is sent to Google Sync or LemonSqueezy

## Third-party services

| Service | When | Data sent |
|---------|------|-----------|
| LemonSqueezy License API | Pro activation, validation, or deactivation | License key and device-local instance identifier |
| Google Chrome Sync | Optional Pro-key recovery when Chrome Sync is enabled | License key only |

## Open source

BrowserMCP is open source (MIT). You can audit all code at [github.com/Tabtii/browser-mcp](https://github.com/Tabtii/browser-mcp).