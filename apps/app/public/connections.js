import {
  apiFetch,
  appendEmptyRow,
  appendTextCell,
  clearElement,
  requireAuth,
  setFeedback
} from "./common.js?v=13";

const form = document.getElementById("connection-form");
const feedback = document.getElementById("connection-feedback");
const summary = document.getElementById("connections-summary");
const tableBody = document.getElementById("connections-body");
const providerSelect = document.getElementById("provider");
const baseUrlField = document.getElementById("base-url-field");
const baseUrlInput = document.getElementById("baseUrl");
const modelInput = document.getElementById("model");
const docsLink = document.getElementById("provider-docs");

let presets = [];

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") {
      return parsed.error;
    }
    const fieldErrors = parsed.error?.fieldErrors;
    if (fieldErrors) {
      const firstField = Object.keys(fieldErrors)[0];
      if (firstField && fieldErrors[firstField]?.[0]) {
        return `${firstField}: ${fieldErrors[firstField][0]}`;
      }
    }
  } catch {
    return "Connection request failed.";
  }
  return "Connection request failed.";
}

function currentPreset() {
  return presets.find((p) => p.provider === providerSelect.value);
}

function applyPreset() {
  const preset = currentPreset();
  if (!preset) return;
  const isCustom = Boolean(preset.requiresBaseUrl);
  baseUrlField.style.display = isCustom ? "" : "none";
  baseUrlInput.required = isCustom;
  modelInput.placeholder = preset.modelPlaceholder || "model-name";
  if (preset.docsUrl) {
    docsLink.href = preset.docsUrl;
    docsLink.style.display = "";
  } else {
    docsLink.style.display = "none";
  }
}

async function loadProviders() {
  presets = await apiFetch("/api/connections/providers");
  clearElement(providerSelect);
  presets.forEach((preset) => {
    const option = document.createElement("option");
    option.value = preset.provider;
    option.textContent = preset.label;
    providerSelect.appendChild(option);
  });
  applyPreset();
}

function appendActionButton(cell, label, className, handler) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", handler);
  cell.appendChild(button);
  return button;
}

async function loadConnections() {
  const connections = await apiFetch("/api/connections");
  clearElement(tableBody);
  summary.textContent = `${connections.length} connection(s) saved`;
  if (!connections.length) {
    appendEmptyRow(tableBody, 6, "No connections yet. Add one above.");
    return;
  }

  connections.forEach((item) => {
    const row = document.createElement("tr");
    appendTextCell(row, item.provider);
    appendTextCell(row, item.label);
    appendTextCell(row, item.model);
    appendTextCell(row, item.keyLast4 ? `••••${item.keyLast4}` : "-");
    appendTextCell(row, item.isDefault ? "Default" : "");

    const actions = document.createElement("td");
    actions.className = "row-actions";
    appendActionButton(actions, "Test", "secondary", () => testConnection(item.id));
    if (!item.isDefault) {
      appendActionButton(actions, "Make default", "linklike", () => makeDefault(item.id));
    }
    appendActionButton(actions, "Delete", "danger", () => deleteConnection(item.id, item.label || item.provider));
    row.appendChild(actions);
    tableBody.appendChild(row);
  });
}

async function testConnection(id) {
  setFeedback(feedback, "Testing connection...", "info");
  try {
    const result = await apiFetch(`/api/connections/${id}/test`, { method: "POST" });
    if (result.ok) {
      setFeedback(feedback, "Connection works. ✅", "success");
    } else {
      setFeedback(feedback, `Connection failed: ${result.error || "unknown error"}`, "error");
    }
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function makeDefault(id) {
  try {
    await apiFetch(`/api/connections/${id}/default`, { method: "POST" });
    await loadConnections();
    setFeedback(feedback, "Default connection updated.", "success");
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function deleteConnection(id, name) {
  if (!confirm(`Delete connection "${name}"? This cannot be undone.`)) {
    return;
  }
  try {
    await apiFetch(`/api/connections/${id}`, { method: "DELETE" });
    await loadConnections();
    setFeedback(feedback, "Connection deleted.", "success");
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function init() {
  await requireAuth();
  await loadProviders();
  await loadConnections();

  providerSelect?.addEventListener("change", applyPreset);

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const provider = String(data.get("provider") || "");
    const body = {
      provider,
      label: String(data.get("label") || "").trim() || undefined,
      model: String(data.get("model") || "").trim(),
      apiKey: String(data.get("apiKey") || ""),
      isDefault: data.get("isDefault") === "on"
    };
    const baseUrl = String(data.get("baseUrl") || "").trim();
    if (baseUrl) {
      body.baseUrl = baseUrl;
    }
    try {
      await apiFetch("/api/connections", {
        method: "POST",
        body: JSON.stringify(body)
      });
      form.reset();
      applyPreset();
      await loadConnections();
      setFeedback(feedback, "Connection saved.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });
}

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});

