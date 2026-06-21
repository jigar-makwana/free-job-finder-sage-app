import {
  apiFetch,
  appendEmptyRow,
  appendLinkCell,
  appendTextCell,
  clearElement,
  requireAuth,
  setFeedback
} from "./common.js?v=13";

// Read the bearer token directly (rather than importing a helper) so this module
// never breaks if a cached older common.js lacks a newly added export.
const AUTH_TOKEN_KEY = "sage-auth-token";
function authToken() {
  return localStorage.getItem(AUTH_TOKEN_KEY);
}

const form = document.getElementById("source-form");
const feedback = document.getElementById("sources-feedback");
const summary = document.getElementById("sources-summary");
const tableBody = document.getElementById("sources-body");
const sourcesSearch = document.getElementById("sources-search");
const sourcesPager = document.getElementById("sources-pager");
const jobsSummary = document.getElementById("jobs-summary");
const jobsBody = document.getElementById("jobs-body");
const jobsSearch = document.getElementById("jobs-search");
const jobsPager = document.getElementById("jobs-pager");
const crawlerLastRun = document.getElementById("crawler-last-run");
const crawlerSuccessRate = document.getElementById("crawler-success-rate");
const crawlerNewJobs = document.getElementById("crawler-new-jobs");
const crawlerSourceCount = document.getElementById("crawler-source-count");
const crawlerHealthNote = document.getElementById("crawler-health-note");
const crawlerRunsBody = document.getElementById("crawler-runs-body");
const importButton = document.getElementById("import-sources");
const importInput = document.getElementById("import-sources-input");
const crawlButton = document.getElementById("crawl-sources");
const batchFile = document.getElementById("batch-file");
const batchBackend = document.getElementById("batch-backend");
const batchStart = document.getElementById("batch-start");
const batchProgress = document.getElementById("batch-progress");
const batchStage = document.getElementById("batch-stage");
const batchUploadBar = document.getElementById("batch-upload-bar");
const batchUploadPct = document.getElementById("batch-upload-pct");
const batchCrawlBar = document.getElementById("batch-crawl-bar");
const batchCrawlCount = document.getElementById("batch-crawl-count");
const batchExtractBar = document.getElementById("batch-extract-bar");
const batchExtractCount = document.getElementById("batch-extract-count");
const batchSummary = document.getElementById("batch-summary");
const batchErrors = document.getElementById("batch-errors");
const batchFeedback = document.getElementById("batch-feedback");
let batchPollTimer = null;

const PAGE_SIZE = 25;
let sourcesData = [];
let jobsData = [];
let editingSourceId = null;
const sourcesView = { search: "", sortKey: "updatedAt", sortDir: "desc", page: 0 };
const jobsView = { search: "", sortKey: "crawledAt", sortDir: "desc", page: 0 };

function parseApiError(error) {
  const raw = error && error.message ? String(error.message) : "";
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed.error === "string") {
      return parsed.details ? `${parsed.error}: ${parsed.details}` : parsed.error;
    }
    if (parsed.error && typeof parsed.error === "object") {
      const fieldErrors = parsed.error.fieldErrors || {};
      const firstField = Object.keys(fieldErrors)[0];
      if (firstField && fieldErrors[firstField]?.[0]) {
        return `${firstField}: ${fieldErrors[firstField][0]}`;
      }
      if (Array.isArray(parsed.error.formErrors) && parsed.error.formErrors[0]) {
        return parsed.error.formErrors[0];
      }
      return JSON.stringify(parsed.error);
    }
  } catch {
    // Not a JSON API error — surface the raw client/network error message.
  }
  return raw || "Sources request failed.";
}

