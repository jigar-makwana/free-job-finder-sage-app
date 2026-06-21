import {
  apiFetch,
  appendChatMessage,
  appendStatusCell,
  appendTextCell,
  clearElement,
  downloadFromApi,
  loadLocalAiBackends,
  parseAiTargetSelection,
  populateAiTargetSelect,
  readFileAsText,
  requireAuth,
  setFeedback,
  setRouteStatus
} from "./common.js?v=13";

const filters = {
  status: "",
  priority: "",
  company: "",
  title: ""
};

const form = document.getElementById("opportunity-form");
const submitButton = document.getElementById("submit-opportunity");
const formFeedback = document.getElementById("form-feedback");
const appFeedback = document.getElementById("app-feedback");
const submitLabel = submitButton?.textContent || "Add Opportunity";

const aiLog = document.getElementById("dashboard-ai-log");
const aiForm = document.getElementById("dashboard-ai-form");
const aiFeedback = document.getElementById("dashboard-ai-feedback");
const aiSendButton = document.getElementById("dashboard-ai-send");
const aiRouteStatus = document.getElementById("dashboard-ai-route");
const aiModelSelect = document.getElementById("dashboard-ai-model");
const aiSendLabel = aiSendButton?.textContent || "Send to AI";

function setSubmitLoading(loading) {
  if (!submitButton) return;
  if (loading) {
    submitButton.disabled = true;
    submitButton.innerHTML = '<span class="spinner"></span> Saving...';
    return;
  }
  submitButton.disabled = false;
  submitButton.textContent = submitLabel;
}

function setAiSending(loading) {
  if (!aiSendButton) return;
  if (loading) {
    aiSendButton.disabled = true;
    aiSendButton.innerHTML = '<span class="spinner"></span> Thinking...';
    return;
  }
  aiSendButton.disabled = false;
  aiSendButton.textContent = aiSendLabel;
}

function normalizeUrl(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (value.includes(".")) return `https://${value}`;
  return value;
}

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") {
      return parsed.details ? `${parsed.error}: ${parsed.details}` : parsed.error;
    }
    const fields = parsed.error?.fieldErrors;
    if (fields) {
      const first = Object.keys(fields)[0];
      if (first && fields[first]?.[0]) {
        return `${first}: ${fields[first][0]}`;
      }
    }
  } catch {
    return "Action failed. Please review inputs.";
  }
  return "Action failed. Please review inputs.";
}

function renderAiLog(messages) {
  clearElement(aiLog);
  if (!messages.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No dashboard AI messages yet.";
    aiLog.appendChild(empty);
    return;
  }
  messages.forEach((item) => {
    appendChatMessage(aiLog, item.role, item.content);
  });
  aiLog.scrollTop = aiLog.scrollHeight;
}

async function loadAiMemory() {
  const memory = await apiFetch("/api/ai/memory?scope=dashboard");
  renderAiLog(memory);
}

async function loadOpportunities() {
  const opportunities = await apiFetch("/api/opportunities");

  const filtered = opportunities.filter((opp) => {
    if (filters.status && opp.status !== filters.status) return false;
    if (filters.priority && opp.priority !== filters.priority) return false;
    if (filters.company && !String(opp.company || "").toLowerCase().includes(filters.company)) return false;
    if (filters.title && !String(opp.title || "").toLowerCase().includes(filters.title)) return false;
    return true;
  });

  const summary = document.getElementById("pipeline-summary");
  summary.textContent = `${filtered.length} of ${opportunities.length} opportunities`;

  const tbody = document.getElementById("opportunity-list");
  clearElement(tbody);
  filtered.forEach((opp) => {
    const row = document.createElement("tr");
    appendTextCell(row, opp.company);
    appendTextCell(row, opp.title);
    appendStatusCell(row, opp.status);
    appendTextCell(row, opp.priority);
    appendTextCell(row, opp.nextAction);
    tbody.appendChild(row);
  });
}

