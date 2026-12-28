const SECRET = /authorization|cookie|token|secret|password|license.?key|api.?key/i;
const MODES = Object.freeze({
  off: { action: [0, 0], typing: [0, 0], scroll: [0, 0] },
  fast: { action: [30, 100], typing: [5, 20], scroll: [20, 60] },
  balanced: { action: [100, 350], typing: [20, 65], scroll: [50, 140] },
  cautious: { action: [300, 900], typing: [50, 140], scroll: [120, 300] },
  manual: { action: [0, 0], typing: [0, 0], scroll: [0, 0] },
});

export class HumanizerError extends Error {
  constructor(code, message, { retryable = false, retryAfterMs = 0, details = {} } = {}) {
    super(message);
    this.name = "HumanizerError";
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.details = details;
  }
  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable, retryAfterMs: this.retryAfterMs, details: this.details };
  }
}

export class HumanizerController {
  constructor({ mode = "balanced", seed = 1, testMode = false, sleep = ms => new Promise(r => setTimeout(r, ms)), ratePerMinute = 30, stopOnCaptcha = true, now = () => Date.now() } = {}) {
    if (!MODES[mode]) throw new TypeError(`Unknown humanizer mode: ${mode}`);
    this.mode = mode;
    this.seed = Number(seed) || 1;
    this.testMode = Boolean(testMode);
    this.sleep = sleep;
    this.ratePerMinute = ratePerMinute;
    this.stopOnCaptcha = stopOnCaptcha;
    this.now = now;
    this.events = new Map();
    this.failures = new Map();
    this.backoffUntil = new Map();
    this.circuitUntil = new Map();
    this.challenges = new Map();
    this.tabTails = new Map();
  }
  nextDelay(kind = "action") {
    const [min, max] = MODES[this.mode][kind] || MODES[this.mode].action;
    const x = Math.sin(this.seed++) * 10000;
    return Math.round(min + (x - Math.floor(x)) * (max - min));
  }
  async pause(kind = "action") {
    const ms = this.nextDelay(kind);
    if (!this.testMode && ms > 0) await this.sleep(ms);
    return ms;
  }
  setChallenge(tabId, state) {
    if (state?.blocked && Number(state.confidence || 0) >= 0.8) this.challenges.set(tabId, state);
    else this.challenges.delete(tabId);
  }
  clearChallenge(tabId) { this.challenges.delete(tabId); }
  recordResponse(origin, status, retryAfter = null) {
    if (![403, 429, 503].includes(Number(status))) return;
    const now = this.now();
    const failures = (this.failures.get(origin) || 0) + 1;
    this.failures.set(origin, failures);
    const parsed = parseRetryAfter(retryAfter, now);
    const backoff = parsed || Math.min(60_000, 1000 * (2 ** Math.max(0, failures - 1)));
    this.backoffUntil.set(origin, now + backoff);
    if (failures >= 3) this.circuitUntil.set(origin, now + Math.max(backoff, 30_000));
  }
  recordSuccess(origin) {
    this.failures.delete(origin);
    this.backoffUntil.delete(origin);
  }
  async acquireTab(tabId) {
    const previous = this.tabTails.get(tabId) || Promise.resolve();
    let unlock;
    const current = new Promise(resolve => { unlock = resolve; });
    const tail = previous.then(() => current);
    this.tabTails.set(tabId, tail);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      unlock();
      if (this.tabTails.get(tabId) === tail) this.tabTails.delete(tabId);
    };
  }
  async guard({ tool, tabId, origin, documentId }) {
    const now = this.now();
    if (this.mode === "manual") throw new HumanizerError("HUMAN_ACTION_REQUIRED", "Manual mode requires a human action", { details: { tool, tabId, origin, documentId } });
    const challenge = this.challenges.get(tabId);
    if (this.stopOnCaptcha && challenge) throw new HumanizerError("CAPTCHA_REQUIRED", "Challenge detected; human verification required", { details: { tabId, origin, documentId, state: challenge.state, provider: challenge.provider } });
    const circuitUntil = this.circuitUntil.get(origin) || 0;
    if (circuitUntil > now) throw new HumanizerError("CIRCUIT_OPEN", "Domain circuit breaker is open", { retryable: true, retryAfterMs: circuitUntil - now, details: { origin } });
    const backoffUntil = this.backoffUntil.get(origin) || 0;
    if (backoffUntil > now) throw new HumanizerError("BACKOFF_ACTIVE", "Domain is in Retry-After/backoff", { retryable: true, retryAfterMs: backoffUntil - now, details: { origin } });
    const recent = (this.events.get(origin) || []).filter(value => value > now - 60_000);
    if (recent.length >= this.ratePerMinute) throw new HumanizerError("RATE_LIMITED", "Per-domain mutation rate exceeded", { retryable: true, retryAfterMs: Math.max(1, recent[0] + 60_000 - now), details: { origin, limit: this.ratePerMinute } });
    recent.push(now);
    this.events.set(origin, recent);
    const release = await this.acquireTab(tabId);
    try { await this.pause("action"); return release; } catch (error) { release(); throw error; }
  }
}

