# BrowserMCP 0.5.1

Use a trusted Model Context Protocol client to control Chrome through a paired Python relay. It can act in your signed-in tabs. Prefer a separate browser profile and review your client's data policies before connecting it.

## Setup

1. Install BrowserMCP from the [Chrome Web Store](https://chromewebstore.google.com/detail/fppnhdhmfjcdmgieahoajojhdkaeefdf). Get the **BrowserMCP-0.5.1-Relay.zip** asset from [this release](https://github.com/Tabtii/browser-mcp/releases/tag/v0.5.1) and extract it. For development, the release source also contains the extension. Do not start two extension copies or relays at once.
2. In the extracted directory, using Python 3.12 and a dedicated environment (macOS/Linux):

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python relay.py
```

Keep the relay running. If upgrading an existing installation, stop the old relay first. Its default credentials in `~/.browsermcp` can be reused. The Chrome update alone does not update the relay.

3. Pair once per profile. Open the extension popup, right-click inside it and choose **Inspect**. Only in the extension popup's own console, not in a website, run the following command after replacing the placeholder with your local pairing secret:

```js
await chrome.runtime.sendMessage({type: "SET_PAIRING_SECRET", secret: "<contents of ~/.browsermcp/pairing-secret>"})
```

Never share the secret, session token, or screenshots of them. Stop and start BrowserMCP from the popup after pairing. Check `http://127.0.0.1:9275/health` for `extensionConnected: true`.

4. Configure your MCP client to launch the **stdio wrapper**, not another relay. Replace both paths with absolute paths on your computer.

```json
{"mcpServers":{"browser-mcp":{"command":"/path/to/.venv/bin/python","args":["/path/to/mcp-wrapper/browsermcp_server.py"]}}}
```

## Connection and privacy

The wrapper uses the session token to contact the local HTTP endpoint (9275). The extension connects to the local WebSocket (9274). Only one extension can pair at a time. After a disconnect, verify the outcome before repeating any action. `evaluate` is disabled and not advertised by default.

Recordings can include typed input. Never record sensitive information. Browser actions and results go to your connected client, which may use external services. Optional Pro activation, validation and deactivation contact LemonSqueezy. Chrome Sync can restore the optional Pro key. See the [privacy policy](https://tabtii.github.io/browser-mcp/privacy.html).

## Tools

Use `tools/list` for the tools available in your installation. Examples:

### Core Tools (Free)
| Tool | Description |
|---|---|
| `navigate` | Navigate to a URL |
| `screenshot` | Capture visible tab |
| `get_dom` | Extract simplified accessibility tree |
| `click` | Click element by CSS selector |
| `type_text` | Type text into a form field |
| `extract_text` | Get text content from page/selector |
| `scroll` | Scroll up/down |
| `get_tabs` | List all open tabs |
| `switch_tab` | Activate a specific tab |
| `close_tab` | Close a tab |
| `get_page_info` | Get title, URL, viewport size |
| `fill_form` | Fill multiple form fields at once |
| `wait` | Wait N milliseconds |
| `press_key` | Simulate keyboard input |
| `get_links` | Extract all links from the page |

### Advanced Tools (Free)
| Tool | Description |
|---|---|
| `start_recording` | Record browser actions |
| `stop_recording` | Stop recording & return JSON |
| `playback` | Replay recorded actions |
| `detect_forms` | Auto-detect all forms with fields |
| `auto_fill_form` | AI-fill a form with smart values |
| `create_tab` | Open a new tab with optional URL |
| `batch_execute` | Run multiple tool calls in sequence |
| `get_console_logs` | Capture console logs (errors, warnings) |
| `get_network_requests` | Capture network requests (URL, method, status) |

### Pro Tools
| Tool | Description |
|---|---|
| `highlight` | Visual element highlighting (red outline) |
| `wait_for_element` | Auto-wait for element to appear |
| `get_interactive_elements` | List all interactive elements with IDs |
| `click_by_id` | Click element by assigned ID |
| `type_by_id` | Type text into element by assigned ID |
| `click_text` | Click element by visible text |
| `hover` | Hover over an element |
| `drag_and_drop` | Drag element A onto element B |
| `handle_dialog` | Accept/dismiss alert/confirm/prompt dialogs |
| `get_markdown` | Export page content as structured Markdown |

## License

MIT. [Report an issue](https://github.com/Tabtii/browser-mcp/issues).
