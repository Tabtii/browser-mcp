# Security Policy

## Version 0.5 controls

- Loopback-only HTTP/WebSocket binding; strict Host and WebSocket Origin checks.
- Bearer session authentication for `/mcp` and `/license`; `/license` never returns a key.
- Independent WebSocket pairing secret, constant-time validation, and transport in `Sec-WebSocket-Protocol` rather than URL/query parameters. Pairing/session files are chmod 0600.
- 1 MiB payload ceilings, one extension connection, heartbeat timeouts, and threaded HTTP.
- No permissive CORS, CAPTCHA solving, bypass, or challenge-token collection.
- `evaluate` is disabled by default; human gates fail closed for mutations.
- Structured errors and recursive secret redaction.

## Reporting a vulnerability

If you discover a security vulnerability in BrowserMCP, please report it responsibly:

1. **Do not** open a public GitHub issue
2. Email: torbi95@gmail.com
3. Include: description, steps to reproduce, potential impact

You will receive a response within 48 hours.

## Security considerations

### Extension permissions

BrowserMCP requests these Chrome permissions:

| Permission | Why |
|-----------|-----|
| `activeTab` | Access current tab for tool calls |
| `tabs` | List, switch, open, close tabs |
| `scripting` | Inject content scripts for element interaction |
| `storage` | Store license key and settings |
| `debugger` | Full-page screenshot capture |
| `offscreen` | Offscreen document for the local WebSocket |
| `windows` | Focus Chrome window before screenshot |

### Data flow

- **Tool calls** flow: MCP Client → Python Relay (localhost:9274) → Chrome Extension → Active Tab
- **Browser tool-call data stays on your machine** — the relay binds to `127.0.0.1` by default
- **License validation** contacts `api.lemonsqueezy.com` (HTTPS) — only the license key and random extension instance identifier are sent
- **No telemetry, no analytics, no tracking**

### License key storage

- Stored in `chrome.storage.local`; when Chrome Sync is enabled, only the license key is also stored in `chrome.storage.sync` for recovery after reinstall
- The LemonSqueezy instance name/ID and cached validity remain device-local and are never synced; LemonSqueezy response metadata is not retained
- Never logged to console or exposed through the relay status API
- Only used for LemonSqueezy license operations and optional recovery through Chrome Sync