function parseRetryAfter(value, now) {
  if (value == null || value === "") return 0;
  if (/^\d+(\.\d+)?$/.test(String(value).trim())) return Math.max(0, Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, SECRET.test(key) ? "[REDACTED]" : redact(child)]));
  return typeof value === "string" ? value.replace(/Bearer\s+[\w.~-]+/g, "Bearer [REDACTED]") : value;
}

export function detectPageState({ text = "", html = "", status = null } = {}) {
  const haystack = `${text} ${html}`.toLowerCase();
  const providerPatterns = [
    ["turnstile", /turnstile|challenges\.cloudflare/], ["recaptcha", /recaptcha|g-recaptcha/], ["hcaptcha", /hcaptcha|h-captcha/],
    ["akamai", /akamai|_abck/], ["datadome", /datadome/], ["perimeterx", /perimeterx|px-captcha/], ["cloudflare", /cf-chl|cloudflare/],
  ];
  const providerMatch = providerPatterns.find(([, pattern]) => pattern.test(haystack));
  const provider = providerMatch?.[0] || null;
  const signals = [];
  if (provider) signals.push(`provider:${provider}`);
  if ([403, 429, 503].includes(Number(status))) signals.push(`http:${status}`);
  const verify = /verify (you are |that you are )?human/.test(haystack);
  const access = /access denied|forbidden/.test(haystack);
  const login = /sign in to continue|log in to continue/.test(haystack);
  const consent = /cookie consent|consent required/.test(haystack);
  if (verify) signals.push("text:verify-human");
  if (access) signals.push("wall:access-denied");
  if (login) signals.push("wall:login");
  if (consent) signals.push("wall:consent");
  const state = provider || verify ? "challenge" : login ? "login_wall" : consent ? "consent_wall" : access || [403, 429, 503].includes(Number(status)) ? "blocked" : "ready";
  const confidence = provider ? (verify || status === 403 ? 0.99 : 0.92) : verify ? 0.9 : state === "ready" ? 0 : 0.8;
  return { state, provider, confidence, signals, recommendedAction: state === "challenge" ? "request_human" : state === "ready" ? "continue" : "stop_and_review", blocked: state !== "ready" };
}