async function handleCsvImport(file) {
  const csv = await readFileAsText(file);
  const result = await apiFetch("/api/import/csv", {
    method: "POST",
    body: JSON.stringify({ csv })
  });
  await loadOpportunities();
  setFeedback(appFeedback, `Loaded CSV. Added ${result.createdCount} opportunities.`, "success");
}

async function handleJsonImport(file) {
  const raw = await readFileAsText(file);
  const payload = JSON.parse(raw);
  await apiFetch("/api/import/json", {
    method: "POST",
    body: JSON.stringify(payload)
  });
  await loadOpportunities();
  setFeedback(appFeedback, "JSON backup loaded successfully.", "success");
}

async function handleAiFileImport(file, localBackend) {
  let content = await readFileAsText(file);
  if (file.name.toLowerCase().endsWith(".xlsx") || file.name.toLowerCase().endsWith(".xls")) {
    content = await readExcelAsCsv(file);
  }
  const result = await apiFetch("/api/ai/import-file", {
    method: "POST",
    body: JSON.stringify({
      fileName: file.name,
      content,
      scope: "dashboard",
      ...(localBackend ? { localBackend } : {})
    })
  });
  await loadOpportunities();
  await loadAiMemory();
  setFeedback(
    aiFeedback,
    `AI parsed ${file.name} and created ${result.createdCount} opportunities.`,
    "success"
  );
}

async function loadDashboardAiModels() {
  if (!aiModelSelect) return;
  try {
    populateAiTargetSelect(aiModelSelect, await loadLocalAiBackends());
  } catch {
    // Leave the existing default option in place.
  }
}

function readExcelAsCsv(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = new Uint8Array(reader.result);
        const workbook = XLSX.read(data, { type: "array" });
        const sheetName = workbook.SheetNames[0];
        if (!sheetName) {
          reject(new Error("No worksheet found in Excel file"));
          return;
        }
        const sheet = workbook.Sheets[sheetName];
        const csv = XLSX.utils.sheet_to_csv(sheet);
        resolve(csv);
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Failed to parse Excel file"));
      }
    };
    reader.onerror = () => reject(new Error("Could not read Excel file"));
    reader.readAsArrayBuffer(file);
  });
}

function wireFilters() {
  document.getElementById("filter-status")?.addEventListener("change", (event) => {
    filters.status = event.target.value;
    loadOpportunities().catch((error) => setFeedback(appFeedback, parseApiError(error), "error"));
  });

  document.getElementById("filter-priority")?.addEventListener("change", (event) => {
    filters.priority = event.target.value;
    loadOpportunities().catch((error) => setFeedback(appFeedback, parseApiError(error), "error"));
  });

  document.getElementById("filter-company")?.addEventListener("input", (event) => {
    filters.company = event.target.value.toLowerCase();
    loadOpportunities().catch((error) => setFeedback(appFeedback, parseApiError(error), "error"));
  });

  document.getElementById("filter-title")?.addEventListener("input", (event) => {
    filters.title = event.target.value.toLowerCase();
    loadOpportunities().catch((error) => setFeedback(appFeedback, parseApiError(error), "error"));
  });
}

function wireTopActions() {
  const csvInput = document.getElementById("import-csv-input");
  const jsonInput = document.getElementById("import-json-input");

  document.getElementById("import-csv-button")?.addEventListener("click", () => {
    csvInput.click();
  });

  document.getElementById("import-json-button")?.addEventListener("click", () => {
    jsonInput.click();
  });

  csvInput?.addEventListener("change", async () => {
    if (!csvInput.files?.[0]) return;
    try {
      await handleCsvImport(csvInput.files[0]);
    } catch (error) {
      setFeedback(appFeedback, parseApiError(error), "error");
    } finally {
      csvInput.value = "";
    }
  });

  jsonInput?.addEventListener("change", async () => {
    if (!jsonInput.files?.[0]) return;
    try {
      await handleJsonImport(jsonInput.files[0]);
    } catch (error) {
      setFeedback(appFeedback, parseApiError(error), "error");
    } finally {
      jsonInput.value = "";
    }
  });
}

