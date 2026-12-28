// ═══════════════════════════════════════════════════════════
// BrowserMCP — Background Service Worker
// Zero-setup MCP server running inside the extension
// AI agents connect via WebSocket to localhost:9275
// ═══════════════════════════════════════════════════════════

import { detectPageState, semanticSnapshot, redact, HumanizerController, HumanizerError, documentIdentity, LicenseStore, OperationQueue, licenseDeactivationGuard, licenseMutationGuard, licenseActivationOutcome, licenseDeactivationOutcome, isAmbiguousLicenseHttpStatus } from "./lib/browsermcp.js";

const MCP_PORT = 9275;
const MCP_VERSION = "0.5.1";
const humanRequests = new Map();
let humanizer = new HumanizerController();
const humanizerReady = chrome.storage.local.get(["humanizerMode", "humanizerSeed", "humanizerTestMode", "stopOnCaptcha", "domainRatePerMinute"]).then(config => {
  humanizer = new HumanizerController({ mode: config.humanizerMode || "balanced", seed: config.humanizerSeed || 1, testMode: Boolean(config.humanizerTestMode), stopOnCaptcha: config.stopOnCaptcha !== false, ratePerMinute: config.domainRatePerMinute || 30 });
});
let wsServer = null;
let wsClients = new Set();
let isRunning = false;
let connectedAgent = null;

// ─── Pro License System (LemonSqueezy) ───
// Pro tools require a valid LemonSqueezy license key.
// Validation flow:
//   1. User pastes key in popup
//   2. We POST to https://api.lemonsqueezy.com/v1/licenses/validate
//   3. LemonSqueezy returns { valid, license_key, instance, meta, ... }
//   4. We also call /activate to bind this device instance (max 1 per key)
//   5. Cache: we trust a known-good key for 7 days before revalidating
// Docs: https://docs.lemonsqueezy.com/api/licenses
const MUTATING_TOOLS = new Set(["navigate","click","type_text","scroll","fill_form","press_key","playback","auto_fill_form","click_by_id","type_by_id","click_text","drag_and_drop","handle_dialog"]);
const PRO_TOOLS = new Set([
  "highlight", "wait_for_element", "get_interactive_elements",
  "click_by_id", "type_by_id", "click_text", "hover",
  "drag_and_drop", "handle_dialog", "get_markdown"
]);

const LEMONSQUEEZY_API = "https://api.lemonsqueezy.com/v1/licenses";
const LICENSE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const licenseStore = new LicenseStore({
  local: chrome.storage.local,
  sync: chrome.storage.sync,
  createId: () => crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2),
});

let proLicenseKey = null;
let proLicenseValid = false;
let proLicenseLastValidated = 0;
let proLicenseInstanceName = null;
let proLicenseInstanceId = null;
let proLicenseLegacyActivation = false;
let proLicensePendingOperation = null;
let licenseLoadPromise = null;
const licenseOperations = new OperationQueue();

function applyLicenseState(state) {
  proLicenseKey = state.key || null;
  proLicenseValid = Boolean(state.valid);
  proLicenseLastValidated = state.validatedAt || 0;
  proLicenseInstanceName = state.instanceName || null;
  proLicenseInstanceId = state.instanceId || null;
  proLicenseLegacyActivation = Boolean(state.legacyActivation);
  proLicensePendingOperation = state.pendingOperation || null;
}

function initLicenseLoad() {
  if (licenseLoadPromise) return licenseLoadPromise;
  licenseLoadPromise = (async () => {
    const state = await licenseStore.load();
    applyLicenseState(state);
    if (!state.key || state.pendingOperation) {
      if (state.pendingOperation) console.warn(`[BrowserMCP] Interrupted license ${state.pendingOperation.type} requires manual recovery.`);
      return;
    }
    const stale = !state.valid || Date.now() - state.validatedAt > LICENSE_CACHE_TTL_MS;
    if (!stale) {
      console.log("[BrowserMCP] Pro license restored from local cache.");
      return;
    }
    try {
      const validation = await validateLicenseOnline(state.key, state.instanceId);
      const updated = await licenseStore.saveValidation({
        valid: validation.valid,
        instanceId: validation.instanceId || state.instanceId,
      });
      applyLicenseState(updated);
      console.log(`[BrowserMCP] Synced license revalidated: ${validation.valid ? "Pro ✓" : "Invalid/expired"}`);
    } catch (error) {
      // Keep an existing known-good local cache during transient outages. A
      // sync-only restore has valid=false and therefore remains locked offline.
      console.warn(`[BrowserMCP] License revalidation unavailable: ${error.message}`);
    }
  })();
  return licenseLoadPromise;
}

initLicenseLoad();

class LicenseRequestError extends Error {
  constructor(message, { ambiguous = false } = {}) {
    super(message);
    this.name = "LicenseRequestError";
    this.ambiguous = ambiguous;
  }
}

