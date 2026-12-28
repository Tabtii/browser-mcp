// ═══════════════════════════════════════════════════════════
// BrowserMCP — Popup Script
// ═══════════════════════════════════════════════════════════

let isRunning = false;

// Check initial status
chrome.runtime.sendMessage({ type: "GET_STATUS" }, (status) => {
  if (status) {
    isRunning = status.running;
    showConnection(status.clients > 0);
    updateUI();
  }
});

function showConnection(connected) {
  const label = document.getElementById("agentStatus");
  label.textContent = connected ? "Verbunden ✓" : "Nicht verbunden";
  label.style.color = connected ? "#52B788" : "#6B7B72";
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "CLIENT_CONNECTED") showConnection(true);
  if (msg.type === "CLIENT_DISCONNECTED") showConnection(false);
});

async function toggleServer() {
  const btn = document.getElementById("startBtn");
  btn.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: isRunning ? "STOP_SERVER" : "START_SERVER" });
    if (!result?.ok) throw new Error(result?.error || "Keine Antwort");
    isRunning = !isRunning;
    updateUI();
  } catch (e) {
    document.getElementById("statusText").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

function updateUI() {
  const btn = document.getElementById("startBtn");
  const dot = document.getElementById("statusDot");
  const text = document.getElementById("statusText");
  const ws = document.getElementById("wsStatus");

  if (isRunning) {
    btn.textContent = "Stop";
    btn.className = "btn btn-danger";
    dot.className = "status-dot dot-waiting";
    text.textContent = "Läuft";
    ws.textContent = "ws://localhost:9274";
    ws.style.color = "#E8A33D";
  } else {
    btn.textContent = "Start";
    btn.className = "btn btn-primary";
    dot.className = "status-dot dot-off";
    text.textContent = "Gestoppt";
    ws.textContent = "—";
    ws.style.color = "#6B7B72";
    showConnection(false);
  }
}

function copyConfig() {
  navigator.clipboard.writeText("python3 relay.py");
  flashCopied("configText");
}

function copyJson() {
  const config = JSON.stringify({
    mcpServers: {
      "browser-mcp": {
        command: "python3",
        args: ["relay.py"]
      }
    }
  }, null, 2);
  navigator.clipboard.writeText(config);
  flashCopied("jsonConfig");
}

function flashCopied(id) {
  const el = document.getElementById(id);
  const original = el.style.background;
  el.style.background = "#2D6A4F";
  setTimeout(() => { el.style.background = original; }, 500);
}

// ═══════════════════════════════════════════════════════════
// Event Listeners (CSP-safe — no inline handlers)
// ═══════════════════════════════════════════════════════════
document.addEventListener("DOMContentLoaded", () => {
  const startBtn = document.getElementById("startBtn");
  if (startBtn) startBtn.addEventListener("click", toggleServer);

  const configText = document.getElementById("configText");
  if (configText) configText.addEventListener("click", copyConfig);

  const jsonConfig = document.getElementById("jsonConfig");
  if (jsonConfig) jsonConfig.addEventListener("click", copyJson);

  // ─── Pro License UI ───
  const activateBtn = document.getElementById("activateBtn");
  const deactivateBtn = document.getElementById("deactivateBtn");
  const licenseInput = document.getElementById("licenseInput");
  const proBadge = document.getElementById("proBadge");
  const proStatus = document.getElementById("proStatus");

  // Check current license status on popup open
  chrome.runtime.sendMessage({ type: "GET_LICENSE_STATUS" }, (response) => {
    if (response && response.valid) {
      showProActive();
    }
  });

  function showProActive() {
    proBadge.textContent = "Pro ✓";
    proBadge.className = "pro-badge pro-badge-active";
    proStatus.textContent = "All 35 tools unlocked. Thank you for supporting BrowserMCP!";
    proStatus.style.color = "#52B788";
    licenseInput.style.display = "none";
    activateBtn.style.display = "none";
    deactivateBtn.style.display = "block";
  }

  function showProError(msg) {
    proStatus.textContent = msg;
    proStatus.style.color = "#E55934";
  }

  if (activateBtn) {
    activateBtn.addEventListener("click", () => {
      const rawKey = licenseInput.value.trim();
      if (!rawKey) {
        showProError("Bitte Lizenzschlüssel eingeben.");
        return;
      }
      activateBtn.textContent = "Validierung läuft…";
      activateBtn.disabled = true;
      chrome.runtime.sendMessage({ type: "ACTIVATE_LICENSE", key: rawKey }, (response) => {
        activateBtn.disabled = false;
        if (response && response.ok) {
          showProActive();
        } else {
          const msg = (response && response.error) || "Ungültiger Lizenzschlüssel. Bitte prüfen und erneut versuchen.";
          showProError(msg);
          activateBtn.textContent = "Pro aktivieren";
        }
      });
    });
  }

  if (deactivateBtn) {
    deactivateBtn.addEventListener("click", () => {
      deactivateBtn.disabled = true;
      deactivateBtn.textContent = "Deaktivierung läuft…";
      chrome.runtime.sendMessage({ type: "DEACTIVATE_LICENSE" }, (response) => {
        deactivateBtn.disabled = false;
        if (!response?.ok) {
          showProError(response?.error || "Deaktivierung fehlgeschlagen. Bitte Internetverbindung prüfen.");
          deactivateBtn.textContent = "Pro deaktivieren";
          return;
        }
        proBadge.textContent = "Free";
        proBadge.className = "pro-badge";
        proStatus.textContent = "Unlock 10 advanced tools: highlight, wait_for_element, get_interactive_elements, click_by_id, type_by_id, click_text, hover, drag_and_drop, handle_dialog, get_markdown";
        proStatus.style.color = "#8A9B91";
        licenseInput.style.display = "block";
        licenseInput.value = "";
        activateBtn.style.display = "block";
        activateBtn.textContent = "Pro aktivieren";
        deactivateBtn.textContent = "Pro deaktivieren";
        deactivateBtn.style.display = "none";
      });
    });
  }
});