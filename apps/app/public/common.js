const TOKEN_KEY = "sage-auth-token";
const USER_KEY = "sage-auth-user";
const SESSION_STARTED_KEY = "sage-auth-session-started-at";

const authReadyResolvers = [];
let authInitialized = false;
let activityIntervalId = null;

function parseUser(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function getStoredAuth() {
  return {
    token: localStorage.getItem(TOKEN_KEY),
    user: parseUser(localStorage.getItem(USER_KEY))
  };
}

function setStoredAuth(token, user) {
  const previousToken = localStorage.getItem(TOKEN_KEY);
  const previousUser = parseUser(localStorage.getItem(USER_KEY));
  const sameSession = previousToken === token && previousUser?.id === user?.id;
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  if (!sameSession || !validSessionStartedAt(localStorage.getItem(SESSION_STARTED_KEY))) {
    localStorage.setItem(SESSION_STARTED_KEY, new Date().toISOString());
  }
}

function clearStoredAuth() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(SESSION_STARTED_KEY);
}

function validSessionStartedAt(raw) {
  if (!raw) return false;
  const time = new Date(raw).getTime();
  return Number.isFinite(time) && time <= Date.now() + 1000;
}

export function authSessionStartedAt() {
  const current = localStorage.getItem(SESSION_STARTED_KEY);
  if (validSessionStartedAt(current)) return current;
  const startedAt = new Date().toISOString();
  localStorage.setItem(SESSION_STARTED_KEY, startedAt);
  return startedAt;
}

/** The stored bearer token, for callers that need raw XHR (e.g. upload progress). */
export function authToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function setFeedback(element, message, type = "info") {
  if (!element) return;
  if (!message) {
    element.className = "feedback";
    element.textContent = "";
    return;
  }
  element.className = `feedback show ${type}`;
  element.textContent = message;
}

export function clearElement(element) {
  if (!element) return;
  element.replaceChildren();
}

export function appendTextCell(row, value, fallback = "-") {
  const cell = document.createElement("td");
  const text = value === null || value === undefined || value === "" ? fallback : String(value);
  cell.textContent = text;
  row.appendChild(cell);
  return cell;
}

export function appendStatusCell(row, value) {
  const cell = document.createElement("td");
  const pill = document.createElement("span");
  pill.className = "status-pill";
  pill.textContent = value === null || value === undefined || value === "" ? "-" : String(value);
  cell.appendChild(pill);
  row.appendChild(cell);
  return cell;
}

function safeExternalUrl(raw) {
  const value = String(raw || "");
  try {
    const parsed = new URL(value, window.location.href);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return parsed.toString();
  } catch {
    return "";
  }
}

export function appendLinkCell(row, href, label, fallback = "-") {
  const cell = document.createElement("td");
  const value = safeExternalUrl(href);
  if (value) {
    const link = document.createElement("a");
    link.href = value;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = label || value;
    cell.appendChild(link);
  } else {
    cell.textContent = fallback;
  }
  row.appendChild(cell);
  return cell;
}

export function appendInternalLinkCell(row, href, label) {
  const cell = document.createElement("td");
  const link = document.createElement("a");
  link.href = href;
  link.textContent = label;
  cell.appendChild(link);
  row.appendChild(cell);
  return cell;
}

export function appendEmptyRow(tbody, columnCount, message) {
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = columnCount;
  cell.className = "muted";
  cell.textContent = message;
  row.appendChild(cell);
  tbody.appendChild(row);
  return row;
}

export function appendChatMessage(container, role, content) {
  const node = document.createElement("div");
  node.className = `chat-item ${role}`;

  const roleEl = document.createElement("div");
  roleEl.className = "chat-role";
  roleEl.textContent = role || "message";

  const contentEl = document.createElement("div");
  contentEl.textContent = content || "";

  node.append(roleEl, contentEl);
  container.appendChild(node);
  return node;
}