async function licenseRequest(path, payload) {
  let res;
  try {
    res = await fetch(`${LEMONSQUEEZY_API}/${path}`, {
      method: "POST",
      headers: { "Accept": "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    throw new LicenseRequestError(error.message || "Netzwerkfehler", { ambiguous: true });
  }
  let json;
  try {
    json = await res.json();
  } catch (error) {
    throw new LicenseRequestError("Ungültige Antwort vom Lizenzserver", {
      ambiguous: res.ok || isAmbiguousLicenseHttpStatus(res.status),
    });
  }
  if (!res.ok) {
    const message = json.errors?.[0]?.detail || json.error || json.message || `LemonSqueezy HTTP ${res.status}`;
    throw new LicenseRequestError(message, { ambiguous: isAmbiguousLicenseHttpStatus(res.status) });
  }
  return json;
}

async function validateLicenseOnline(key, instanceId = null) {
  const json = await licenseRequest("validate", {
    license_key: key,
    ...(instanceId ? { instance_id: instanceId } : {}),
  });
  const status = json.license_key?.status;
  const statusOk = !status || ["active", "inactive", "trial"].includes(status);
  return {
    valid: Boolean(json.valid) && statusOk,
    meta: json.meta || null,
    instanceId: json.instance?.id || instanceId || null,
  };
}

async function activateLicenseOnline(key, instanceName) {
  return licenseRequest("activate", { license_key: key, instance_name: instanceName });
}

async function deactivateLicenseOnline(key, instanceId) {
  if (!key || !instanceId) return;
  const json = await licenseRequest("deactivate", { license_key: key, instance_id: instanceId });
  const outcome = licenseDeactivationOutcome(json);
  if (!outcome.ok) {
    throw new LicenseRequestError(
      json.error || (outcome.keepPending ? "Unvollständige Antwort des Lizenzservers" : "Aktivierung konnte nicht freigegeben werden."),
      { ambiguous: outcome.keepPending },
    );
  }
}

async function isProEnabled() {
  await initLicenseLoad();
  return proLicenseValid;
}

async function activateLicense(key) {
  key = (key || "").trim();
  if (!key) return { ok: false, error: "Bitte Lizenzschlüssel eingeben." };
  if (key.length < 16) {
    return { ok: false, error: "Schlüssel sieht zu kurz aus. Format: 32-stelliger Code, Gruppen mit Bindestrichen." };
  }
  try {
    await initLicenseLoad();
    const mutationGuard = licenseMutationGuard({
      pendingOperation: proLicensePendingOperation,
      currentKey: proLicenseKey,
      newKey: key,
      currentValid: proLicenseValid,
      currentInstanceId: proLicenseInstanceId,
      legacyActivation: proLicenseLegacyActivation,
    });
    if (!mutationGuard.ok) {
      const error = mutationGuard.code === "LICENSE_SWITCH_REQUIRES_DEACTIVATION"
        ? "Die aktuelle Pro-Lizenz muss zuerst deaktiviert werden, bevor ein anderer Schlüssel aktiviert werden kann."
        : "Eine frühere Lizenzoperation wurde möglicherweise unterbrochen. Bitte Aktivierungen im LemonSqueezy-Dashboard prüfen oder den Support kontaktieren; es wurde keine neue Aktivierung gestartet.";
      return { ok: false, code: mutationGuard.code, error };
    }

    if (proLicenseKey === key && proLicenseInstanceId) {
      const existing = await validateLicenseOnline(key, proLicenseInstanceId);
      if (existing.valid) {
        const restored = await licenseStore.saveActivation({ key, instanceId: existing.instanceId, valid: true });
        applyLicenseState(restored);
        return { ok: true, error: null, restored: true };
      }
    }

    const validation = await validateLicenseOnline(key);
    if (!validation.valid) return { ok: false, error: "Ungültiger oder widerrufener Lizenzschlüssel." };

    await licenseStore.beginOperation({
      type: "activate",
      key,
      operationId: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
    });
    applyLicenseState(licenseStore.state);
    const activation = await activateLicenseOnline(key, proLicenseInstanceName);
    const outcome = licenseActivationOutcome(activation, validation.instanceId);
    if (!outcome.ok && !outcome.keepPending) {
      await licenseStore.clearOperation();
      applyLicenseState(licenseStore.state);
      return { ok: false, code: outcome.code, error: activation.error || "Aktivierung fehlgeschlagen." };
    }
    if (!outcome.ok) {
      return {
        ok: false,
        code: outcome.code,
        error: "Der Lizenzserver bestätigte die Aktivierung ohne verwaltbare Instanz-ID. Es wird keine weitere Aktivierung versucht; bitte den Support kontaktieren.",
      };
    }
    let saved;
    try {
      saved = await licenseStore.saveActivation({ key, instanceId: outcome.instanceId, valid: true });
    } catch (error) {
      error.ambiguous = true;
      throw error;
    }
    applyLicenseState(saved);
    return { ok: true, error: null };
  } catch (error) {
    if (proLicensePendingOperation && !error.ambiguous) {
      await licenseStore.clearOperation();
      applyLicenseState(licenseStore.state);
    }
    const recovery = error.ambiguous
      ? " Der Ausgang ist unklar; aus Sicherheitsgründen sind weitere Lizenzoperationen bis zur Prüfung im LemonSqueezy-Dashboard gesperrt."
      : "";
    return { ok: false, error: `Validierung fehlgeschlagen: ${error.message}.${recovery}` };
  }
}

async function deactivateLicense() {
  await initLicenseLoad();
  const mutationGuard = licenseMutationGuard({
    pendingOperation: proLicensePendingOperation,
    currentKey: proLicenseKey,
    newKey: proLicenseKey,
    currentValid: proLicenseValid,
    currentInstanceId: proLicenseInstanceId,
    legacyActivation: proLicenseLegacyActivation,
  });
  if (!mutationGuard.ok) {
    return {
      ok: false,
      code: mutationGuard.code,
      error: "Eine frühere Lizenzoperation wurde möglicherweise unterbrochen. Bitte Aktivierungen im LemonSqueezy-Dashboard prüfen oder den Support kontaktieren.",
    };
  }
  const guard = licenseDeactivationGuard({
    key: proLicenseKey,
    instanceId: proLicenseInstanceId,
    legacyActivation: proLicenseLegacyActivation,
  });
  if (!guard.ok) {
    const legacyHint = guard.legacy
      ? "Diese v0.4-Lizenz besitzt noch keine gespeicherte Aktivierungs-ID. Bitte den alten Slot einmal im LemonSqueezy-Dashboard freigeben oder den Support kontaktieren. Der lokale Pro-Zugang wurde nicht gelöscht."
      : "Für diese Lizenz ist keine lokale Aktivierungs-ID vorhanden. Der lokale Pro-Zugang wurde nicht gelöscht.";
    return { ok: false, error: legacyHint, code: "LICENSE_INSTANCE_ID_MISSING" };
  }
  try {
    await licenseStore.beginOperation({
      type: "deactivate",
      key: proLicenseKey,
      operationId: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
    });
    applyLicenseState(licenseStore.state);
    await deactivateLicenseOnline(proLicenseKey, proLicenseInstanceId);
    try {
      await licenseStore.clear();
    } catch (error) {
      error.ambiguous = true;
      throw error;
    }
    applyLicenseState({});
    licenseLoadPromise = null;
    return { ok: true };
  } catch (error) {
    if (proLicensePendingOperation && !error.ambiguous) {
      await licenseStore.clearOperation();
      applyLicenseState(licenseStore.state);
    }
    const recovery = error.ambiguous
      ? " Der Ausgang ist unklar; weitere Lizenzoperationen bleiben bis zur Prüfung im LemonSqueezy-Dashboard gesperrt."
      : "";
    return { ok: false, error: `Deaktivierung fehlgeschlagen: ${error.message}.${recovery}` };
  }
}

// License keys are now generated and managed by LemonSqueezy.
// (The old offline SHA-256 keygen has been removed — it was insecure since
//  the secret was checked into the public repo. See tools/lemonsqueezy-setup.md
//  for the server-side license flow.)

// ─── MCP Tool Definitions ───
const MCP_TOOLS = [
  {
    name: "navigate",
    description: "Navigate the active tab to a URL",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] }
  },
  {
    name: "screenshot",
    description: "Take a screenshot of the active tab",
    inputSchema: { type: "object", properties: { fullPage: { type: "boolean", default: false } } }
  },
  {
    name: "get_dom",
    description: "Extract the DOM structure of the active tab as text (simplified accessibility tree)",
    inputSchema: { type: "object", properties: { selector: { type: "string", default: "body" } } }
  },
  {
    name: "click",
    description: "Click an element by CSS selector",
    inputSchema: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] }
  },
  {
    name: "type_text",
    description: "Type text into an input field identified by CSS selector",
    inputSchema: { type: "object", properties: { selector: { type: "string" }, text: { type: "string" } }, required: ["selector", "text"] }
  },
  {
    name: "extract_text",
    description: "Extract text content from the active tab, optionally from a specific selector",
    inputSchema: { type: "object", properties: { selector: { type: "string", default: "body" } } }
  },
  {
    name: "scroll",
    description: "Scroll the page by a given amount",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["up", "down"], default: "down" }, amount: { type: "number", default: 500 } } }
  },
  {
    name: "get_tabs",
    description: "List all open tabs with their IDs, titles, and URLs",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "switch_tab",
    description: "Switch to a specific tab by its ID",
    inputSchema: { type: "object", properties: { tabId: { type: "number" } }, required: ["tabId"] }
  },
  {
    name: "close_tab",
    description: "Close a tab by its ID",
    inputSchema: { type: "object", properties: { tabId: { type: "number" } }, required: ["tabId"] }
  },
  {
    name: "evaluate",
    description: "Run JavaScript in the active tab and return the result",
    inputSchema: { type: "object", properties: { script: { type: "string" } }, required: ["script"] }
  },
  {
    name: "get_page_info",
    description: "Get metadata about the current page (title, URL, viewport size)",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "fill_form",
    description: "Fill multiple form fields at once. Pass an object of {selector: value} pairs.",
    inputSchema: { type: "object", properties: { fields: { type: "object" } }, required: ["fields"] }
  },
  {
    name: "wait",
    description: "Wait for a specified number of milliseconds",
    inputSchema: { type: "object", properties: { ms: { type: "number", default: 1000 } } }
  },
  {
    name: "press_key",
    description: "Simulate pressing a keyboard key (e.g. 'Enter', 'Tab', 'Escape')",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] }
  },
  {
    name: "get_links",
    description: "Extract all links from the page with their text and href",
    inputSchema: { type: "object", properties: {} }
  },
  // ─── Recording / Playback ───
  {
    name: "start_recording",
    description: "Start recording browser actions (clicks, inputs, navigations) for later playback",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "stop_recording",
    description: "Stop recording and return the recorded action sequence as JSON",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "playback",
    description: "Replay a previously recorded action sequence. Pass the actions array from stop_recording.",
    inputSchema: { type: "object", properties: { actions: { type: "array" }, speed: { type: "number", default: 1 } }, required: ["actions"] }
  },
  // ─── Form Detection ───
  {
    name: "detect_forms",
    description: "Auto-detect all forms on the page with their fields, types, labels, and selectors",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "auto_fill_form",
    description: "Auto-fill a form with AI-generated values. Detects the form and suggests values based on field types/names.",
    inputSchema: { type: "object", properties: { selector: { type: "string", default: "form" }, values: { type: "object" } } }
  },
  // ─── Multi-Tab Workflows ───
  {
    name: "create_tab",
    description: "Create a new tab with an optional URL",
    inputSchema: { type: "object", properties: { url: { type: "string" }, active: { type: "boolean", default: true } } }
  },
  {
    name: "batch_execute",
    description: "Execute multiple tool calls in sequence on a specific tab. Pass an array of {tool, args} objects.",
    inputSchema: { type: "object", properties: { tabId: { type: "number" }, steps: { type: "array" } }, required: ["steps"] }
  },
  {
    name: "get_console_logs",
    description: "Capture console logs from the active tab (errors, warnings, logs)",
    inputSchema: { type: "object", properties: { level: { type: "string", enum: ["error", "warn", "log", "all"], default: "all" } } }
  },
  {
    name: "get_network_requests",
    description: "Capture recent network requests from the active tab (URL, method, status, type)",
    inputSchema: { type: "object", properties: { filter: { type: "string", default: "" } } }
  },
  // ─── Phase 1: Quick Wins ───
  {
    name: "highlight",
    description: "Visually highlight an element with a colored border. Pass a CSS selector. Pass duration=0 to remove all highlights.",
    inputSchema: { type: "object", properties: { selector: { type: "string" }, color: { type: "string", default: "#E55934" }, duration: { type: "number", default: 3000 } }, required: ["selector"] }
  },
  {
    name: "wait_for_element",
    description: "Wait until an element matching the CSS selector appears on the page. Auto-resolves when found or after timeout.",
    inputSchema: { type: "object", properties: { selector: { type: "string" }, timeout: { type: "number", default: 10000 }, visible: { type: "boolean", default: true } }, required: ["selector"] }
  },
  {
    name: "get_interactive_elements",
    description: "List all interactive elements (buttons, links, inputs, selects) with numeric IDs. Use the returned ID with click_by_id or type_by_id.",
    inputSchema: { type: "object", properties: { filter: { type: "string", enum: ["all", "buttons", "links", "inputs", "forms"], default: "all" } } }
  },
  {
    name: "click_by_id",
    description: "Click an element by its interactive ID (from get_interactive_elements). Much easier than CSS selectors.",
    inputSchema: { type: "object", properties: { elementId: { type: "number" } }, required: ["elementId"] }
  },
  {
    name: "type_by_id",
    description: "Type text into the element with the given interactive ID (from get_interactive_elements).",
    inputSchema: { type: "object", properties: { elementId: { type: "number" }, text: { type: "string" } }, required: ["elementId", "text"] }
  },
  {
    name: "click_text",
    description: "Click an element by its visible text content. e.g. click_text({text: 'Submit'}). Searches buttons, links, and all visible elements.",
    inputSchema: { type: "object", properties: { text: { type: "string" }, partial: { type: "boolean", default: true } }, required: ["text"] }
  },
  {
    name: "hover",
    description: "Hover over an element by CSS selector. Triggers mouseenter/mouseover events.",
    inputSchema: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] }
  },
  {
    name: "drag_and_drop",
    description: "Drag an element from a source selector to a target selector. Uses HTML5 drag events.",
    inputSchema: { type: "object", properties: { source: { type: "string" }, target: { type: "string" } }, required: ["source", "target"] }
  },
  {
    name: "handle_dialog",
    description: "Accept or dismiss a JavaScript dialog (alert, confirm, prompt). Also can type text into a prompt.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["accept", "dismiss"], default: "accept" }, text: { type: "string" } } }
  },
  {
    name: "get_markdown",
    description: "Convert the current page content to structured Markdown. Headings, lists, tables, links, and code blocks are preserved semantically.",
    inputSchema: { type: "object", properties: { selector: { type: "string", default: "body" }, max_length: { type: "number", default: 10000 } } }
  },
  {
    name: "detect_page_state",
    description: "Detect CAPTCHA/challenge providers and access, login, consent, or HTTP walls. Detection only; never bypasses challenges.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "semantic_snapshot",
    description: "Token-efficient semantic snapshot with stable refs, redaction, and cursor pagination.",
    inputSchema: { type: "object", properties: { maxChars: {type:"number",default:12000}, maxNodes:{type:"number",default:200}, cursor:{type:"string",default:"0"} } }
  },
  {
    name: "human_status", description: "Get human-in-the-loop request status.",
    inputSchema: {type:"object",properties:{requestId:{type:"string"}},required:["requestId"]}
  },
  {
    name: "human_request", description: "Request explicit human handling of a challenge; returns no challenge tokens.",
    inputSchema: {type:"object",properties:{reason:{type:"string"}}}
  },
  {
    name: "human_wait", description: "Wait briefly for a human request to resume.",
    inputSchema: {type:"object",properties:{requestId:{type:"string"},timeoutMs:{type:"number",default:1000}},required:["requestId"]}
  },
  {
    name: "human_resume", description: "Resume a paused request after the human completed the page interaction.",
    inputSchema: {type:"object",properties:{requestId:{type:"string"}},required:["requestId"]}
  }
];