function makeButton(label, className, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

// --- Generic view helpers (client-side search / sort / pagination) ---

function applyView(data, view, toSearchText) {
  const q = view.search.trim().toLowerCase();
  let rows = q ? data.filter((d) => toSearchText(d).toLowerCase().includes(q)) : data.slice();
  if (view.sortKey) {
    rows.sort((a, b) => {
      const av = a[view.sortKey];
      const bv = b[view.sortKey];
      const cmp = String(av ?? "").localeCompare(String(bv ?? ""), undefined, {
        numeric: true,
        sensitivity: "base"
      });
      return view.sortDir === "desc" ? -cmp : cmp;
    });
  }
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (view.page >= pages) view.page = pages - 1;
  if (view.page < 0) view.page = 0;
  const start = view.page * PAGE_SIZE;
  return { slice: rows.slice(start, start + PAGE_SIZE), total, pages, page: view.page };
}

function renderPager(el, info, onPage) {
  clearElement(el);
  if (info.pages <= 1) return;
  el.append(
    makeButton("Prev", "linklike", () => onPage(info.page - 1)),
    Object.assign(document.createElement("span"), {
      className: "muted",
      textContent: ` Page ${info.page + 1} / ${info.pages} `
    }),
    makeButton("Next", "linklike", () => onPage(info.page + 1))
  );
  el.firstChild.disabled = info.page <= 0;
  el.lastChild.disabled = info.page >= info.pages - 1;
}

function wireSortableHeaders(tbody, view, render) {
  const table = tbody.closest("table");
  table.querySelectorAll("th.sortable").forEach((th) => {
    th.style.cursor = "pointer";
    th.addEventListener("click", () => {
      const key = th.getAttribute("data-key");
      if (view.sortKey === key) {
        view.sortDir = view.sortDir === "asc" ? "desc" : "asc";
      } else {
        view.sortKey = key;
        view.sortDir = "asc";
      }
      view.page = 0;
      render();
    });
  });
}

// --- Saved sources ---

function searchSource(s) {
  return `${s.sourceType} ${s.label || ""} ${s.url}`;
}

function renderSourceRow(item) {
  const row = document.createElement("tr");

  if (editingSourceId === item.id) {
    const typeTd = document.createElement("td");
    const typeSel = document.createElement("select");
    [
      ["career_page", "Career page"],
      ["job_board", "Job board"]
    ].forEach(([value, label]) => {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      if (item.sourceType === value) opt.selected = true;
      typeSel.appendChild(opt);
    });
    typeTd.appendChild(typeSel);
    row.appendChild(typeTd);

    const labelTd = document.createElement("td");
    const labelInput = document.createElement("input");
    labelInput.value = item.label || "";
    labelTd.appendChild(labelInput);
    row.appendChild(labelTd);

    appendTextCell(row, item.url);

    const enabledTd = document.createElement("td");
    const enabledInput = document.createElement("input");
    enabledInput.type = "checkbox";
    enabledInput.checked = Boolean(item.enabled);
    enabledTd.appendChild(enabledInput);
    row.appendChild(enabledTd);

    appendTextCell(row, new Date(item.updatedAt).toLocaleString());

    const actions = document.createElement("td");
    actions.className = "row-actions";
    actions.append(
      makeButton("Save", "secondary", () =>
        saveSourceEdit(item.id, {
          label: labelInput.value,
          sourceType: typeSel.value,
          enabled: enabledInput.checked
        })
      ),
      makeButton("Cancel", "linklike", () => {
        editingSourceId = null;
        renderSources();
      })
    );
    row.appendChild(actions);
    tableBody.appendChild(row);
    return;
  }

  appendTextCell(row, item.sourceType);
  appendTextCell(row, item.label);
  appendLinkCell(row, item.url, item.url);
  appendTextCell(row, item.enabled ? "Yes" : "No");
  appendTextCell(row, new Date(item.updatedAt).toLocaleString());

  const actions = document.createElement("td");
  actions.className = "row-actions";
  actions.append(
    makeButton("Edit", "linklike", () => {
      editingSourceId = item.id;
      renderSources();
    }),
    makeButton("Crawl", "secondary", () => crawlOneSource(item.id)),
    makeButton(item.enabled ? "Disable" : "Enable", "linklike", () => toggleSource(item)),
    makeButton("Delete", "danger", () => deleteOneSource(item.id, item.label || item.url))
  );
  row.appendChild(actions);
  tableBody.appendChild(row);
}

function renderSources() {
  const info = applyView(sourcesData, sourcesView, searchSource);
  summary.textContent =
    `${sourcesData.length} sources saved` +
    (sourcesView.search ? ` (${info.total} match)` : "");
  clearElement(tableBody);
  if (info.total === 0) {
    appendEmptyRow(tableBody, 6, sourcesData.length ? "No matching sources." : "No sources yet.");
  } else {
    info.slice.forEach(renderSourceRow);
  }
  renderPager(sourcesPager, info, (p) => {
    sourcesView.page = p;
    renderSources();
  });
}

async function loadSources() {
  sourcesData = await apiFetch("/api/job-sources");
  renderSources();
}

async function saveSourceEdit(id, patch) {
  try {
    await apiFetch(`/api/job-sources/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
    editingSourceId = null;
    await loadSources();
    setFeedback(feedback, "Source updated.", "success");
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function toggleSource(item) {
  try {
    await apiFetch(`/api/job-sources/${item.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !item.enabled })
    });
    await loadSources();
    setFeedback(feedback, item.enabled ? "Source disabled." : "Source enabled.", "success");
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function deleteOneSource(id, name) {
  if (!confirm(`Delete source "${name}"?`)) return;
  try {
    await apiFetch(`/api/job-sources/${id}`, { method: "DELETE" });
    await loadSources();
    setFeedback(feedback, "Source deleted.", "success");
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function crawlOneSource(id) {
  try {
    setFeedback(feedback, "Crawling source...", "info");
    const result = await apiFetch(`/api/job-sources/${id}/crawl`, { method: "POST" });
    await Promise.all([loadJobs(), loadCrawlerHealth()]);
    const count = typeof result.count === "number" ? result.count : 0;
    setFeedback(feedback, `Crawled ${count} job(s) from this source.`, "success");
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

// --- Crawled jobs ---

function searchJob(j) {
  return `${j.title} ${j.company || ""} ${j.location || ""} ${j.sourceUrl}`;
}

function renderJobRow(item) {
  const row = document.createElement("tr");
  appendTextCell(row, item.title);
  appendTextCell(row, item.company);
  appendTextCell(row, item.location);
  appendTextCell(row, item.sourceUrl);
  appendLinkCell(row, item.url, "Open");
  const actions = document.createElement("td");
  actions.className = "row-actions";
  actions.append(
    makeButton("Add to pipeline", "secondary", () => promoteJob(item.id)),
    makeButton("Dismiss", "danger", () => dismissJob(item.id))
  );
  row.appendChild(actions);
  jobsBody.appendChild(row);
}

function renderJobs() {
  const info = applyView(jobsData, jobsView, searchJob);
  jobsSummary.textContent =
    `${jobsData.length} crawled jobs saved` + (jobsView.search ? ` (${info.total} match)` : "");
  clearElement(jobsBody);
  if (info.total === 0) {
    appendEmptyRow(jobsBody, 6, jobsData.length ? "No matching jobs." : "No crawled jobs yet.");
  } else {
    info.slice.forEach(renderJobRow);
  }
  renderPager(jobsPager, info, (p) => {
    jobsView.page = p;
    renderJobs();
  });
}

async function loadJobs() {
  jobsData = await apiFetch("/api/job-board-jobs");
  renderJobs();
}

async function promoteJob(id) {
  try {
    const result = await apiFetch(`/api/job-board-jobs/${id}/promote`, { method: "POST" });
    await loadJobs();
    setFeedback(
      feedback,
      result.created > 0 ? "Added to your pipeline." : "Could not add (missing company/title).",
      result.created > 0 ? "success" : "error"
    );
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function dismissJob(id) {
  try {
    await apiFetch(`/api/job-board-jobs/${id}`, { method: "DELETE" });
    await loadJobs();
    setFeedback(feedback, "Job dismissed.", "success");
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

// --- Crawler health ---

function formatDuration(durationMs) {
  const seconds = Math.round((Number(durationMs) || 0) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
}

async function loadCrawlerHealth() {
  const payload = await apiFetch("/api/crawler/health");
  const summaryData = payload.summary || {};
  crawlerLastRun.textContent = summaryData.lastRunAt
    ? `${new Date(summaryData.lastRunAt).toLocaleString()} (${summaryData.lastRunStatus || "n/a"})`
    : "No runs yet";
  crawlerSuccessRate.textContent = `${summaryData.successRateLast24h ?? 0}%`;
  crawlerNewJobs.textContent = String(summaryData.newJobsLast24h ?? 0);
  crawlerSourceCount.textContent = String(summaryData.sourcesCount ?? 0);
  crawlerHealthNote.textContent =
    summaryData.minutesSinceLastRun === null || summaryData.minutesSinceLastRun === undefined
      ? "Crawler has not run yet."
      : `Last run ${summaryData.minutesSinceLastRun} minute(s) ago. Avg duration ${formatDuration(summaryData.averageDurationMs)}.`;

  clearElement(crawlerRunsBody);
  const runs = Array.isArray(payload.runs) ? payload.runs : [];
  if (!runs.length) {
    appendEmptyRow(crawlerRunsBody, 6, "No crawl history yet.");
    return;
  }
  runs.forEach((run) => {
    const row = document.createElement("tr");
    const statusClass =
      run.status === "success"
        ? "health-status-success"
        : run.status === "partial"
          ? "health-status-partial"
          : run.status === "skipped"
            ? "health-status-skipped"
            : "health-status-failed";
    appendTextCell(row, run.finishedAt ? new Date(run.finishedAt).toLocaleString() : "-");
    const statusCell = document.createElement("td");
    const status = document.createElement("span");
    status.className = `health-status ${statusClass}`;
    status.textContent = run.status || "unknown";
    statusCell.appendChild(status);
    row.appendChild(statusCell);
    appendTextCell(row, run.trigger || "manual");
    appendTextCell(row, `${run.successfulSources ?? 0}/${run.totalSources ?? 0}`);
    appendTextCell(row, run.totalJobs ?? 0);
    appendTextCell(row, formatDuration(run.durationMs));
    crawlerRunsBody.appendChild(row);
  });
}

// --- Import (sends the raw file as base64; the server extracts text) ---

/** Read a File as base64 via readAsDataURL (robust for any size/binary). */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : "");
    };
    reader.onerror = () => reject(new Error("Could not read the selected file"));
    reader.readAsDataURL(file);
  });
}

async function handleImport(file) {
  setFeedback(feedback, `Reading ${file.name}...`, "info");
  const fileBase64 = await fileToBase64(file);
  if (!fileBase64) {
    throw new Error("The selected file is empty or unreadable");
  }
  setFeedback(feedback, "Extracting sources (AI)...", "info");
  const result = await apiFetch("/api/job-sources/import", {
    method: "POST",
    body: JSON.stringify({
      fileName: file.name,
      fileBase64,
      sourceType: String(document.getElementById("sourceType").value || "career_page")
    })
  });
  await loadSources();
  setFeedback(
    feedback,
    `Imported ${result.urlsImported} URL(s) and added ${result.searchUrlsAdded} company search(es) from ${result.companiesImported} company name(s).`,
    "success"
  );
}

// --- Bulk career-page import (background batch with progress) ---

async function loadBatchBackends() {
  if (!batchBackend) return;
  try {
    const conns = await apiFetch("/api/connections");
    conns.forEach((c) => {
      const opt = document.createElement("option");
      opt.value = c.id;
      opt.textContent = `Cloud: ${c.label || c.provider} (${c.model})`;
      batchBackend.appendChild(opt);
    });
  } catch {
    // Connections are optional; local backend stays available.
  }
}

function setBar(bar, count, total) {
  bar.style.width = `${total > 0 ? Math.round((count / total) * 100) : 0}%`;
}

function renderBatchErrors(errors) {
  clearElement(batchErrors);
  (errors || []).slice(0, 50).forEach((e) => {
    const div = document.createElement("div");
    div.textContent = `${e.url} — ${e.error}`;
    batchErrors.appendChild(div);
  });
}

/** POST the batch via XHR so we can show upload progress (fetch can't). */
function uploadBatch(body, onUploadProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/job-sources/batch");
    xhr.setRequestHeader("Content-Type", "application/json");
    const token = authToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onUploadProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText));
        } catch {
          reject(new Error("Unexpected server response"));
        }
      } else {
        reject(new Error(xhr.responseText || `Upload failed: ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error("Network error during upload"));
    xhr.send(JSON.stringify(body));
  });
}

function pollBatch(batchId, total) {
  if (batchPollTimer) clearInterval(batchPollTimer);
  const tick = async () => {
    let batch;
    try {
      batch = await apiFetch(`/api/job-sources/batch/${batchId}`);
    } catch {
      return; // transient; keep polling
    }
    const totalUrls = batch.totalUrls || total || 1;
    setBar(batchCrawlBar, batch.crawled, totalUrls);
    batchCrawlCount.textContent = `${batch.crawled}/${totalUrls}`;
    setBar(batchExtractBar, batch.extracted, totalUrls);
    batchExtractCount.textContent = `${batch.extracted}/${totalUrls}`;
    batchSummary.textContent = `Saved ${batch.listingsSaved} listing(s) · ${batch.failed} failed · backend: ${batch.backend}`;
    renderBatchErrors(batch.errors);

    if (batch.status === "running") {
      batchStage.textContent =
        batch.stage === "resolving"
          ? "Resolving company career pages with AI..."
          : `Crawling & extracting ${totalUrls} URL(s)...`;
    }

    if (batch.status === "done" || batch.status === "failed") {
      clearInterval(batchPollTimer);
      batchPollTimer = null;
      batchStage.textContent = batch.status === "done" ? "Done." : "Finished (with errors).";
      batchStart.disabled = false;
      await Promise.all([loadJobs(), loadCrawlerHealth()]);
      setFeedback(
        batchFeedback,
        `Bulk import ${batch.status}: ${batch.listingsSaved} listing(s) saved, ${batch.failed} failed.`,
        batch.failed > 0 ? "info" : "success"
      );
    }
  };
  void tick();
  batchPollTimer = setInterval(tick, 2000);
}

async function startBatch() {
  console.log("[bulk-import] Start clicked");
  const file = batchFile?.files?.[0];
  if (!file) {
    setFeedback(batchFeedback, "Choose a URL file in the Bulk Career-Page Import card first.", "error");
    return;
  }
  batchStart.disabled = true;
  batchProgress.style.display = "";
  batchUploadBar.style.width = "0%";
  batchUploadPct.textContent = "0%";
  setBar(batchCrawlBar, 0, 1);
  setBar(batchExtractBar, 0, 1);
  batchCrawlCount.textContent = "0/0";
  batchExtractCount.textContent = "0/0";
  batchSummary.textContent = "";
  clearElement(batchErrors);
  setFeedback(batchFeedback, "", "");
  batchStage.textContent = `Reading ${file.name}...`;

  try {
    const fileBase64 = await fileToBase64(file);
    batchStage.textContent = "Uploading...";
    const body = { fileName: file.name, fileBase64 };
    const connectionId = String(batchBackend?.value || "");
    if (connectionId) body.connectionId = connectionId;
    const result = await uploadBatch(body, (pct) => {
      batchUploadBar.style.width = `${pct}%`;
      batchUploadPct.textContent = `${pct}%`;
    });
    batchUploadBar.style.width = "100%";
    batchUploadPct.textContent = "100%";
    batchStage.textContent = `Crawling & extracting ${result.totalUrls} URL(s)...`;
    pollBatch(result.batchId, result.totalUrls);
  } catch (error) {
    console.error("Bulk import failed:", error);
    setFeedback(batchFeedback, parseApiError(error), "error");
    batchStart.disabled = false;
  }
}

async function init() {
  // Wire all controls synchronously first, so a slow or failed data load can
  // never leave a button dead (this previously disabled the Start button).
  wireSortableHeaders(tableBody, sourcesView, renderSources);
  wireSortableHeaders(jobsBody, jobsView, renderJobs);
  sourcesSearch?.addEventListener("input", () => {
    sourcesView.search = sourcesSearch.value;
    sourcesView.page = 0;
    renderSources();
  });
  jobsSearch?.addEventListener("input", () => {
    jobsView.search = jobsSearch.value;
    jobsView.page = 0;
    renderJobs();
  });

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    try {
      await apiFetch("/api/job-sources", {
        method: "POST",
        body: JSON.stringify({
          url: String(data.get("sourceUrl") || ""),
          sourceType: String(data.get("sourceType") || "career_page"),
          label: String(data.get("sourceLabel") || "")
        })
      });
      form.reset();
      await loadSources();
      setFeedback(feedback, "Source saved.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  batchStart?.addEventListener("click", startBatch);

  importButton?.addEventListener("click", () => importInput?.click());
  importInput?.addEventListener("change", async () => {
    if (!importInput.files?.[0]) return;
    try {
      await handleImport(importInput.files[0]);
    } catch (error) {
      console.error("Source import failed:", error);
      setFeedback(feedback, parseApiError(error), "error");
    } finally {
      importInput.value = "";
    }
  });

  crawlButton?.addEventListener("click", async () => {
    try {
      setFeedback(feedback, "Crawling saved sources...", "info");
      const result = await apiFetch("/api/job-sources/crawl", {
        method: "POST",
        body: JSON.stringify({ maxSources: 40 })
      });
      await Promise.all([loadJobs(), loadCrawlerHealth()]);
      setFeedback(
        feedback,
        `Crawled ${result.count ?? 0} jobs (status: ${result.runStatus}, sources: ${result.successfulSources}/${result.totalSources}).`,
        "success"
      );
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  // Controls are wired above; now authenticate and load initial data. A failure
  // here surfaces in feedback but no longer disables the buttons.
  await requireAuth();
  await Promise.all([loadSources(), loadJobs(), loadCrawlerHealth(), loadBatchBackends()]);
}

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});