function humanizeReason(reason) {
  return String(reason || "route_not_reported")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function humanizeLocalBackend(backend) {
  if (backend === "llama_cpp") return "llama.cpp";
  if (backend === "ollama") return "Ollama";
  return String(backend || "local");
}

export function setRouteStatus(element, result) {
  if (!element) return;
  clearElement(element);

  const route = result?.route || "local";
  const routeChip = document.createElement("span");
  routeChip.className = `route-chip route-${route}`;
  routeChip.textContent = `Route: ${route}`;

  const reason = document.createElement("span");
  reason.className = "route-reason";
  reason.textContent = humanizeReason(result?.reason);

  const memory = document.createElement("span");
  memory.className = "route-memory";
  const memoryCount = Number(result?.memoryCount || 0);
  memory.textContent = result?.memoryUsed
    ? `Semantic memory used: ${memoryCount}`
    : "No semantic memory used";

  const children = [routeChip, reason];
  if (route === "local" && result?.localBackend) {
    const localBackend = document.createElement("span");
    localBackend.className = "route-memory";
    localBackend.textContent = result?.localModel
      ? `Local backend: ${humanizeLocalBackend(result.localBackend)} (${result.localModel})`
      : `Local backend: ${humanizeLocalBackend(result.localBackend)}`;
    children.push(localBackend);
  }
  if (result?.cached) {
    const cached = document.createElement("span");
    cached.className = "route-chip route-cached";
    cached.textContent = "Cached";
    children.push(cached);
  }
  children.push(memory);

  const savedCount = Number(result?.savedMemoryCount || 0);
  if (savedCount > 0) {
    const saved = document.createElement("span");
    saved.className = "route-memory";
    saved.textContent = `Saved memory: ${savedCount}`;
    children.push(saved);
  }

  element.append(...children);
}

function updateUserBanner(user) {
  const userDisplay = document.getElementById("user-display");
  if (!userDisplay) return;
  userDisplay.textContent = user ? `Signed in as ${user.displayName}` : "Not signed in";
}

function updateActivityMeter(text) {
  const meter = document.getElementById("active-user-meter");
  if (!meter) return;
  meter.textContent = text;
}

async function refreshActivityMeter() {
  try {
    await apiFetch("/api/activity/ping", { method: "POST" });
    const summary = await apiFetch("/api/activity/summary");
    updateActivityMeter(
      `Active users: ${summary.activeUsers} | AI share: ${summary.estimatedPerUserAiShare}/${summary.aiTotalCapacity}`
    );
  } catch {
    updateActivityMeter("Active users: -");
  }
}

function startActivityLoop() {
  if (activityIntervalId) {
    clearInterval(activityIntervalId);
  }
  void refreshActivityMeter();
  activityIntervalId = setInterval(() => {
    void refreshActivityMeter();
  }, 30000);
}

function stopActivityLoop() {
  if (activityIntervalId) {
    clearInterval(activityIntervalId);
    activityIntervalId = null;
  }
  updateActivityMeter("Active users: -");
}

function activateNav() {
  const current = location.pathname.split("/").pop() || "index.html";
  document.querySelectorAll("nav a").forEach((link) => {
    const target = link.getAttribute("href") || "";
    link.classList.toggle("active", target === current || (current === "" && target === "index.html"));
  });
}

function ensureAdminNavLink() {
  const nav = document.querySelector("nav");
  if (!nav) return null;
  let link = nav.querySelector('a[href="admin.html"]');
  if (!link) {
    link = document.createElement("a");
    link.href = "admin.html";
    link.textContent = "Admin";
    link.hidden = true;
    nav.appendChild(link);
  }
  return link;
}

function hideAdminNav() {
  const link = ensureAdminNavLink();
  if (link) {
    link.hidden = true;
  }
}

async function refreshAdminNav() {
  const link = ensureAdminNavLink();
  if (!link) return;
  try {
    // Any authenticated user may open the admin page (read-only observability);
    // full admins additionally see user/account/audit sections. /me returns 200
    // for any signed-in user, so a successful call means "show the link".
    await apiFetch("/api/admin/me");
    link.hidden = false;
  } catch {
    link.hidden = true;
  }
  activateNav();
}

export async function apiFetch(path, options = {}, parseAs = "json") {
  const { token } = getStoredAuth();
  const headers = {
    ...(options.headers || {})
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(path, {
    ...options,
    headers
  });

  if (!res.ok) {
    if (res.status === 401) {
      clearStoredAuth();
      stopActivityLoop();
      showAuthModal();
    }
    let details = "Request failed";
    try {
      const body = await res.json();
      details = JSON.stringify(body);
    } catch {
      details = await res.text();
    }
    throw new Error(details || "Request failed");
  }

  if (parseAs === "blob") {
    return res.blob();
  }
  if (parseAs === "text") {
    return res.text();
  }
  return res.json();
}

/**
 * Like apiFetch but returns the raw Response (for streaming bodies). Adds the
 * auth header and handles 401 the same way; the caller reads response.body.
 */
export async function apiFetchRaw(path, options = {}) {
  const { token } = getStoredAuth();
  const headers = { ...(options.headers || {}) };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(path, { ...options, headers });
  if (!res.ok) {
    if (res.status === 401) {
      clearStoredAuth();
      stopActivityLoop();
      showAuthModal();
    }
    let details = "Request failed";
    try {
      details = JSON.stringify(await res.json());
    } catch {
      details = await res.text();
    }
    throw new Error(details || "Request failed");
  }
  return res;
}

/**
 * Read a newline-delimited JSON stream from a Response, invoking `onObject` for
 * each parsed line. Resolves when the stream ends.
 */
export async function readNdjsonStream(response, onObject) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) onObject(JSON.parse(line));
    }
  }
  const tail = buffer.trim();
  if (tail) onObject(JSON.parse(tail));
}