// ─── Recording State ───
let recordingState = { isRecording: false, actions: [], recordingTabId: null };

// ─── Network/Console Capture State ───
let consoleLogs = [];
let networkRequests = [];

// ─── MCP Protocol Handler ───
async function handleMcpRequest(message) {
  const { jsonrpc, id, method, params } = message;

  if (jsonrpc !== "2.0") {
    return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
  }

  try {
    let result;

    switch (method) {
      case "initialize":
        result = {
          protocolVersion: "2024-11-05",
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: { name: "browser-mcp", version: MCP_VERSION }
        };
        break;

      case "tools/list": {
        const proEnabled = await isProEnabled();
        const tools = (proEnabled
          ? MCP_TOOLS
          : MCP_TOOLS.filter(t => !PRO_TOOLS.has(t.name))).filter(t => t.name !== "evaluate");
        result = { tools };
        break;
      }

      case "tools/call":
        result = await executeTool(params.name, params.arguments || {});
        break;

      case "notifications/initialized":
        return null; // No response for notifications

      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    }

    return { jsonrpc: "2.0", id, result };
  } catch (error) {
    console.error(`[BrowserMCP] Error handling ${method}:`, error);
    if (error instanceof HumanizerError) {
      return { jsonrpc: "2.0", id, error: { code: -32010, message: error.message, data: { kind: error.code, retryable: error.retryable, retryAfterMs: error.retryAfterMs, details: redact(error.details) } } };
    }
    const rawMessage = error.message || "Internal error";
    const match = /^([A-Z][A-Z0-9_]+):\s*(.*)$/.exec(rawMessage);
    const code = match?.[1] || "INTERNAL_ERROR";
    return {
      jsonrpc: "2.0", id,
      error: { code: -32603, message: match?.[2] || rawMessage, data: { kind: code, retryable: ["TIMEOUT","RATE_LIMITED"].includes(code) } }
    };
  }
}

