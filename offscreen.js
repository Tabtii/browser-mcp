// ═══════════════════════════════════════════════════════════
// BrowserMCP — Offscreen Document
// Connects TO the relay (relay.py) via WebSocket as a client
// Relay runs at ws://localhost:9274
// ═══════════════════════════════════════════════════════════

let ws = null;
let pairingSecret = globalThis.BROWSERMCP_PAIRING_SECRET || null;
// Use explicit IPv4 loopback. Some Chrome/offscreen contexts resolve
// localhost inconsistently (IPv6 ::1 vs 127.0.0.1), while relay.py
// binds to 127.0.0.1.
const RELAY_WS_URL = "ws://127.0.0.1:9274";
let generation = 0;
let reconnectAttempt = 0;
let reconnectTimer = null;
const encoder = new TextEncoder();
const MAX_MESSAGE_BYTES = 1024 * 1024;
function reconnectDelay(attempt) {
  const exponential = Math.min(30000, 500 * (2 ** attempt));
  return Math.round(exponential * (0.75 + Math.random() * 0.5));
}

function resetConnection() {
  generation++;
  clearTimeout(reconnectTimer);
  reconnectAttempt = 0;
  const old = ws;
  ws = null;
  if (old) {
    old.close();
    chrome.runtime.sendMessage({ type: "CLIENT_DISCONNECTED", clientId: "extension" });
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "START_MCP_SERVER") {
    const key = String(msg.pairingSecret || "").trim();
    if (!ws || key !== pairingSecret) {
      resetConnection();
      pairingSecret = key;
      connectToRelay(generation);
    }
  } else if (msg.type === "STOP_MCP_SERVER") {
    resetConnection();
    pairingSecret = null;
  } else return;
  sendResponse({ ok: true });
  return false;
});

// Offscreen documents cannot use chrome.storage. START or STOP supersedes this lookup.
if (pairingSecret) {
  connectToRelay(generation);
} else {
  chrome.runtime.sendMessage({ type: "GET_PAIRING_CONFIG" }, (config) => {
    if (chrome.runtime.lastError || generation !== 0) return;
    pairingSecret = String(config?.pairingSecret || "").trim();
    connectToRelay(generation);
  });
}

function connectToRelay(token) {
  if (token !== generation || ws) return;
  if (!pairingSecret) {
    chrome.runtime.sendMessage({ type: "PAIRING_REQUIRED" });
    return;
  }
  try {
    const socket = new WebSocket(RELAY_WS_URL, [`browsermcp.v1.${pairingSecret}`]);
    ws = socket;

    socket.onopen = () => {
      if (ws !== socket) return;
      console.log("[BrowserMCP] Connected to relay");
      reconnectAttempt = 0;
      chrome.runtime.sendMessage({ type: "CLIENT_CONNECTED", clientId: "extension" });
    };

    socket.onmessage = (event) => {
      if (ws !== socket) return;
      try {
        if (typeof event.data !== "string" || tooLarge(event.data)) {
          socket.close(4009, "message too large");
          return;
        }
        const msg = JSON.parse(event.data);
        // Forward MCP request to background script
        chrome.runtime.sendMessage({ type: "MCP_REQUEST", data: msg }, (response) => {
          const failed = chrome.runtime.lastError || !response;
          if (ws !== socket || socket.readyState !== WebSocket.OPEN || msg?.id === undefined) return;
          const data = failed ? null : JSON.stringify(response);
          const error = failed ? "Background reply missing" : "Response exceeds 1 MiB";
          socket.send(data && !tooLarge(data) ? data : JSON.stringify({
            jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: error }
          }));
        });
      } catch (e) {
        console.error("[BrowserMCP] Invalid relay message");
      }
    };

    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      chrome.runtime.sendMessage({ type: "CLIENT_DISCONNECTED", clientId: "extension" });
      chrome.runtime.sendMessage({ type: "GET_STATUS" }, (status) => {
        if (token !== generation || (!chrome.runtime.lastError && !status?.running)) return;
        reconnectTimer = setTimeout(() => connectToRelay(token), reconnectDelay(reconnectAttempt++));
      });
    };
  } catch (e) {
    console.error("[BrowserMCP] Connection failed");
    reconnectTimer = setTimeout(() => connectToRelay(token), reconnectDelay(reconnectAttempt++));
  }
}

function tooLarge(text) {
  // One UTF-16 code unit needs at most three UTF-8 bytes.
  return text.length > MAX_MESSAGE_BYTES ||
    (text.length * 3 > MAX_MESSAGE_BYTES && encoder.encode(text).length > MAX_MESSAGE_BYTES);
}