export async function loadLocalAiBackends() {
  return apiFetch("/api/ai/backends");
}

function localBackendOptionLabel(item) {
  return `${item.label} (${item.model})${item.isDefault ? " - default" : ""}`;
}

export function populateAiTargetSelect(
  select,
  backendPayload,
  { includeDefaultOption = true, defaultOptionLabel = "", cloudConnections = [], selectedValue } = {}
) {
  if (!select || !backendPayload) return;

  const currentValue = selectedValue !== undefined ? selectedValue : select.value;
  clearElement(select);
  const localBackends = Array.isArray(backendPayload.localBackends) ? backendPayload.localBackends : [];
  const defaultLocal =
    localBackends.find((item) => item.id === backendPayload.defaultLocalBackend) ||
    localBackends.find((item) => item.isDefault) ||
    localBackends[0] ||
    null;

  if (includeDefaultOption) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent =
      defaultOptionLabel || (defaultLocal ? `Local (default: ${localBackendOptionLabel(defaultLocal)})` : "Local (default)");
    select.appendChild(option);
  }

  localBackends.forEach((item) => {
    const option = document.createElement("option");
    option.value = `local:${item.id}`;
    option.textContent = `Local: ${localBackendOptionLabel(item)}`;
    select.appendChild(option);
  });

  cloudConnections.forEach((conn) => {
    const option = document.createElement("option");
    option.value = `cloud:${conn.id}`;
    const name = conn.label ? `${conn.label} (${conn.provider})` : `${conn.provider} - ${conn.model}`;
    option.textContent = `Cloud: ${name}${conn.isDefault ? " - default" : ""}`;
    select.appendChild(option);
  });

  if (currentValue && Array.from(select.options).some((option) => option.value === currentValue)) {
    select.value = currentValue;
  }
}

export function parseAiTargetSelection(value) {
  const raw = String(value || "");
  if (raw.startsWith("cloud:")) {
    const connectionId = raw.slice(6);
    return connectionId ? { connectionId } : {};
  }
  if (raw === "local:ollama" || raw === "local:llama_cpp") {
    return { localBackend: raw.slice(6) };
  }
  return {};
}

export function parseUrlsFromText(text) {
  const matches = String(text || "").match(/https?:\/\/[^\s)]+/gi) || [];
  return Array.from(new Set(matches.map((item) => item.trim())));
}

function showAuthModal() {
  const modal = document.getElementById("auth-modal");
  if (modal) {
    modal.classList.add("show");
  }
}

function hideAuthModal() {
  const modal = document.getElementById("auth-modal");
  if (modal) {
    modal.classList.remove("show");
  }
}

function formatAuthError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (parsed.error) {
      if (typeof parsed.error === "string") {
        return parsed.error;
      }
      const fieldErrors = parsed.error.fieldErrors;
      if (fieldErrors) {
        const firstField = Object.keys(fieldErrors)[0];
        if (firstField && fieldErrors[firstField]?.[0]) {
          return fieldErrors[firstField][0];
        }
      }
    }
  } catch {
    return "Authentication failed.";
  }
  return "Authentication failed.";
}