function hash(value) { let result = 2166136261; for (const char of value) result = Math.imul(result ^ char.charCodeAt(0), 16777619); return (result >>> 0).toString(36); }
export function documentIdentity({ tabId, origin, url, documentId }) { return `doc_${hash([tabId, origin, url, documentId].join("|"))}`; }
function nodeKey(node) { return String(node.key || [node.role, node.name, node.href].join("|")); }
export function semanticSnapshot(nodes, { maxChars = 12000, maxNodes = 200, cursor = "0" } = {}) {
  const start = Math.max(0, Number(cursor) || 0), output = []; let chars = 0, index = start;
  for (; index < nodes.length && output.length < maxNodes; index++) {
    const node = redact({ ...nodes[index], value: nodes[index].sensitive ? "[REDACTED]" : nodes[index].value, ref: `@${hash(nodeKey(nodes[index]))}` });
    const size = JSON.stringify(node).length;
    if (chars + size > maxChars) break;
    output.push(node); chars += size;
  }
  return { nodes: output, cursor: index < nodes.length ? String(index) : null, truncated: index < nodes.length };
}
export function reconnectDelay(attempt, { base = 500, max = 30000, seed = Math.random() * 1e9 } = {}) { const x = Math.sin(seed + attempt) * 10000, jitter = x - Math.floor(x); return Math.round(Math.min(max, base * (2 ** attempt)) * (0.75 + jitter * 0.5)); }

const LICENSE_LEGACY_LOCAL_KEYS = [
  "proLicenseKey", "proLicenseValid", "proLicenseMeta", "proLicenseLastValidated",
  "proLicenseInstanceName", "proLicenseInstanceId",
];
const LICENSE_LEGACY_SYNC_KEYS = ["proLicenseKey", "proLicenseInstanceName", "proLicenseInstanceId"];
const LICENSE_LOCAL_KEYS = ["proLicenseLocal", ...LICENSE_LEGACY_LOCAL_KEYS];
const LICENSE_SYNC_KEYS = ["proLicenseSync", ...LICENSE_LEGACY_SYNC_KEYS];

export function isAmbiguousLicenseHttpStatus(status) {
  return Number(status) >= 500 || [408, 425, 429].includes(Number(status));
}

export function licenseDeactivationOutcome(response) {
  if (response?.deactivated === true) return { ok: true, keepPending: false };
  if (response?.deactivated === false) return { ok: false, keepPending: false };
  return { ok: false, keepPending: true };
}

export function licenseActivationOutcome(activation, fallbackInstanceId = null) {
  const valid = Boolean(activation?.activated || activation?.valid);
  const instanceId = activation?.instance?.id || fallbackInstanceId || null;
  if (!valid) return { ok: false, code: "LICENSE_ACTIVATION_REJECTED", keepPending: false, instanceId: null };
  if (!instanceId) return { ok: false, code: "LICENSE_ACTIVATION_RESPONSE_INCOMPLETE", keepPending: true, instanceId: null };
  return { ok: true, code: null, keepPending: false, instanceId };
}

export function licenseMutationGuard({ pendingOperation, currentKey, newKey, currentValid = false, currentInstanceId = null, legacyActivation = false }) {
  if (pendingOperation) return { ok: false, code: "LICENSE_OPERATION_RECOVERY_REQUIRED" };
  if ((currentValid || currentInstanceId || legacyActivation) && currentKey && newKey && currentKey !== newKey) {
    return { ok: false, code: "LICENSE_SWITCH_REQUIRES_DEACTIVATION" };
  }
  return { ok: true };
}

export function licenseDeactivationGuard({ key, instanceId, legacyActivation = false }) {
  if (key && !instanceId) return { ok: false, code: "LICENSE_INSTANCE_ID_MISSING", legacy: Boolean(legacyActivation) };
  return { ok: true };
}

export class OperationQueue {
  constructor() { this.tail = Promise.resolve(); }
  run(operation) {
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => {});
    return result;
  }
}

/** Keep one atomic license record locally. Chrome Sync stores only the
 * entitlement key; LemonSqueezy device identity must never sync across devices. */
export class LicenseStore {
  constructor({ local, sync, createId = () => crypto.randomUUID(), now = () => Date.now() }) {
    this.local = local;
    this.sync = sync;
    this.createId = createId;
    this.now = now;
    this.state = null;
  }