// ─── Tool Execution ───
async function executeTool(toolName, args) {
  // Pro tool gating
  if (PRO_TOOLS.has(toolName)) {
    const proEnabled = await isProEnabled();
    if (!proEnabled) {
      throw new Error(`Tool "${toolName}" requires BrowserMCP Pro. Get a license at https://github.com/Tabtii/browser-mcp#pro-license`);
    }
  }

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = args.__tabId != null ? await chrome.tabs.get(args.__tabId) : activeTab;
  if (toolName === "evaluate") {
    const config = await chrome.storage.local.get(["evaluateEnabled"]);
    if (!config.evaluateEnabled) throw new Error("EVALUATE_DISABLED: evaluate is disabled by default; enable it explicitly in extension storage");
  }
  if (!tab && !["get_tabs", "switch_tab", "close_tab", "human_status", "human_wait", "human_resume"].includes(toolName)) {
    throw new Error("No active tab found");
  }

  let releaseMutation = null;
  if (tab && MUTATING_TOOLS.has(toolName)) {
    await humanizerReady;
    const context = await getDocumentContext(tab);
    releaseMutation = await humanizer.guard({ tool: toolName, tabId: tab.id, origin: context.origin, documentId: context.identity });
  }

  try {
  switch (toolName) {
    case "navigate": {
      await chrome.tabs.update(tab.id, { url: args.url });
      await waitForTabLoad(tab.id);
      return { content: [{ type: "text", text: `Navigated to ${args.url}` }] };
    }

    case "screenshot": {
      // captureVisibleTab is the official screenshot API. It can, however,
      // hang indefinitely if the Chrome window is minimized or the compositor
      // is blocked. We therefore attach a hard timeout and return a helpful
      // error instead of leaving the agent waiting.
      const timeoutMs = 3000;
      try {
        if (args.fullPage) {
          const target = { tabId: tab.id };
          await chrome.debugger.attach(target, "1.3");
          try {
            await chrome.debugger.sendCommand(target, "Page.enable");
            const shot = await chrome.debugger.sendCommand(target, "Page.captureScreenshot", {format:"png",captureBeyondViewport:true,fromSurface:true});
            return {content:[{type:"text",text:"Full-page screenshot captured"},{type:"image",data:shot.data,mimeType:"image/png"}]};
          } finally { await chrome.debugger.detach(target).catch(()=>{}); }
        }
        await chrome.tabs.update(tab.id, { active: true });
        // Attempt to bring the Chrome window to the foreground (best-effort).
        if (chrome.windows?.update) {
          try {
            await chrome.windows.update(tab.windowId, { focused: true });
          } catch (e) {}
        }
        const dataUrl = await Promise.race([
          chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`captureVisibleTab timed out after ${timeoutMs}ms — make sure the Chrome window is visible and focused.`)), timeoutMs))
        ]);
        return {
          content: [
            { type: "text", text: "Screenshot captured" },
            { type: "image", data: dataUrl.split(",")[1], mimeType: "image/png" }
          ]
        };
      } catch (e) {
        return { content: [{ type: "text", text: `Screenshot failed: ${e.message}` }] };
      }
    }

    case "get_dom": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (sel) => {
          const element = sel === "body" ? document.body : document.querySelector(sel);
          if (!element) return "Element not found";
          return buildAccessibleTree(element);
          function buildAccessibleTree(el, depth = 0) {
            if (!el || el.nodeType !== 1) return "";
            const tag = el.tagName.toLowerCase();
            const text = el.children.length ? "" : (el.textContent || "").trim();
            const role = el.getAttribute("role") || "";
            const aria = el.getAttribute("aria-label") || "";
            const href = el.getAttribute("href") || "";
            const name = el.getAttribute("name") || "";
            const id = el.id || "";
            const cls = el.className || "";
            let indent = "  ".repeat(depth);
            let line = `${indent}<${tag}`;
            if (id) line += ` #${id}`;
            if (cls) line += ` .${String(cls).substring(0, 40)}`;
            if (role) line += ` [${role}]`;
            if (aria) line += ` "${aria}"`;
            if (href) line += ` href="${href.substring(0, 60)}"`;
            if (name) line += ` name="${name}"`;
            if (text && text.length < 80) line += `>${text}</${tag}>`;
            else line += `>`;
            let result = line + "\n";
            if (depth < 5) {
              for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
                result += buildAccessibleTree(child, depth + 1);
              }
            }
            return result;
          }
        },
        args: [args.selector || "body"]
      });
      return { content: [{ type: "text", text: results[0]?.result || "Empty" }] };
    }

    case "click": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: (sel) => {
          // Try main document first, then all frames.
          function findElement(root) {
            return root.querySelector(sel);
          }
          let el = findElement(document);
          if (!el) {
            for (const frame of document.querySelectorAll("iframe, frame")) {
              try {
                el = frame.contentDocument?.querySelector(sel);
                if (el) break;
              } catch (e) {}
            }
          }
          if (!el) return `Element not found: ${sel}`;
          el.scrollIntoView({ behavior: "instant", block: "center" });
          const rect = el.getBoundingClientRect();
          const opts = { bubbles: true, cancelable: true, view: window, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
          el.dispatchEvent(new PointerEvent("pointerdown", opts));
          el.dispatchEvent(new MouseEvent("mousedown", opts));
          el.dispatchEvent(new PointerEvent("pointerup", opts));
          el.dispatchEvent(new MouseEvent("mouseup", opts));
          el.dispatchEvent(new MouseEvent("click", opts));
          return `Clicked: ${sel}`;
        },
        args: [args.selector]
      });
      if (recordingState.isRecording) {
        recordingState.actions.push({ type: "click", selector: args.selector, timestamp: Date.now() });
      }
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "type_text": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: async (sel, text, delays) => {
          function findElement(root) {
            return root.querySelector(sel);
          }
          let el = findElement(document);
          if (!el) {
            for (const frame of document.querySelectorAll("iframe, frame")) {
              try {
                el = frame.contentDocument?.querySelector(sel);
                if (el) break;
              } catch (e) {}
            }
          }
          if (!el) return `Element not found: ${sel}`;
          el.focus();
          const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
          let current = "";
          for (let index = 0; index < text.length; index++) {
            current += text[index];
            if (setter) setter.call(el, current); else el.value = current;
            el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text[index], inputType: "insertText" }));
            if (delays[index] > 0) await new Promise(resolve => setTimeout(resolve, delays[index]));
          }
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return `Typed ${text.length} characters into ${sel}`;
        },
        args: [args.selector, args.text, Array.from(String(args.text), () => humanizer.nextDelay("typing"))]
      });
      if (recordingState.isRecording) {
        recordingState.actions.push({ type: "type", selector: args.selector, text: args.text, timestamp: Date.now() });
      }
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "extract_text": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (sel) => {
          const el = sel === "body" || !sel ? document.body : document.querySelector(sel);
          if (!el) return "Element not found";
          return (el.innerText || "").substring(0, 10000);
        },
        args: [args.selector || "body"]
      });
      return { content: [{ type: "text", text: results[0]?.result || "Empty" }] };
    }

    case "scroll": {
      const amount = Math.max(0, Number(args.amount || 500));
      const steps = Math.max(1, Math.ceil(amount / 200));
      const delays = Array.from({ length: steps }, () => humanizer.nextDelay("scroll"));
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async (dir, total, stepDelays) => {
          const delta = (dir === "up" ? -1 : 1) * total / stepDelays.length;
          for (const delay of stepDelays) {
            window.scrollBy({ top: delta, behavior: "smooth" });
            if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
          }
        },
        args: [args.direction || "down", amount, delays]
      });
      return { content: [{ type: "text", text: `Scrolled ${args.direction || "down"} by ${amount}px in ${steps} steps` }] };
    }

    case "get_tabs": {
      const tabs = await chrome.tabs.query({});
      const tabList = tabs.map(t => ({ id: t.id, title: t.title, url: t.url, active: t.active }));
      return { content: [{ type: "text", text: JSON.stringify(tabList, null, 2) }] };
    }

    case "switch_tab": {
      const targetTabId = args.tabId ?? args.id;
      if (targetTabId == null) {
        return { content: [{ type: "text", text: "Error: missing tabId or id argument" }] };
      }
      await chrome.tabs.update(targetTabId, { active: true });
      return { content: [{ type: "text", text: `Switched to tab ${targetTabId}` }] };
    }

    case "close_tab": {
      const closeTabId = args.tabId ?? args.id;
      if (closeTabId == null) {
        return { content: [{ type: "text", text: "Error: missing tabId or id argument" }] };
      }
      await chrome.tabs.remove(closeTabId);
      return { content: [{ type: "text", text: `Closed tab ${closeTabId}` }] };
    }

    case "evaluate": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (script) => {
          try {
            // Use Function constructor instead of eval — bypasses CSP 'unsafe-eval'
            const fn = new Function("return (" + script + ")");
            return String(fn());
          } catch(e) {
            // Try as expression if Function fails
            try {
              const fn2 = new Function(script);
              return String(fn2());
            } catch(e2) {
              return `Error: ${e2.message}`;
            }
          }
        },
        args: [args.script],
        world: "MAIN"
      });
      return { content: [{ type: "text", text: results[0]?.result || "undefined" }] };
    }

    case "get_page_info": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => ({
          title: document.title,
          url: window.location.href,
          viewport: { width: window.innerWidth, height: window.innerHeight },
          scroll: { x: window.scrollX, y: window.scrollY }
        })
      });
      return { content: [{ type: "text", text: JSON.stringify(results[0]?.result, null, 2) }] };
    }

    case "fill_form": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: async (fields, typingDelays) => {
          const results = [];
          for (const [sel, rawValue] of Object.entries(fields)) {
            const val = String(rawValue);
            function findElement(root) {
              return root.querySelector(sel);
            }
            let el = findElement(document);
            if (!el) {
              for (const frame of document.querySelectorAll("iframe, frame")) {
                try {
                  el = frame.contentDocument?.querySelector(sel);
                  if (el) break;
                } catch (e) {}
              }
            }
            if (!el) { results.push(`${sel}: not found`); continue; }
            el.focus();
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
            let current = "";
            for (const char of val) {
              current += char;
              if (setter) setter.call(el, current); else el.value = current;
              el.dispatchEvent(new InputEvent("input", { bubbles: true, data: char, inputType: "insertText" }));
              if (typingDelays[sel] > 0) await new Promise(resolve => setTimeout(resolve, typingDelays[sel]));
            }
            el.dispatchEvent(new Event("change", { bubbles: true }));
            results.push(`${sel}: filled`);
          }
          return results.join("\n");
        },
        args: [args.fields, Object.fromEntries(Object.keys(args.fields || {}).map(selector => [selector, humanizer.nextDelay("typing")]))]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "wait": {
      await new Promise(r => setTimeout(r, args.ms || 1000));
      return { content: [{ type: "text", text: `Waited ${args.ms || 1000}ms` }] };
    }

    case "press_key": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (key) => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
          document.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
          return `Pressed ${key}`;
        },
        args: [args.key]
      });
      if (recordingState.isRecording) {
        recordingState.actions.push({ type: "key", key: args.key, timestamp: Date.now() });
      }
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "get_links": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          return Array.from(document.querySelectorAll("a[href]")).slice(0, 100).map(a => ({
            text: (a.textContent || "").trim().substring(0, 80),
            href: a.href
          }));
        }
      });
      return { content: [{ type: "text", text: JSON.stringify(results[0]?.result, null, 2) }] };
    }

    // ─── Recording / Playback ───
    case "start_recording": {
      recordingState = { isRecording: true, actions: [], recordingTabId: tab.id };
      // Inject recording listener. We record clicks, inputs, and keydowns.
      // The listener sends actions back to the service worker via a named global
      // that stop_recording can read, and also attempts runtime.sendMessage.
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          if (window.__browserMcpRecording) return "already recording";
          window.__browserMcpRecording = true;
          window.__browserMcpActions = [];

          function pushAction(action) {
            window.__browserMcpActions.push(action);
            // Best-effort live forwarding to service worker (may fail if extension reloaded)
            try {
              if (typeof chrome !== "undefined" && chrome.runtime?.sendMessage) {
                chrome.runtime.sendMessage({ type: "RECORDING_ACTION", action }).catch(() => {});
              }
            } catch (e) {}
          }

          function selectorFor(el) {
            if (!el) return "";
            if (el.id) return `#${el.id}`;
            if (el.name) return `${el.tagName.toLowerCase()}[name="${el.name}"]`;
            if (el.className) {
              const cls = String(el.className).split(" ").filter(c => c).slice(0, 2).join(".");
              if (cls) return `${el.tagName.toLowerCase()}.${cls}`;
            }
            return el.tagName.toLowerCase();
          }

          const clickHandler = (e) => {
            pushAction({
              type: "click",
              selector: selectorFor(e.target),
              tag: e.target?.tagName?.toLowerCase() || "",
              text: (e.target?.textContent || "").trim().substring(0, 40),
              timestamp: Date.now()
            });
          };

          const inputHandler = (e) => {
            const target = e.target;
            if (!target?.value && target?.value !== "") return;
            pushAction({
              type: "type",
              selector: selectorFor(target),
              text: String(target.value || "").substring(0, 200),
              tag: target?.tagName?.toLowerCase() || "",
              timestamp: Date.now()
            });
          };

          const keyHandler = (e) => {
            pushAction({
              type: "key",
              key: e.key,
              selector: selectorFor(e.target),
              timestamp: Date.now()
            });
          };

          document.addEventListener("click", clickHandler, true);
          document.addEventListener("input", inputHandler, true);
          document.addEventListener("keydown", keyHandler, true);

          window.__browserMcpStopRecording = () => {
            document.removeEventListener("click", clickHandler, true);
            document.removeEventListener("input", inputHandler, true);
            document.removeEventListener("keydown", keyHandler, true);
            window.__browserMcpRecording = false;
            const actions = window.__browserMcpActions || [];
            window.__browserMcpActions = [];
            return actions;
          };

          return "recording started";
        }
      });
      return { content: [{ type: "text", text: "Recording started. Interact with the page — actions are being captured." }] };
    }

    case "stop_recording": {
      if (!recordingState.isRecording) {
        return { content: [{ type: "text", text: "Not recording." }] };
      }
      const results = await chrome.scripting.executeScript({
        target: { tabId: recordingState.recordingTabId || tab.id },
        func: () => {
          if (typeof window.__browserMcpStopRecording === "function") {
            const actions = window.__browserMcpStopRecording();
            return { stopped: true, actions };
          }
          const actions = window.__browserMcpActions || [];
          window.__browserMcpRecording = false;
          window.__browserMcpActions = [];
          return { stopped: false, actions };
        }
      });
      const data = results[0]?.result || { actions: [] };
      recordingState.isRecording = false;
      // Merge service-worker recorded actions (from our own tools) with content-script captured actions.
      const contentActions = data.actions || [];
      const allActions = [...recordingState.actions || [], ...contentActions];
      // Deduplicate by timestamp (1ms resolution)
      const seen = new Set();
      const deduped = [];
      for (const a of allActions) {
        const key = `${a.type}:${a.selector || a.key || a.text}:${a.timestamp}`;
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(a);
      }
      recordingState.actions = [];
      deduped.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      return { content: [{ type: "text", text: JSON.stringify({ recorded: deduped.length, actions: deduped }, null, 2) }] };
    }

    case "playback": {
      const actions = args.actions || [];
      const speed = args.speed || 1;
      for (const action of actions) {
        const delay = 500 / speed;
        await new Promise(r => setTimeout(r, delay));
        if (action.type === "click") {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: (sel) => { const el = document.querySelector(sel); if (el) el.click(); },
            args: [action.selector]
          });
        } else if (action.type === "type") {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: (sel, text) => {
              const el = document.querySelector(sel);
              if (el) { el.focus(); el.value = text; el.dispatchEvent(new Event("input", { bubbles: true })); }
            },
            args: [action.selector, action.text]
          });
        } else if (action.type === "navigate") {
          await chrome.tabs.update(tab.id, { url: action.url });
          await waitForTabLoad(tab.id);
        }
      }
      return { content: [{ type: "text", text: `Playback complete: ${actions.length} actions executed.` }] };
    }

    // ─── Form Detection ───
    case "detect_forms": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const forms = Array.from(document.querySelectorAll("form"));
          return forms.map((form, idx) => {
            const fields = Array.from(form.querySelectorAll("input, select, textarea")).map(el => ({
              tag: el.tagName.toLowerCase(),
              type: el.type || "",
              name: el.name || "",
              id: el.id || "",
              label: el.getAttribute("aria-label") || (el.labels?.[0]?.textContent?.trim() || ""),
              required: el.required,
              placeholder: el.placeholder || "",
              selector: el.id ? `#${el.id}` : el.name ? `[name="${el.name}"]` : `${el.tagName.toLowerCase()}:nth-of-type(1)`,
              value: el.value || ""
            }));
            return { formIndex: idx, action: form.action || "", method: form.method || "get", fieldCount: fields.length, fields };
          });
        }
      });
      return { content: [{ type: "text", text: JSON.stringify(results[0]?.result || [], null, 2) }] };
    }

    case "auto_fill_form": {
      const selector = args.selector || "form";
      const values = args.values || {};
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async (sel, vals, delayMs) => {
          const form = document.querySelector(sel);
          if (!form) return `Form not found: ${sel}`;
          const fields = Array.from(form.querySelectorAll("input, select, textarea"));
          const filled = [];
          for (const el of fields) {
            const key = el.id || el.name || el.type;
            const val = String(vals[key] || vals[el.name] || vals[el.id] || "");
            if (val) {
              el.focus();
              const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
              let current = "";
              for (const char of val) {
                current += char;
                if (setter) setter.call(el, current); else el.value = current;
                el.dispatchEvent(new InputEvent("input", { bubbles: true, data: char, inputType: "insertText" }));
                if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
              }
              el.dispatchEvent(new Event("change", { bubbles: true }));
              filled.push(key);
            }
          }
          return `Filled ${filled.length} fields: ${filled.join(", ")}`;
        },
        args: [selector, values, humanizer.nextDelay("typing")]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    // ─── Multi-Tab Workflows ───
    case "create_tab": {
      const newTab = await chrome.tabs.create({ url: args.url || "about:blank", active: args.active !== false });
      if (args.url) await waitForTabLoad(newTab.id);
      return { content: [{ type: "text", text: `Created tab ${newTab.id} with URL: ${args.url || "about:blank"}` }] };
    }

    case "batch_execute": {
      const steps = args.steps || [];
      const targetTabId = args.tabId ?? tab.id;
      const results = [];
      for (const step of steps) {
        try {
          const stepResult = await executeTool(step.tool, { ...(step.args || {}), __tabId: targetTabId });
          results.push({ tool: step.tool, success: true, result: stepResult });
        } catch (e) {
          results.push({ tool: step.tool, success: false, error: e instanceof HumanizerError ? e.toJSON() : { code: "TOOL_ERROR", message: e.message, retryable: false } });
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
    }

    case "get_console_logs": {
      const level = args.level || "all";
      // Use chrome.debugger to capture console logs
      // For simplicity, we inject a script that captures console output
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (lvl) => {
          if (!window.__browserMcpLogs) {
            window.__browserMcpLogs = [];
            const origLog = console.log;
            const origWarn = console.warn;
            const origError = console.error;
            console.log = (...args) => { window.__browserMcpLogs.push({ level: "log", args: args.map(String), time: Date.now() }); origLog(...args); };
            console.warn = (...args) => { window.__browserMcpLogs.push({ level: "warn", args: args.map(String), time: Date.now() }); origWarn(...args); };
            console.error = (...args) => { window.__browserMcpLogs.push({ level: "error", args: args.map(String), time: Date.now() }); origError(...args); };
          }
          window.onerror = (msg, url, line, col, err) => {
            window.__browserMcpLogs.push({ level: "error", args: [`${msg} at ${url}:${line}:${col}`], time: Date.now() });
          };
          const logs = window.__browserMcpLogs || [];
          return lvl === "all" ? logs : logs.filter(l => l.level === lvl);
        },
        args: [level]
      });
      return { content: [{ type: "text", text: JSON.stringify(results[0]?.result || [], null, 2) }] };
    }

    case "get_network_requests": {
      const filterStr = args.filter || "";
      // Use the debugger API to capture network requests
      // For a lightweight approach, we use Performance API
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (filterStr) => {
          const entries = performance.getEntriesByType("resource");
          const requests = entries.map(e => ({
            url: e.name,
            type: e.initiatorType,
            duration: Math.round(e.duration),
            size: e.transferSize || 0
          })).filter(r => !filterStr || r.url.includes(filterStr));
          return requests.slice(-50);
        },
        args: [filterStr]
      });
      return { content: [{ type: "text", text: JSON.stringify(results[0]?.result || [], null, 2) }] };
    }

    // ─── Phase 1: Quick Wins ───

    case "highlight": {
      const { selector, color = "#E55934", duration = 3000 } = args;
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (sel, col, dur) => {
          // Remove existing highlights
          document.querySelectorAll("[data-mcp-highlight]").forEach(el => {
            el.style.outline = el.dataset.mcpPrevOutline || "";
            delete el.dataset.mcpHighlight;
            delete el.dataset.mcpPrevOutline;
          });
          if (dur === 0) return "Highlights removed";

          const el = document.querySelector(sel);
          if (!el) return `Element not found: ${sel}`;
          el.dataset.mcpPrevOutline = el.style.outline || "";
          el.dataset.mcpHighlight = "true";
          el.style.outline = `3px solid ${col}`;
          el.style.outlineOffset = "2px";
          el.scrollIntoView({ behavior: "smooth", block: "center" });

          if (dur > 0) {
            setTimeout(() => {
              el.style.outline = el.dataset.mcpPrevOutline || "";
              delete el.dataset.mcpHighlight;
              delete el.dataset.mcpPrevOutline;
            }, dur);
          }
          return `Highlighted: ${sel}`;
        },
        args: [selector, color, duration]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "wait_for_element": {
      const { selector, timeout = 10000, visible = true } = args;
      const startTime = Date.now();
      while (Date.now() - startTime < timeout) {
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (sel, vis) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            if (!vis) return true;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
          },
          args: [selector, visible]
        });
        if (results[0]?.result) {
          return { content: [{ type: "text", text: `Element found: ${selector} (waited ${Date.now() - startTime}ms)` }] };
        }
        await new Promise(r => setTimeout(r, 200));
      }
      return { content: [{ type: "text", text: `Timeout: Element "${selector}" not found after ${timeout}ms` }] };
    }

    case "get_interactive_elements": {
      const filter = args.filter || "all";
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (flt) => {
          let elements = [];
          const selectors = {
            all: "button, a[href], input, select, textarea, [role='button'], [onclick], [tabindex]",
            buttons: "button, [role='button'], input[type='submit'], input[type='button'], [onclick]",
            links: "a[href]",
            inputs: "input, select, textarea",
            forms: "form"
          };
          const els = document.querySelectorAll(selectors[flt] || selectors.all);
          els.forEach((el, idx) => {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) return;
            const text = (el.textContent || el.value || el.placeholder || el.getAttribute("aria-label") || "").trim().substring(0, 60);
            const tag = el.tagName.toLowerCase();
            const type = el.type || el.getAttribute("role") || "";
            const id = el.id ? `#${el.id}` : "";
            const name = el.name ? `[name="${el.name}"]` : "";
            const cls = el.className ? `.${String(el.className).split(" ")[0]}` : "";
            const selector = id || name || (cls ? `${tag}${cls}` : `${tag}:nth-of-type(1)`);
            elements.push({
              id: idx,
              tag, type, text, selector,
              position: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
            });
          });
          return elements.slice(0, 100);
        },
        args: [filter]
      });
      return { content: [{ type: "text", text: JSON.stringify(results[0]?.result || [], null, 2) }] };
    }

    case "click_by_id": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (id) => {
          const selectors = "button, a[href], input, select, textarea, [role='button'], [onclick], [tabindex]";
          const els = document.querySelectorAll(selectors);
          let count = 0;
          for (const el of els) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            if (count === id) { el.click(); return `Clicked element #${id}: ${(el.textContent || el.value || "").trim().substring(0, 40)}`; }
            count++;
          }
          return `Element #${id} not found`;
        },
        args: [args.elementId]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "type_by_id": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (id, text) => {
          const selectors = "button, a[href], input, select, textarea, [role='button'], [onclick], [tabindex]";
          const els = document.querySelectorAll(selectors);
          let count = 0;
          for (const el of els) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            if (count === id) {
              el.focus();
              el.value = text;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return `Typed "${text}" into element #${id}`;
            }
            count++;
          }
          return `Element #${id} not found`;
        },
        args: [args.elementId, args.text]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "click_text": {
      const { text, partial = true } = args;
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (searchText, isPartial) => {
          // Search most specific elements first (a, button) then generic (div, span)
          const selectors = ["button", "a", "[role='button']", "input[type='submit']", "[onclick]", "label", "span", "div"];
          const searchTextLower = searchText.toLowerCase();
          let bestMatch = null;
          let bestScore = Infinity;
          for (const sel of selectors) {
            const els = document.querySelectorAll(sel);
            for (const el of els) {
              const elText = (el.textContent || "").trim();
              if (!elText) continue;
              const match = isPartial
                ? elText.toLowerCase().includes(searchTextLower)
                : elText.toLowerCase() === searchTextLower;
              if (match) {
                // Prefer shorter text (more specific element)
                const score = elText.length;
                if (score < bestScore) {
                  bestScore = score;
                  bestMatch = el;
                }
              }
            }
            if (bestMatch && bestScore <= searchText.length + 20) break;
          }
          if (bestMatch) {
            bestMatch.click();
            return `Clicked: "${(bestMatch.textContent || "").trim().substring(0, 60)}"`;
          }
          return `No element found with text: "${searchText}"`;
        },
        args: [text, partial]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "hover": {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (sel) => {
          const el = document.querySelector(sel);
          if (!el) return `Element not found: ${sel}`;
          const events = ["mouseenter", "mouseover", "mousemove", "hover"];
          for (const type of events) {
            el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
          }
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          return `Hovered: ${sel}`;
        },
        args: [args.selector]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "drag_and_drop": {
      const { source, target } = args;
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (srcSel, tgtSel) => {
          const src = document.querySelector(srcSel);
          const tgt = document.querySelector(tgtSel);
          if (!src) return `Source not found: ${srcSel}`;
          if (!tgt) return `Target not found: ${tgtSel}`;
          const dragStart = new DragEvent("dragstart", { bubbles: true, cancelable: true });
          const dragOver = new DragEvent("dragover", { bubbles: true, cancelable: true });
          const drop = new DragEvent("drop", { bubbles: true, cancelable: true });
          const dragEnd = new DragEvent("dragend", { bubbles: true, cancelable: true });
          src.dispatchEvent(dragStart);
          tgt.dispatchEvent(dragOver);
          tgt.dispatchEvent(drop);
          src.dispatchEvent(dragEnd);
          return `Dragged ${srcSel} → ${tgtSel}`;
        },
        args: [source, target]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "handle_dialog": {
      const { action = "accept", text: dialogText } = args;
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (act, txt) => {
          window.__mcpDialogAction = act;
          window.__mcpDialogText = txt || "";
          if (!window.__mcpDialogOverridden) {
            window.__mcpDialogOverridden = true;
            window.alert = () => {};
            window.confirm = () => act === "accept";
            window.prompt = (msg, def) => txt || def || "";
          }
          return `Dialog handler set: ${act}${txt ? ` (text: "${txt}")` : ""}`;
        },
        args: [action, dialogText || ""]
      });
      return { content: [{ type: "text", text: results[0]?.result }] };
    }

    case "get_markdown": {
      const { selector = "body", max_length = 10000 } = args;
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (sel, maxLen) => {
          const el = sel === "body" ? document.body : document.querySelector(sel);
          if (!el) return "Element not found";

          function toMarkdown(node, depth = 0) {
            let md = "";
            for (const child of node.childNodes) {
              if (child.nodeType === 3) { // Text node
                const text = child.textContent.trim();
                if (text) md += text + " ";
              } else if (child.nodeType === 1) {
                const tag = child.tagName.toLowerCase();
                switch (tag) {
                  case "h1": md += `\n# ${child.textContent.trim()}\n\n`; break;
                  case "h2": md += `\n## ${child.textContent.trim()}\n\n`; break;
                  case "h3": md += `\n### ${child.textContent.trim()}\n\n`; break;
                  case "h4": md += `\n#### ${child.textContent.trim()}\n\n`; break;
                  case "h5": md += `\n##### ${child.textContent.trim()}\n\n`; break;
                  case "h6": md += `\n###### ${child.textContent.trim()}\n\n`; break;
                  case "p": md += `\n${toMarkdown(child)}\n\n`; break;
                  case "a": md += `[${child.textContent.trim()}](${child.href})`; break;
                  case "img": md += `![${child.alt || ""}](${child.src})`; break;
                  case "ul": case "ol":
                    md += "\n";
                    for (const li of child.children) {
                      md += `${tag === "ol" ? "1." : "-"} ${li.textContent.trim()}\n`;
                    }
                    md += "\n";
                    break;
                  case "table":
                    const rows = child.querySelectorAll("tr");
                    if (rows.length > 0) {
                      const headers = Array.from(rows[0].querySelectorAll("th,td")).map(c => c.textContent.trim());
                      md += `\n| ${headers.join(" | ")} |\n| ${headers.map(() => "---").join(" | ")} |\n`;
                      for (let i = 1; i < rows.length; i++) {
                        const cells = Array.from(rows[i].querySelectorAll("td,th")).map(c => c.textContent.trim());
                        md += `| ${cells.join(" | ")} |\n`;
                      }
                      md += "\n";
                    }
                    break;
                  case "pre":
                    md += `\n\`\`\`\n${child.textContent.trim()}\n\`\`\`\n\n`;
                    break;
                  case "code":
                    md += `\`${child.textContent.trim()}\``;
                    break;
                  case "blockquote":
                    md += `\n> ${child.textContent.trim()}\n\n`;
                    break;
                  case "br": md += "\n"; break;
                  case "hr": md += "\n---\n\n"; break;
                  case "div": case "section": case "article": case "main": case "header": case "footer": case "nav":
                    md += toMarkdown(child, depth + 1); break;
                  default: md += toMarkdown(child, depth); break;
                }
              }
            }
            return md;
          }

          let result = toMarkdown(el);
          if (result.length > maxLen) result = result.substring(0, maxLen) + "\n\n[... truncated]";
          return result;
        },
        args: [selector, max_length]
      });
      return { content: [{ type: "text", text: results[0]?.result || "Empty" }] };
    }

    case "detect_page_state": {
      const results = await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>({text:(document.body?.innerText||"").slice(0,50000),html:document.documentElement?.outerHTML.slice(0,100000)||"",status:performance.getEntriesByType("navigation")[0]?.responseStatus||null})});
      const state = detectPageState(results[0]?.result || {});
      const context = await getDocumentContext(tab);
      if ([403,429,503].includes(Number(results[0]?.result?.status))) humanizer.recordResponse(context.origin, Number(results[0].result.status), args.retryAfter || null);
      humanizer.setChallenge(tab.id, state);
      if (state.blocked && state.confidence >= 0.8) await createHumanRequest(tab, state.recommendedAction, state);
      return {content:[{type:"text",text:JSON.stringify(state)}],structuredContent:state};
    }
    case "semantic_snapshot": {
      const results = await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>Array.from(document.querySelectorAll("a[href],button,input,select,textarea,[role],h1,h2,h3,p")).map((el,index)=>({key:el.id||el.getAttribute("name")||`${el.tagName}:${index}`,role:el.getAttribute("role")||el.tagName.toLowerCase(),name:(el.getAttribute("aria-label")||el.textContent||el.placeholder||"").trim().slice(0,160),href:el.href||undefined,value:/password|token|secret/i.test(`${el.type} ${el.name} ${el.id}`)?"[REDACTED]":(el.value||undefined),sensitive:/password|token|secret/i.test(`${el.type} ${el.name} ${el.id}`)}))});
      const snapshot=semanticSnapshot(results[0]?.result||[],{maxChars:args.maxChars,maxNodes:args.maxNodes,cursor:args.cursor});
      return {content:[{type:"text",text:JSON.stringify(snapshot)}],structuredContent:snapshot};
    }
    case "human_request": {const request=await createHumanRequest(tab,args.reason||"human verification required");humanizer.setChallenge(tab.id,{blocked:true,confidence:1,state:"human_gate",provider:null});return {content:[{type:"text",text:JSON.stringify(request)}],structuredContent:request};}
    case "human_status": {const request=humanRequests.get(args.requestId)||{requestId:args.requestId,status:"unknown"};return {content:[{type:"text",text:JSON.stringify(request)}],structuredContent:request};}
    case "human_wait": {await new Promise(r=>setTimeout(r,Math.min(args.timeoutMs||1000,5000)));const request=humanRequests.get(args.requestId)||{requestId:args.requestId,status:"unknown"};return {content:[{type:"text",text:JSON.stringify(request)}],structuredContent:request};}
    case "human_resume": {
      const request=humanRequests.get(args.requestId);if(!request)throw new Error("REQUEST_NOT_FOUND: unknown human request");
      const requestTab=await chrome.tabs.get(request.tabId);const current=await getDocumentContext(requestTab);
      if(current.origin!==request.origin||current.identity!==request.documentIdentity)throw new Error("DOCUMENT_MISMATCH: human request no longer matches tab origin/document");
      request.status="resumed";request.resumedAt=Date.now();humanizer.clearChallenge(request.tabId);await persistHumanRequests();
      return {content:[{type:"text",text:JSON.stringify(request)}],structuredContent:request};
    }

    default:
      throw new Error(`Unknown tool: ${toolName}`);
  }
  } finally {
    if (releaseMutation) releaseMutation();
  }
}

