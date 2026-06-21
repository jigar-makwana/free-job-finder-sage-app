import { apiFetch, requireAuth, setFeedback } from "./common.js?v=13";

const statusEl = document.getElementById("mfa-status");
const setupStart = document.getElementById("mfa-setup-start");
const enrollEl = document.getElementById("mfa-enroll");
const recoveryEl = document.getElementById("mfa-recovery");
const enabledActions = document.getElementById("mfa-enabled-actions");
const feedback = document.getElementById("mfa-feedback");
const secretInput = document.getElementById("mfa-secret");
const otpauthInput = document.getElementById("mfa-otpauth");
const recoveryCodesEl = document.getElementById("mfa-recovery-codes");

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") return parsed.error;
  } catch {
    return "Request failed.";
  }
  return "Request failed.";
}

function show(el, on) {
  if (el) el.style.display = on ? "" : "none";
}

function renderState(enabled) {
  if (statusEl) {
    statusEl.textContent = enabled
      ? "Two-factor authentication is ON for this profile."
      : "Two-factor authentication is OFF.";
  }
  show(setupStart, !enabled);
  show(enabledActions, enabled);
  show(enrollEl, false);
  show(recoveryEl, false);
}

async function loadStatus() {
  try {
    const { enabled } = await apiFetch("/api/auth/mfa/status");
    renderState(Boolean(enabled));
  } catch (error) {
    if (statusEl) statusEl.textContent = "";
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function init() {
  await requireAuth();
  await loadStatus();

  document.getElementById("mfa-begin")?.addEventListener("click", async () => {
    setFeedback(feedback, "", "");
    try {
      const { secret, otpauthUri } = await apiFetch("/api/auth/mfa/setup", { method: "POST" });
      if (secretInput) secretInput.value = secret;
      if (otpauthInput) otpauthInput.value = otpauthUri;
      show(setupStart, false);
      show(enrollEl, true);
      document.getElementById("mfa-enable-code")?.focus();
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  document.getElementById("mfa-enroll-cancel")?.addEventListener("click", () => {
    setFeedback(feedback, "", "");
    loadStatus();
  });

  document.getElementById("mfa-enable-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const code = String(new FormData(event.target).get("mfaEnableCode") || "").trim();
    try {
      const { recoveryCodes } = await apiFetch("/api/auth/mfa/enable", {
        method: "POST",
        body: JSON.stringify({ code })
      });
      if (recoveryCodesEl) recoveryCodesEl.textContent = (recoveryCodes || []).join("\n");
      show(enrollEl, false);
      show(recoveryEl, true);
      setFeedback(feedback, "Two-factor auth enabled. Save your recovery codes.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  document.getElementById("mfa-recovery-copy")?.addEventListener("click", async () => {
    if (!recoveryCodesEl?.textContent) return;
    await navigator.clipboard.writeText(recoveryCodesEl.textContent);
    setFeedback(feedback, "Recovery codes copied.", "success");
  });

  document.getElementById("mfa-recovery-done")?.addEventListener("click", () => {
    setFeedback(feedback, "", "");
    loadStatus();
  });

  document.getElementById("mfa-disable-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const code = String(new FormData(event.target).get("mfaDisableCode") || "").trim();
    try {
      await apiFetch("/api/auth/mfa/disable", {
        method: "POST",
        body: JSON.stringify({ code })
      });
      setFeedback(feedback, "Two-factor auth disabled.", "success");
      await loadStatus();
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });
}

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});