function setupAuthForms() {
  if (authInitialized) {
    return;
  }
  authInitialized = true;

  const loginForm = document.getElementById("login-form");
  const signupForm = document.getElementById("signup-form");
  const authFeedback = document.getElementById("auth-feedback");
  const authColumns = document.querySelector("#auth-modal .auth-columns");

  function resolveAuthWaiters(user) {
    while (authReadyResolvers.length > 0) {
      const resolve = authReadyResolvers.shift();
      try {
        resolve?.(user);
      } catch {
        // Ignore one broken waiter; other page modules still need to resume.
      }
    }
  }

  // Finish a successful auth (initial or post-MFA): persist token, update UI,
  // resolve any pending requireAuth() promise.
  const finalizeAuth = (result) => {
    setStoredAuth(result.token, result.user);
    updateUserBanner(result.user);
    startActivityLoop();
    void refreshAdminNav();
    resetMfaStep();
    hideAuthModal();
    setFeedback(authFeedback, "", "");
    resolveAuthWaiters(result.user);
  };

  // Restore the modal to the username/passcode view, hiding the MFA step.
  function resetMfaStep() {
    const mfaForm = document.getElementById("mfa-step-form");
    if (mfaForm) mfaForm.style.display = "none";
    if (authColumns) authColumns.style.display = "";
  }

  // Build (once) and show the second-factor prompt, swapping out the
  // username/passcode columns until the user verifies or cancels.
  const showMfaStep = (mfaToken) => {
    let mfaForm = document.getElementById("mfa-step-form");
    if (!mfaForm) {
      mfaForm = document.createElement("form");
      mfaForm.id = "mfa-step-form";
      mfaForm.innerHTML = `
        <h3>Two-factor authentication</h3>
        <p class="muted">Enter the 6-digit code from your authenticator app, or a recovery code.</p>
        <label for="mfa-step-code">Code</label>
        <input id="mfa-step-code" name="mfaCode" autocomplete="one-time-code" inputmode="text" required />
        <div class="actions" style="margin-top: 10px;">
          <button type="submit">Verify</button>
          <button type="button" id="mfa-step-cancel" class="linklike">Cancel</button>
        </div>`;
      authColumns?.parentElement?.insertBefore(mfaForm, authColumns);

      mfaForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const code = String(new FormData(mfaForm).get("mfaCode") || "").trim();
        try {
          const result = await apiFetch("/api/auth/mfa/verify", {
            method: "POST",
            body: JSON.stringify({ mfaToken: mfaForm.dataset.token || "", code })
          });
          finalizeAuth(result);
        } catch (error) {
          setFeedback(authFeedback, formatAuthError(error), "error");
        }
      });

      document.getElementById("mfa-step-cancel")?.addEventListener("click", () => {
        resetMfaStep();
        setFeedback(authFeedback, "", "");
      });
    }

    mfaForm.dataset.token = mfaToken;
    mfaForm.style.display = "";
    if (authColumns) authColumns.style.display = "none";
    const codeInput = document.getElementById("mfa-step-code");
    if (codeInput) {
      codeInput.value = "";
      codeInput.focus();
    }
  };

  loginForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(loginForm);
    try {
      const result = await apiFetch("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          displayName: String(form.get("loginDisplayName") || ""),
          passcode: String(form.get("loginPasscode") || "")
        })
      });
      if (result.mfaRequired) {
        setFeedback(authFeedback, "", "");
        showMfaStep(result.mfaToken);
        return;
      }
      finalizeAuth(result);
    } catch (error) {
      setFeedback(authFeedback, formatAuthError(error), "error");
    }
  });

  signupForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(signupForm);
    try {
      const result = await apiFetch("/api/auth/signup", {
        method: "POST",
        body: JSON.stringify({
          displayName: String(form.get("signupDisplayName") || ""),
          passcode: String(form.get("signupPasscode") || "")
        })
      });
      setStoredAuth(result.token, result.user);
      updateUserBanner(result.user);
      startActivityLoop();
      void refreshAdminNav();
      hideAuthModal();
      setFeedback(authFeedback, "", "");
      resolveAuthWaiters(result.user);
    } catch (error) {
      setFeedback(authFeedback, formatAuthError(error), "error");
    }
  });

  const logoutButton = document.getElementById("logout-button");
  logoutButton?.addEventListener("click", () => {
    clearStoredAuth();
    stopActivityLoop();
    hideAdminNav();
    showAuthModal();
    updateUserBanner(null);
  });
}

export async function requireAuth() {
  activateNav();
  setupAuthForms();

  const auth = getStoredAuth();
  if (auth.token) {
    try {
      const me = await apiFetch("/api/auth/me");
      setStoredAuth(auth.token, me);
      updateUserBanner(me);
      startActivityLoop();
      void refreshAdminNav();
      hideAuthModal();
      return me;
    } catch {
      clearStoredAuth();
      stopActivityLoop();
    }
  }

  showAuthModal();
  hideAdminNav();
  return new Promise((resolve) => {
    authReadyResolvers.push(resolve);
  });
}

export async function downloadFromApi(path, filename) {
  const blob = await apiFetch(path, { method: "GET" }, "blob");
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read file"));
    reader.readAsText(file);
  });
}

export function readFileAsArrayBuffer(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read file"));
    reader.readAsArrayBuffer(file);
  });
}