// ─── Document-bound human gate helpers ───
async function getDocumentContext(tab) {
  let origin = new URL(tab.url || "about:blank").origin;
  let url = tab.url || "about:blank";
  let browserDocumentId = "";
  try {
    const result = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({ origin: location.origin, url: location.href }) });
    origin = result[0]?.result?.origin || origin;
    url = result[0]?.result?.url || url;
    browserDocumentId = result[0]?.documentId || "";
  } catch (_) {}
  return { tabId: tab.id, origin, url, browserDocumentId, identity: documentIdentity({ tabId: tab.id, origin, url, documentId: browserDocumentId }) };
}
async function persistHumanRequests() {
  if (!chrome.storage.session) return;
  await chrome.storage.session.set({ humanRequests: Array.from(humanRequests.values()) });
}
async function createHumanRequest(tab, reason, state = null) {
  const context = await getDocumentContext(tab);
  const existing = Array.from(humanRequests.values()).find(request => request.status === "waiting" && request.tabId === tab.id && request.documentIdentity === context.identity);
  if (existing) return existing;
  const request = { requestId: crypto.randomUUID(), tabId: tab.id, origin: context.origin, documentIdentity: context.identity, reason, state: state ? redact(state) : null, status: "waiting", createdAt: Date.now() };
  humanRequests.set(request.requestId, request);
  await persistHumanRequests();
  return request;
}
chrome.storage.session?.get(["humanRequests"]).then(async ({ humanRequests: stored = [] }) => {
  await humanizerReady;
  for (const request of stored) {
    if (!request?.requestId || request.status !== "waiting") continue;
    humanRequests.set(request.requestId, request);
    humanizer.setChallenge(request.tabId, request.state || { blocked: true, confidence: 1, state: "human_gate", provider: null });
  }
}).catch(() => {});