function wireBottomActions() {
  document.getElementById("download-csv-button")?.addEventListener("click", async () => {
    await downloadFromApi("/api/opportunities/export.csv", "opportunities.csv");
  });

  document.getElementById("download-json-button")?.addEventListener("click", async () => {
    await downloadFromApi("/api/backup", "backup.json");
  });

  document.getElementById("clean-dummy-button")?.addEventListener("click", async () => {
    if (!confirm("Clean dummy/test/demo entries?")) return;
    try {
      const result = await apiFetch("/api/cleanup-dummy", { method: "POST" });
      await loadOpportunities();
      setFeedback(
        appFeedback,
        `Removed ${result.removed.opportunities} opportunities and ${result.removed.companies} companies.`,
        "success"
      );
    } catch (error) {
      setFeedback(appFeedback, parseApiError(error), "error");
    }
  });
}

function wireForm() {
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    setSubmitLoading(true);
    setFeedback(formFeedback, "Saving opportunity...", "info");

    try {
      const data = new FormData(form);
      await apiFetch("/api/opportunities", {
        method: "POST",
        body: JSON.stringify({
          company: String(data.get("company") || ""),
          title: String(data.get("title") || ""),
          status: String(data.get("status") || ""),
          priority: String(data.get("priority") || ""),
          jobUrl: normalizeUrl(String(data.get("jobUrl") || "")),
          location: String(data.get("location") || ""),
          nextAction: String(data.get("nextAction") || ""),
          nextActionDue: String(data.get("nextActionDue") || ""),
          decisionNotes: String(data.get("decisionNotes") || ""),
          responseDate: String(data.get("responseDate") || "")
        })
      });
      form.reset();
      await loadOpportunities();
      setFeedback(formFeedback, "Opportunity added.", "success");
    } catch (error) {
      setFeedback(formFeedback, parseApiError(error), "error");
    } finally {
      setSubmitLoading(false);
    }
  });
}

function wireDashboardAi() {
  const aiFileInput = document.getElementById("dashboard-ai-file-input");

  aiForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const formData = new FormData(aiForm);
    const message = String(formData.get("dashboardAiMessage") || "").trim();
    if (!message) {
      return;
    }
    setAiSending(true);
    setFeedback(aiFeedback, "Sending message to edge AI...", "info");
    try {
      const selectedTarget = String(formData.get("dashboardAiModel") || "");
      const selection = parseAiTargetSelection(selectedTarget);
      const result = await apiFetch("/api/ai/chat", {
        method: "POST",
        body: JSON.stringify({
          message,
          scope: "dashboard",
          includeRecentOpportunities: true,
          ...selection
        })
      });
      setRouteStatus(aiRouteStatus, result);
      aiForm.reset();
      if (aiModelSelect) aiModelSelect.value = selectedTarget;
      await loadAiMemory();
      setFeedback(aiFeedback, `AI replied via ${result.route || "local"}.`, "success");
    } catch (error) {
      setFeedback(aiFeedback, parseApiError(error), "error");
    } finally {
      setAiSending(false);
    }
  });

  document.getElementById("dashboard-ai-upload")?.addEventListener("click", () => {
    aiFileInput.click();
  });

  aiFileInput?.addEventListener("change", async () => {
    if (!aiFileInput.files?.[0]) return;
    setFeedback(aiFeedback, "AI is parsing file and populating table...", "info");
    try {
      const selection = parseAiTargetSelection(String(aiModelSelect?.value || ""));
      await handleAiFileImport(aiFileInput.files[0], selection.localBackend);
    } catch (error) {
      setFeedback(aiFeedback, parseApiError(error), "error");
    } finally {
      aiFileInput.value = "";
    }
  });
}

async function init() {
  await requireAuth();
  wireFilters();
  wireTopActions();
  wireBottomActions();
  wireForm();
  wireDashboardAi();
  setRouteStatus(aiRouteStatus, null);
  await Promise.all([loadOpportunities(), loadAiMemory(), loadDashboardAiModels()]);
}

init().catch((error) => {
  setFeedback(appFeedback, parseApiError(error), "error");
});
