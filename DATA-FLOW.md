# BrowserMCP 0.5.1 data flow

The MCP client starts the stdio wrapper. The wrapper sends authenticated HTTP requests to 127.0.0.1:9275. The relay forwards calls over a paired WebSocket on 127.0.0.1:9274 to the offscreen document, which asks the service worker to execute the tool. Results go back to the client. Never expose the relay on a network or share its local credentials.

The client may use external providers. Recording can include sensitive text. Optional license operations use LemonSqueezy over HTTPS, and Chrome Sync can restore the optional license key. See [privacy.html](https://tabtii.github.io/browser-mcp/privacy.html) for data access, storage and transmission.