  async load() {
    const [localData, syncData] = await Promise.all([
      this.local.get(LICENSE_LOCAL_KEYS),
      this.sync.get(LICENSE_SYNC_KEYS).catch(() => ({})),
    ]);
    const hasAtomicLocalRecord = Object.prototype.hasOwnProperty.call(localData, "proLicenseLocal")
      && localData.proLicenseLocal && typeof localData.proLicenseLocal === "object";
    const localRecord = hasAtomicLocalRecord ? localData.proLicenseLocal : null;
    const legacyKey = localData.proLicenseKey || null;
    const syncRecord = syncData.proLicenseSync?.key
      ? syncData.proLicenseSync
      : syncData.proLicenseKey ? { version: 1, key: syncData.proLicenseKey, updatedAt: 0 } : null;
    const source = localRecord ? "local" : legacyKey ? "legacy" : syncRecord ? "sync" : "empty";
    const key = source === "local" ? localRecord.key || null : legacyKey || syncRecord?.key || null;
    const freshInstanceName = () => `browsermcp-${this.createId()}`;
    const instanceName = source === "local"
      ? localRecord.instanceName || freshInstanceName()
      : source === "legacy"
        ? localData.proLicenseInstanceName || freshInstanceName()
        : freshInstanceName();
    const instanceId = source === "local"
      ? localRecord.instanceId || null
      : source === "legacy"
        ? localData.proLicenseInstanceId || null
        : null;
    const legacyActivation = source === "local"
      ? Boolean(localRecord.legacyActivation)
      : source === "legacy" && Boolean(localData.proLicenseValid) && !instanceId;
    this.state = {
      key,
      instanceName,
      instanceId,
      valid: source === "local" ? Boolean(localRecord.valid) : source === "legacy" ? Boolean(localData.proLicenseValid) : false,
      validatedAt: source === "local" ? localRecord.validatedAt || 0 : source === "legacy" ? localData.proLicenseLastValidated || 0 : 0,
      legacyActivation,
      pendingOperation: source === "local" ? localRecord.pendingOperation || null : null,
    };
    await this.persist();
    await this.local.remove(LICENSE_LEGACY_LOCAL_KEYS);
    await this.sync.remove(LICENSE_LEGACY_SYNC_KEYS).catch(() => {});
    return { ...this.state };
  }

  async persist() {
    const updatedAt = this.now();
    await this.local.set({
      proLicenseLocal: {
        version: 1,
        key: this.state.key,
        valid: Boolean(this.state.valid),
        validatedAt: this.state.validatedAt || 0,
        instanceName: this.state.instanceName,
        instanceId: this.state.instanceId || null,
        legacyActivation: Boolean(this.state.legacyActivation),
        pendingOperation: this.state.pendingOperation || null,
        updatedAt,
      },
    });
    if (this.state.key) {
      await this.sync.set({ proLicenseSync: { version: 1, key: this.state.key, updatedAt } }).catch(() => {});
    } else {
      await this.sync.remove(["proLicenseSync"]).catch(() => {});
    }
  }

  async saveActivation({ key, instanceId = null, valid, validatedAt = Date.now() }) {
    if (!this.state) await this.load();
    this.state = {
      ...this.state, key, instanceId, valid: Boolean(valid), validatedAt,
      legacyActivation: false, pendingOperation: null,
    };
    await this.persist();
    return { ...this.state };
  }

  async saveValidation({ valid, instanceId = this.state?.instanceId || null, validatedAt = Date.now() }) {
    if (!this.state) await this.load();
    this.state = { ...this.state, valid: Boolean(valid), instanceId, validatedAt };
    await this.persist();
    return { ...this.state };
  }

  async beginOperation({ type, key, operationId }) {
    if (!this.state) await this.load();
    this.state = {
      ...this.state,
      key: key || this.state.key,
      pendingOperation: { type, key, operationId, startedAt: this.now() },
    };
    await this.persist();
    return { ...this.state.pendingOperation };
  }

  async clearOperation() {
    if (!this.state) await this.load();
    this.state = { ...this.state, pendingOperation: null };
    await this.persist();
  }

  async clear() {
    await Promise.all([
      this.local.remove(LICENSE_LOCAL_KEYS),
      this.sync.remove(LICENSE_SYNC_KEYS).catch(() => {}),
    ]);
    this.state = null;
  }
}