// ─── Helper: Wait for tab load ───
function waitForTabLoad(tabId) {
  return new Promise((resolve) => {
    const listener = (id, change) => {
      if (id === tabId && change.status === "complete") {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(); }, 10000);
  });
}

// ─── WebSocket MCP Server (via offscreen document) ───
async function ensureOffscreenDocument() {
  const hasDocument = await chrome.offscreen.hasDocument();
  if (hasDocument) return;

  try {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      // Chrome MV3 offscreen reasons do not include WEB_SOCKETS.
      // WORKERS is the closest valid reason for a persistent offscreen
      // context that owns the relay WebSocket client.
      reasons: ["WORKERS"],
      justification: "Persistent WebSocket client for MCP browser control relay"
    });
  } catch (e) {
    // Offscreen creation races can throw if another start just created it.
    if (e.message && e.message.includes("existing")) return;
    throw e;
  }
}

const serverOperations = new OperationQueue();

async function startServer() {
  await ensureOffscreenDocument();
  const { pairingSecret } = await chrome.storage.local.get(["pairingSecret"]);
  await chrome.runtime.sendMessage({ type: "START_MCP_SERVER", port: MCP_PORT, pairingSecret });
  await chrome.storage.local.set({ mcpRunning: true, mcpPort: MCP_PORT });
  isRunning = true;
}

async function stopServer() {
  // The worker can wake with isRunning=false while the offscreen socket is live.
  if (await chrome.offscreen.hasDocument()) {
    await chrome.runtime.sendMessage({ type: "STOP_MCP_SERVER" }).catch(() => {});
    await chrome.offscreen.closeDocument();
  }
  isRunning = false;
  connectedAgent = null;
  wsClients.clear();
  await chrome.action.setBadgeText({ text: "" });
  await chrome.storage.local.set({ mcpRunning: false, mcpPort: null, agentConnected: false });
}

// ─── Message routing: offscreen ↔ background ───
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "MCP_REQUEST") {
    handleMcpRequest(msg.data).then(response => {
      if (response) {
        sendResponse(response);
      }
    }).catch(err => {
      sendResponse({ jsonrpc: "2.0", id: msg.data?.id, error: { code: -32603, message: err.message } });
    });
    return true; // async
  }

  if (msg.type === "GET_PAIRING_CONFIG") {
    chrome.storage.local.get(["pairingSecret"]).then(({ pairingSecret }) => {
      sendResponse({ pairingSecret: pairingSecret || null });
    });
    return true;
  }

  if (msg.type === "PAIRING_REQUIRED") {
    chrome.storage.local.set({ agentConnected: false, pairingRequired: true });
    chrome.action.setBadgeText({ text: "PAIR" });
    chrome.action.setBadgeBackgroundColor({ color: "#C2410C" });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "SET_PAIRING_SECRET") {
    const secret = String(msg.secret || "").trim();
    if (secret.length < 32 || !/^[A-Za-z0-9_-]+$/.test(secret)) { sendResponse({ ok: false, error: "Pairing secret must be at least 32 URL-safe characters" }); return false; }
    chrome.storage.local.set({ pairingSecret: secret, pairingRequired: false }).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "CLIENT_CONNECTED") {
    connectedAgent = msg.clientId;
    wsClients.add(msg.clientId);
    chrome.storage.local.set({ agentConnected: true });
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#52B788" });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "CLIENT_DISCONNECTED") {
    wsClients.delete(msg.clientId);
    if (wsClients.size === 0) {
      connectedAgent = null;
      chrome.storage.local.set({ agentConnected: false });
      chrome.action.setBadgeText({ text: isRunning ? "RDY" : "" });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "GET_STATUS") {
    Promise.all([
      chrome.storage.local.get(["mcpRunning", "agentConnected"]),
      chrome.offscreen.hasDocument().catch(() => false)
    ]).then(([stored, hasOffscreen]) => {
      const running = Boolean(isRunning || stored.mcpRunning || hasOffscreen);
      sendResponse({ running, port: MCP_PORT, clients: hasOffscreen && (wsClients.size || stored.agentConnected) ? 1 : 0, hasOffscreen });
    });
    return true;
  }

  if (msg.type === "START_SERVER" || msg.type === "STOP_SERVER") {
    serverOperations.run(msg.type === "START_SERVER" ? startServer : stopServer)
      .then(() => sendResponse({ ok: true }), e => sendResponse({ ok: false, error: e.message }));
    return true;
  }

  // ─── Pro License Messages ───
  if (msg.type === "GET_LICENSE_STATUS") {
    initLicenseLoad().then(() => sendResponse({ valid: proLicenseValid }));
    return true;
  }

  if (msg.type === "RECORDING_ACTION") {
    if (recordingState.isRecording) {
      recordingState.actions.push(msg.action);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "ACTIVATE_LICENSE") {
    licenseOperations.run(() => activateLicense(msg.key)).then(result => {
      sendResponse({ ok: !!result.ok, error: result.error || null });
    });
    return true;
  }

  if (msg.type === "DEACTIVATE_LICENSE") {
    licenseOperations.run(() => deactivateLicense()).then(result => sendResponse(result));
    return true;
  }
});

// ─── Extension install ───
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    chrome.storage.local.set({ mcpRunning: false, mcpPort: null, agentConnected: false, autoStart: false });
  }
  console.log(`[BrowserMCP] Extension ${details.reason}. MCP server ready to start.`);
});

// Restore running state when Chrome wakes/restarts the MV3 service worker.
// Without this, closing the popup can let Chrome suspend the worker and lose
// the in-memory `isRunning` flag, causing offscreen reconnect logic to stop.
chrome.runtime.onStartup.addListener(() => serverOperations.run(async () => {
  const stored = await chrome.storage.local.get(["mcpRunning"]);
  if (stored.mcpRunning) await startServer();
}));

chrome.runtime.onSuspend.addListener(() => {
  // Do not stop the offscreen document here. It owns the persistent WebSocket.
  console.log("[BrowserMCP] Service worker suspended; offscreen stays active.");
});