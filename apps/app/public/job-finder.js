import {
  apiFetch,
  appendEmptyRow,
  appendLinkCell,
  appendTextCell,
  authSessionStartedAt,
  clearElement,
  loadLocalAiBackends,
  parseAiTargetSelection,
  populateAiTargetSelect,
  requireAuth,
  setFeedback
} from "./common.js?v=13";

const AUTH_TOKEN_KEY = "sage-auth-token";
function authToken() {
  return localStorage.getItem(AUTH_TOKEN_KEY);
}

const profileForm = document.getElementById("role-profile-form");
const finderFeedback = document.getElementById("finder-feedback");
const profileSelect = document.getElementById("role-profile-select");
const profilesBody = document.getElementById("profiles-body");
const preferredStatesSelect = document.getElementById("preferredStates");

const sourceForm = document.getElementById("source-form");
const sourceFeedback = document.getElementById("sources-feedback");
const sourcesSummary = document.getElementById("sources-summary");
const sourcesBody = document.getElementById("sources-body");
const sourcesSearch = document.getElementById("sources-search");
const sourcesPager = document.getElementById("sources-pager");
const jobsSummary = document.getElementById("jobs-summary");
const jobsBody = document.getElementById("jobs-body");
const jobsSearch = document.getElementById("jobs-search");
const jobsSourceFilter = document.getElementById("jobs-source-filter");
const jobsCompanyFilter = document.getElementById("jobs-company-filter");
const jobsDateFilter = document.getElementById("jobs-date-filter");
const jobsDecisionFilter = document.getElementById("jobs-decision-filter");
const jobsPager = document.getElementById("jobs-pager");
const filteredBody = document.getElementById("filtered-body");
const filteredSearch = document.getElementById("filtered-search");
const filteredSummary = document.getElementById("filtered-summary");
const archiveBody = document.getElementById("archive-body");
const archiveSearch = document.getElementById("archive-search");
const archiveSummary = document.getElementById("archive-summary");
const blacklistBody = document.getElementById("blacklist-body");
const blacklistSummary = document.getElementById("blacklist-summary");
const blacklistBoardsBody = document.getElementById("blacklist-boards-body");
const blacklistBoardsSummary = document.getElementById("blacklist-boards-summary");

const crawlerLastRun = document.getElementById("crawler-last-run");
const crawlerSuccessRate = document.getElementById("crawler-success-rate");
const crawlerNewJobs = document.getElementById("crawler-new-jobs");
const crawlerSourceCount = document.getElementById("crawler-source-count");
const crawlerHealthNote = document.getElementById("crawler-health-note");
const sessionCrawlerUptime = document.getElementById("session-crawler-uptime");
const sessionCrawlerFound = document.getElementById("session-crawler-found");
const sessionCrawlerRuns = document.getElementById("session-crawler-runs");
const sessionCrawlerBar = document.getElementById("session-crawler-bar");
const sessionAiPasses = document.getElementById("session-ai-passes");
const sessionAiReviewed = document.getElementById("session-ai-reviewed");
const sessionAiMatches = document.getElementById("session-ai-matches");
const sessionAiBar = document.getElementById("session-ai-bar");
const sessionProgressNote = document.getElementById("session-progress-note");

const criteriaText = document.getElementById("criteria-text");
const criteriaEnabled = document.getElementById("criteria-enabled");
const criteriaStatus = document.getElementById("criteria-status");
const criteriaCharcount = document.getElementById("criteria-charcount");
const criteriaFeedback = document.getElementById("criteria-feedback");
const saveCriteriaButton = document.getElementById("save-criteria");
const uploadCriteriaButton = document.getElementById("upload-criteria");
const criteriaFileInput = document.getElementById("criteria-file-input");

const importButton = document.getElementById("import-sources");
const importInput = document.getElementById("import-sources-input");
const crawlButton = document.getElementById("crawl-sources");
const addBoardSourcesButton = document.getElementById("add-board-sources");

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

const PAGE_SIZE = 25;
let sourcesData = [];
let jobsData = [];
let filteredData = [];
let blacklistData = [];
let boardBlacklistData = [];
let editingSourceId = null;
let batchPollTimer = null;
let sessionProgressTimer = null;
const sourcesView = { search: "", sortKey: "updatedAt", sortDir: "desc", page: 0 };
const jobsView = { search: "", source: "", company: "", withinDays: 0, decision: "", sortKey: "crawledAt", sortDir: "desc", page: 0 };

// Decision label → short UI text + badge colors (criteria-1 "decision engine" labels).
const DECISION_META = {
  APPLY_NOW: { label: "Apply now", bg: "#1e7d34", fg: "#fff" },
  APPLY_AFTER_QUICK_SPONSOR_CHECK: { label: "Apply · check sponsor", bg: "#0b6b75", fg: "#fff" },
  CONTACT_RECRUITER_FIRST: { label: "Contact recruiter", bg: "#9a6700", fg: "#fff" },
  SAVE_FOR_LATER: { label: "Save for later", bg: "#5a6470", fg: "#fff" },
  REJECT: { label: "Reject", bg: "#8a8f98", fg: "#fff" }
};

function parseApiError(error, fallback = "Request failed.") {
  const raw = error && error.message ? String(error.message) : "";
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed.error === "string") {
      return parsed.details ? `${parsed.error}: ${parsed.details}` : parsed.error;
    }
    const fieldErrors = parsed.error?.fieldErrors || {};
    const firstField = Object.keys(fieldErrors)[0];
    if (firstField && fieldErrors[firstField]?.[0]) {
      return `${firstField}: ${fieldErrors[firstField][0]}`;
    }
    if (Array.isArray(parsed.error?.formErrors) && parsed.error.formErrors[0]) {
      return parsed.error.formErrors[0];
    }
  } catch {
    return raw || fallback;
  }
  return raw || fallback;
}

function makeButton(label, className, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

function parseCsvInput(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseCheckedValues(name) {
  return Array.from(document.querySelectorAll(`input[name="${name}"]:checked`)).map(
    (item) => item.value
  );
}

function selectedValues(select) {
  if (!select) return [];
  return Array.from(select.selectedOptions || []).map((option) => option.value);
}

function setMultiSelectValues(select, values) {
  if (!select) return;
  const selected = new Set((values || []).map((value) => String(value)));
  Array.from(select.options).forEach((option) => {
    option.selected = selected.has(option.value);
  });
}

// Reflect whether the form is editing an existing profile or creating a new one:
// label the submit button, show a hint, and enable Delete only while editing.
function updateProfileFormMode() {
  const editing = Boolean(profileForm?.elements?.profileId?.value);
  const saveButton = document.getElementById("save-profile-button");
  const hint = document.getElementById("profile-edit-hint");
  const deleteButton = document.getElementById("delete-profile");
  if (saveButton) saveButton.textContent = editing ? "Update Profile" : "Save Profile";
  if (hint) {
    hint.textContent = editing
      ? `Editing "${profileForm.elements.profileName.value || ""}" — saving overwrites it.`
      : "New profile — saving creates it.";
  }
  if (deleteButton) deleteButton.disabled = !editing;
}

async function loadPreferredStatesOptions() {
  if (!preferredStatesSelect) return;
  const states = await apiFetch("/api/role-search/us-states");
  clearElement(preferredStatesSelect);
  states.forEach((state) => {
    const option = document.createElement("option");
    option.value = state.value;
    option.textContent = state.label;
    preferredStatesSelect.appendChild(option);
  });
}

function applyProfileToForm(profile) {
  if (!profile || !profileForm) return;
  if (profileSelect && profile.id) profileSelect.value = profile.id;
  profileForm.elements.profileId.value = profile.id || "";
  profileForm.elements.profileName.value = profile.profileName || "Default";
  profileForm.elements.targetRole.value = profile.targetRole || "";
  profileForm.elements.targetLocation.value = profile.targetLocation || "";
  setMultiSelectValues(preferredStatesSelect, profile.preferredStates || []);
  profileForm.elements.keywords.value = (profile.keywords || []).join(", ");

  // Job-board credentials: usernames are returned decrypted; passwords never are,
  // so the field stays blank and shows whether one is saved.
  const creds = profile.jobBoardCredentials || {};
  const fillCred = (board, userField, passField) => {
    const c = creds[board] || {};
    if (profileForm.elements[userField]) profileForm.elements[userField].value = c.username || "";
    if (profileForm.elements[passField]) {
      profileForm.elements[passField].value = "";
      profileForm.elements[passField].placeholder = c.hasPassword ? "•••••• (saved — leave blank to keep)" : "";
    }
  };
  fillCred("linkedin", "linkedinUser", "linkedinPass");
  fillCred("indeed", "indeedUser", "indeedPass");
  fillCred("glassdoor", "glassdoorUser", "glassdoorPass");

  updateProfileFormMode();
}

async function loadLatestProfile() {
  const profile = await apiFetch("/api/role-search/profile");
  if (profile) applyProfileToForm(profile);
  return profile;
}

async function loadProfilesList() {
  const profiles = await apiFetch("/api/role-search/profiles");
  clearElement(profileSelect);
  if (!profiles.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No saved profiles";
    profileSelect.appendChild(option);
  } else {
    profiles.forEach((profile) => {
      const option = document.createElement("option");
      option.value = profile.id;
      option.textContent = `${profile.profileName} (${profile.targetRole})`;
      profileSelect.appendChild(option);
    });
  }
  renderProfilesTable(profiles);
}

async function editProfileById(id) {
  const profile = await apiFetch(`/api/role-search/profile/${id}`);
  applyProfileToForm(profile);
}

async function deleteProfileById(id, name) {
  if (!confirm(`Delete profile "${name}"? This cannot be undone.`)) return;
  await apiFetch(`/api/role-search/profile/${id}`, { method: "DELETE" });
  if (String(profileForm?.elements?.profileId?.value || "") === id) resetProfileForm();
  await loadProfilesList();
}

function renderProfilesTable(profiles) {
  if (!profilesBody) return;
  clearElement(profilesBody);
  if (!profiles.length) {
    appendEmptyRow(profilesBody, 4, "No saved profiles yet.");
    return;
  }
  profiles.forEach((profile) => {
    const row = document.createElement("tr");
    appendTextCell(row, profile.profileName);
    appendTextCell(row, profile.targetRole);
    appendTextCell(row, profile.updatedAt ? new Date(profile.updatedAt).toLocaleDateString() : "");
    const actions = document.createElement("td");
    actions.className = "row-actions";
    actions.append(
      makeButton("Edit", "secondary", async () => {
        try {
          await editProfileById(profile.id);
          setFeedback(finderFeedback, "Loaded for editing. Change fields and Update Profile.", "info");
        } catch (error) {
          setFeedback(finderFeedback, parseApiError(error, "Could not load profile."), "error");
        }
      }),
      makeButton("Delete", "danger", async () => {
        try {
          await deleteProfileById(profile.id, profile.profileName);
          setFeedback(finderFeedback, "Profile deleted.", "success");
        } catch (error) {
          setFeedback(finderFeedback, parseApiError(error, "Could not delete profile."), "error");
        }
      })
    );
    row.appendChild(actions);
    profilesBody.appendChild(row);
  });
}

async function loadSelectedProfile() {
  if (!profileSelect?.value) return null;
  const profile = await apiFetch(`/api/role-search/profile/${profileSelect.value}`);
  applyProfileToForm(profile);
  return profile;
}

function profilePayload() {
  const data = new FormData(profileForm);
  const cred = (userField, passField) => {
    const username = String(data.get(userField) || "").trim();
    const password = String(data.get(passField) || "");
    if (!username && !password) return undefined; // nothing entered → leave saved value
    return { username, password };
  };
  return {
    profileId: String(data.get("profileId") || ""),
    profileName: String(data.get("profileName") || ""),
    targetRole: String(data.get("targetRole") || ""),
    targetLocation: String(data.get("targetLocation") || ""),
    preferredStates: selectedValues(preferredStatesSelect),
    keywords: parseCsvInput(data.get("keywords")),
    jobBoardCredentials: {
      linkedin: cred("linkedinUser", "linkedinPass"),
      indeed: cred("indeedUser", "indeedPass"),
      glassdoor: cred("glassdoorUser", "glassdoorPass")
    }
  };
}

async function saveCurrentProfile() {
  const result = await apiFetch("/api/role-search/profile", {
    method: "POST",
    body: JSON.stringify(profilePayload())
  });
  await loadProfilesList();
  await loadLatestProfile();
  await Promise.all([loadCrawlerHealth(), loadSessionProgress()]);
  return result;
}

function resetProfileForm() {
  profileForm.reset();
  profileForm.elements.profileId.value = "";
  profileForm.elements.profileName.value = "New Profile";
  setMultiSelectValues(preferredStatesSelect, []);
  if (profileSelect) profileSelect.value = "";
  updateProfileFormMode();
}

async function deleteCurrentProfile() {
  const id = String(profileForm?.elements?.profileId?.value || "");
  if (!id) {
    setFeedback(finderFeedback, "Load a profile first, then delete it.", "info");
    return;
  }
  const name = String(profileForm.elements.profileName.value || "this profile");
  if (!confirm(`Delete profile "${name}"? This cannot be undone.`)) return;
  await apiFetch(`/api/role-search/profile/${id}`, { method: "DELETE" });
  resetProfileForm();
  await loadProfilesList();
}

function crawlResultMessage(result, prefix = "Crawl finished") {
  const matched = Number(result.count ?? 0);
  const total = Number(result.unfilteredCount ?? matched);
  const filtered = Math.max(0, total - matched);
  const sources = Number(result.totalSources ?? 0);
  const reviewed = Number(result.reviewed ?? 0);
  const approved = Number(result.approved ?? 0);
  const rejected = Number(result.rejected ?? 0);

  let crawlSummary = `saved ${matched} matched job(s) from ${sources} source(s)`;
  if (result.status === "skipped" && result.reason === "no-sources") {
    crawlSummary = "no saved sources or searches were available to crawl";
  } else if (result.status === "skipped" && result.reason === "no-profiles") {
    crawlSummary = "crawl skipped because no role profile is saved yet";
  }

  const parts = [`${prefix}: ${crawlSummary}`];
  if (filtered > 0) {
    parts.push(`filtered out ${filtered} unrelated job(s) before AI review`);
  }
  if (reviewed > 0) {
    parts.push(`AI reviewed ${reviewed} pending job(s): ${approved} approved, ${rejected} rejected`);
  } else if (result.reviewStatus === "no-profile") {
    parts.push("AI review skipped because no role profile is saved yet");
  } else {
    parts.push("no pending jobs needed AI review");
  }
  return `${parts.join("; ")}.`;
}

function buildBoardSourcesFromProfile() {
  const selectedBoards = parseCheckedValues("sourceJobBoards");
  const targetRole = String(profileForm.elements.targetRole.value || "").trim();
  const targetLocation = String(profileForm.elements.targetLocation.value || "").trim();
  const keywords = parseCsvInput(profileForm.elements.keywords.value).join(" ");
  const query = encodeURIComponent(`${targetRole} ${keywords}`.trim());
  const location = encodeURIComponent(targetLocation);
  const builders = {
    linkedin: {
      label: `LinkedIn search for ${targetRole}`,
      url: `https://www.linkedin.com/jobs/search/?keywords=${query}&location=${location}`
    },
    indeed: {
      label: `Indeed search for ${targetRole}`,
      url: `https://www.indeed.com/jobs?q=${query}&l=${location}`
    },
    glassdoor: {
      label: `Glassdoor search for ${targetRole}`,
      url: `https://www.glassdoor.com/Job/jobs.htm?sc.keyword=${query}&locKeyword=${location}`
    }
  };
  return selectedBoards.map((board) => builders[board]).filter(Boolean);
}

async function addBoardSourcesFromProfile() {
  const sources = buildBoardSourcesFromProfile();
  if (!String(profileForm.elements.targetRole.value || "").trim()) {
    setFeedback(sourceFeedback, "Add a target role before creating board sources.", "error");
    return;
  }
  if (sources.length === 0) {
    setFeedback(sourceFeedback, "Choose at least one job board.", "error");
    return;
  }

  try {
    if (addBoardSourcesButton) addBoardSourcesButton.disabled = true;
    setFeedback(sourceFeedback, "Saving profile and adding board sources...", "info");
    await saveCurrentProfile();
    for (const source of sources) {
      await apiFetch("/api/job-sources", {
        method: "POST",
        body: JSON.stringify({
          url: source.url,
          sourceType: "job_board",
          label: source.label
        })
      });
    }
    await loadSources();
    setFeedback(sourceFeedback, `Added ${sources.length} board source(s).`, "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Could not add board sources."), "error");
  } finally {
    if (addBoardSourcesButton) addBoardSourcesButton.disabled = false;
  }
}

function applyView(data, view, toSearchText) {
  const q = view.search.trim().toLowerCase();
  let rows = q ? data.filter((item) => toSearchText(item).toLowerCase().includes(q)) : data.slice();
  if (view.sortKey) {
    rows.sort((a, b) => {
      const cmp = String(a[view.sortKey] ?? "").localeCompare(String(b[view.sortKey] ?? ""), undefined, {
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
  const previous = makeButton("Prev", "linklike", () => onPage(info.page - 1));
  const next = makeButton("Next", "linklike", () => onPage(info.page + 1));
  previous.disabled = info.page <= 0;
  next.disabled = info.page >= info.pages - 1;
  el.append(
    previous,
    Object.assign(document.createElement("span"), {
      className: "muted",
      textContent: ` Page ${info.page + 1} / ${info.pages} `
    }),
    next
  );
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

function searchSource(source) {
  return `${source.sourceType} ${source.label || ""} ${source.url}`;
}

function renderSourceRow(item) {
  const row = document.createElement("tr");
  if (editingSourceId === item.id) {
    const typeCell = document.createElement("td");
    const typeSelect = document.createElement("select");
    [
      ["career_page", "Career page"],
      ["job_board", "Job board"]
    ].forEach(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      if (item.sourceType === value) option.selected = true;
      typeSelect.appendChild(option);
    });
    typeCell.appendChild(typeSelect);
    row.appendChild(typeCell);

    const labelCell = document.createElement("td");
    const labelInput = document.createElement("input");
    labelInput.value = item.label || "";
    labelCell.appendChild(labelInput);
    row.appendChild(labelCell);

    appendTextCell(row, item.url);

    const enabledCell = document.createElement("td");
    const enabledInput = document.createElement("input");
    enabledInput.type = "checkbox";
    enabledInput.checked = Boolean(item.enabled);
    enabledCell.appendChild(enabledInput);
    row.appendChild(enabledCell);

    appendTextCell(row, new Date(item.updatedAt).toLocaleString());

    const actions = document.createElement("td");
    actions.className = "row-actions";
    actions.append(
      makeButton("Save", "secondary", () =>
        saveSourceEdit(item.id, {
          label: labelInput.value,
          sourceType: typeSelect.value,
          enabled: enabledInput.checked
        })
      ),
      makeButton("Cancel", "linklike", () => {
        editingSourceId = null;
        renderSources();
      })
    );
    row.appendChild(actions);
    sourcesBody.appendChild(row);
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
  sourcesBody.appendChild(row);
}

function renderSources() {
  const info = applyView(sourcesData, sourcesView, searchSource);
  sourcesSummary.textContent =
    `${sourcesData.length} sources saved` + (sourcesView.search ? ` (${info.total} match)` : "");
  clearElement(sourcesBody);
  if (info.total === 0) {
    appendEmptyRow(sourcesBody, 6, sourcesData.length ? "No matching sources." : "No sources yet.");
  } else {
    info.slice.forEach(renderSourceRow);
  }
  renderPager(sourcesPager, info, (page) => {
    sourcesView.page = page;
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
    setFeedback(sourceFeedback, "Source updated.", "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Sources request failed."), "error");
  }
}

async function toggleSource(item) {
  try {
    await apiFetch(`/api/job-sources/${item.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !item.enabled })
    });
    await loadSources();
    setFeedback(sourceFeedback, item.enabled ? "Source disabled." : "Source enabled.", "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Sources request failed."), "error");
  }
}

async function deleteOneSource(id, name) {
  if (!confirm(`Delete source "${name}"?`)) return;
  try {
    await apiFetch(`/api/job-sources/${id}`, { method: "DELETE" });
    await loadSources();
    setFeedback(sourceFeedback, "Source deleted.", "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Sources request failed."), "error");
  }
}

async function crawlOneSource(id) {
  try {
    setFeedback(sourceFeedback, "Crawling source and running AI review...", "info");
    const result = await apiFetch(`/api/job-sources/${id}/crawl`, { method: "POST" });
    await Promise.all([loadJobs(), loadFilteredJobs(), loadCrawlerHealth()]);
    setFeedback(sourceFeedback, crawlResultMessage(result), "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Crawler request failed."), "error");
  }
}

function searchJob(job) {
  return `${job.title} ${job.company || ""} ${job.location || ""} ${job.aiReason || ""} ${sourceLabel(job)} ${job.sourceUrl} ${job.url}`;
}

function sourceLabel(job) {
  const provider = String(job.provider || "").trim().toLowerCase();
  const providerLabels = {
    adzuna: "Adzuna",
    remotive: "Remotive",
    arbeitnow: "Arbeitnow",
    linkedin: "LinkedIn",
    indeed: "Indeed",
    glassdoor: "Glassdoor",
    greenhouse: "Greenhouse",
    lever: "Lever",
    ashby: "Ashby",
    smartrecruiters: "SmartRecruiters",
    workable: "Workable",
    recruitee: "Recruitee",
    workday: "Workday"
  };
  if (provider && provider !== "generic" && providerLabels[provider]) return providerLabels[provider];

  const sourceUrl = String(job.sourceUrl || "").trim();
  const pseudoSource = sourceUrl.match(/^([a-z0-9_-]+):search$/i)?.[1]?.toLowerCase();
  if (pseudoSource && providerLabels[pseudoSource]) return providerLabels[pseudoSource];

  const raw = sourceUrl && !sourceUrl.includes(":search") ? sourceUrl : String(job.url || "").trim();
  if (!raw) return "Unknown";
  try {
    const host = new URL(raw, window.location.href).hostname.replace(/^www\./, "");
    if (host.includes("linkedin.")) return "LinkedIn";
    if (host.includes("indeed.")) return "Indeed";
    if (host.includes("glassdoor.")) return "Glassdoor";
    if (host.includes("greenhouse.")) return "Greenhouse";
    if (host.includes("lever.")) return "Lever";
    if (host.includes("ashbyhq.")) return "Ashby";
    if (host.includes("smartrecruiters.")) return "SmartRecruiters";
    if (host.includes("workable.")) return "Workable";
    if (host.includes("recruitee.")) return "Recruitee";
    if (host.includes("adzuna.")) return "Adzuna";
    if (host.includes("remotive.")) return "Remotive";
    if (host.includes("arbeitnow.")) return "Arbeitnow";
    return host;
  } catch {
    return raw;
  }
}

function normalizedFilterValue(value) {
  return String(value || "").trim().toLowerCase();
}

function uniqueSortedOptions(values) {
  return Array.from(new Set(values.map((value) => String(value || "").trim()).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );
}

function syncSelectOptions(select, values, allLabel, selectedValue = "") {
  if (!select) return;
  const previous = selectedValue || select.value || "";
  clearElement(select);
  const allOption = document.createElement("option");
  allOption.value = "";
  allOption.textContent = allLabel;
  select.appendChild(allOption);
  values.forEach((value) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
  });
  select.value = values.includes(previous) ? previous : "";
}

function updateJobFilterOptions() {
  syncSelectOptions(jobsSourceFilter, uniqueSortedOptions(jobsData.map(sourceLabel)), "All sources", jobsView.source);
  syncSelectOptions(jobsCompanyFilter, uniqueSortedOptions(jobsData.map((job) => job.company)), "All companies", jobsView.company);
  jobsView.source = jobsSourceFilter?.value || "";
  jobsView.company = jobsCompanyFilter?.value || "";
}

function filterJobs(rows) {
  const source = normalizedFilterValue(jobsView.source);
  const company = normalizedFilterValue(jobsView.company);
  const withinDays = Number(jobsView.withinDays) || 0;
  const cutoff = withinDays > 0 ? Date.now() - withinDays * 24 * 60 * 60 * 1000 : 0;
  const decision = jobsView.decision || "";
  return rows.filter((job) => {
    if (source && normalizedFilterValue(sourceLabel(job)) !== source) return false;
    if (company && normalizedFilterValue(job.company) !== company) return false;
    if (decision && String(job.aiDecision || "") !== decision) return false;
    if (cutoff) {
      const found = job.crawledAt ? new Date(job.crawledAt).getTime() : 0;
      if (!found || found < cutoff) return false;
    }
    return true;
  });
}

function filteredFlags(item) {
  const flags = [];
  if (item.requiresClearance) flags.push("Clearance");
  if (item.requiresCitizenship) flags.push("Citizenship");
  return flags.join(", ");
}

function searchFilteredJob(job) {
  return `${job.title} ${job.company || ""} ${job.location || ""} ${job.aiReason || ""} ${filteredFlags(job)}`;
}

function makePill(text, bg, fg, title) {
  const pill = document.createElement("span");
  pill.textContent = text;
  if (title) pill.title = title;
  pill.style.cssText =
    `display:inline-block;padding:2px 8px;border-radius:10px;font-size:11px;font-weight:600;` +
    `white-space:nowrap;background:${bg};color:${fg};`;
  return pill;
}

// Decision badge + an immigration/sponsorship-viability pill (when the AI scored it).
function buildDecisionCell(item) {
  const cell = document.createElement("td");
  cell.style.whiteSpace = "nowrap";
  const meta = DECISION_META[item.aiDecision];
  if (meta) cell.appendChild(makePill(meta.label, meta.bg, meta.fg));
  else cell.appendChild(document.createTextNode("—"));

  const score = item.immigrationScore;
  if (typeof score === "number" && Number.isFinite(score)) {
    // Green ≥70 (likely sponsors) · amber 40-69 (unknown/mixed) · red <40 (weak/blocked).
    const bg = score >= 70 ? "#1e7d34" : score >= 40 ? "#9a6700" : "#a11";
    const pill = makePill(`Visa ${score}`, bg, "#fff", "Estimated visa-sponsorship / green-card viability (0-100)");
    pill.style.marginLeft = "6px";
    cell.appendChild(pill);
  }
  return cell;
}

// Date a listing was found, with a short relative hint so recent finds stand out.
function formatFound(crawledAt) {
  if (!crawledAt) return "-";
  const then = new Date(crawledAt);
  if (Number.isNaN(then.getTime())) return "-";
  const days = Math.floor((Date.now() - then.getTime()) / (24 * 60 * 60 * 1000));
  const rel = days <= 0 ? "today" : days === 1 ? "1d ago" : `${days}d ago`;
  return `${then.toLocaleDateString()} (${rel})`;
}

function renderJobRow(item) {
  const row = document.createElement("tr");
  const actions = document.createElement("td");
  actions.className = "row-actions matched-job-actions";
  actions.append(
    makeButton("Add to pipeline", "secondary", () => promoteJob(item.id)),
    makeButton("Archive", "secondary", () => archiveJob(item.id)),
    makeButton("Blacklist company", "danger", () => blacklistCompany(item)),
    makeButton("Blacklist board", "danger", () => blacklistBoard(item))
  );
  row.appendChild(actions);

  const titleCell = document.createElement("td");
  const titleText = document.createElement("div");
  titleText.textContent = item.title || "-";
  titleCell.appendChild(titleText);
  if (item.aiExplanation) {
    const why = document.createElement("div");
    why.className = "muted job-why";
    why.textContent = item.aiExplanation;
    titleCell.appendChild(why);
  }
  row.appendChild(titleCell);
  appendTextCell(row, item.company);
  appendTextCell(row, item.location);
  row.appendChild(buildDecisionCell(item));
  appendTextCell(row, formatFound(item.crawledAt));
  appendLinkCell(row, item.url || item.sourceUrl, sourceLabel(item), item.sourceUrl || "-");
  jobsBody.appendChild(row);
}

function renderJobs() {
  updateJobFilterOptions();
  const filteredRows = filterJobs(jobsData);
  const info = applyView(filteredRows, jobsView, searchJob);
  const filterCount = jobsData.length - filteredRows.length;
  jobsSummary.textContent =
    `${jobsData.length} AI-approved jobs saved` +
    (filterCount > 0 ? ` (${filteredRows.length} after filters)` : "") +
    (jobsView.search ? ` (${info.total} search match)` : "");
  clearElement(jobsBody);
  if (info.total === 0) {
    appendEmptyRow(jobsBody, 7, jobsData.length ? "No matching jobs." : "No matched jobs yet.");
  } else {
    info.slice.forEach(renderJobRow);
  }
  renderPager(jobsPager, info, (page) => {
    jobsView.page = page;
    renderJobs();
  });
}

async function loadJobs() {
  jobsData = await apiFetch("/api/job-board-jobs");
  renderJobs();
}

function renderFilteredRow(item) {
  const row = document.createElement("tr");
  appendTextCell(row, item.title);
  appendTextCell(row, item.company);
  appendTextCell(row, item.location);
  appendTextCell(row, item.aiReason || "Filtered by AI");
  appendTextCell(row, filteredFlags(item) || "-");
  appendLinkCell(row, item.url, "Open");
  const actions = document.createElement("td");
  actions.className = "row-actions";
  actions.append(
    makeButton("Archive", "secondary", () => archiveJob(item.id))
  );
  row.appendChild(actions);
  filteredBody.appendChild(row);
}

function renderFilteredJobs() {
  if (!filteredBody) return;
  const q = (filteredSearch?.value || "").trim().toLowerCase();
  const filtered = q
    ? filteredData.filter((job) => searchFilteredJob(job).toLowerCase().includes(q))
    : filteredData;
  if (filteredSummary) {
    filteredSummary.textContent =
      `${filteredData.length} AI-filtered` + (q ? ` (${filtered.length} match)` : "");
  }
  clearElement(filteredBody);
  if (!filtered.length) {
    appendEmptyRow(filteredBody, 7, filteredData.length ? "No matches." : "No AI-filtered jobs yet.");
    return;
  }
  filtered.forEach(renderFilteredRow);
}

async function loadFilteredJobs() {
  filteredData = await apiFetch("/api/job-board-jobs/filtered");
  renderFilteredJobs();
}

async function promoteJob(id) {
  try {
    const result = await apiFetch(`/api/job-board-jobs/${id}/promote`, { method: "POST" });
    await Promise.all([loadJobs(), loadFilteredJobs(), loadArchivedJobs()]);
    setFeedback(
      sourceFeedback,
      result.created > 0 ? "Added to your pipeline." : "Could not add (missing company/title).",
      result.created > 0 ? "success" : "error"
    );
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Could not promote job."), "error");
  }
}

async function archiveJob(id) {
  try {
    await apiFetch(`/api/job-board-jobs/${id}`, { method: "DELETE" });
    await Promise.all([loadJobs(), loadFilteredJobs(), loadArchivedJobs()]);
    setFeedback(sourceFeedback, "Job archived.", "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Could not archive job."), "error");
  }
}

function renderBlacklistedCompanyRow(item) {
  const row = document.createElement("tr");
  appendTextCell(row, item.companyName);
  appendTextCell(row, item.createdAt ? new Date(item.createdAt).toLocaleDateString() : "-");
  const actions = document.createElement("td");
  actions.className = "row-actions";
  actions.append(makeButton("Remove", "secondary", () => removeBlacklistedCompany(item.id)));
  row.appendChild(actions);
  blacklistBody.appendChild(row);
}

function renderBlacklistedCompanies() {
  if (!blacklistBody) return;
  clearElement(blacklistBody);
  if (blacklistSummary) {
    blacklistSummary.textContent = `${blacklistData.length} blocked`;
  }
  if (blacklistData.length === 0) {
    appendEmptyRow(blacklistBody, 3, "No blacklisted companies yet.");
    return;
  }
  blacklistData.forEach(renderBlacklistedCompanyRow);
}

async function loadBlacklistedCompanies() {
  blacklistData = await apiFetch("/api/blacklisted-companies");
  renderBlacklistedCompanies();
}

async function blacklistCompany(item) {
  const label = item.company || "this company";
  if (!confirm(`Blacklist ${label}? Future jobs from this company will be hidden.`)) return;
  try {
    const result = await apiFetch(`/api/job-board-jobs/${item.id}/blacklist-company`, {
      method: "POST"
    });
    await Promise.all([
      loadJobs(),
      loadFilteredJobs(),
      loadArchivedJobs(),
      loadBlacklistedCompanies()
    ]);
    setFeedback(
      sourceFeedback,
      `${result.company?.companyName || label} blacklisted.`,
      "success"
    );
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Could not blacklist company."), "error");
  }
}

async function removeBlacklistedCompany(id) {
  try {
    await apiFetch(`/api/blacklisted-companies/${id}`, { method: "DELETE" });
    await Promise.all([loadBlacklistedCompanies(), loadJobs()]);
    setFeedback(sourceFeedback, "Company removed from blacklist.", "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Could not remove blacklisted company."), "error");
  }
}

// --- Blacklisted job boards ---

function renderBlacklistedBoardRow(item) {
  const row = document.createElement("tr");
  appendTextCell(row, item.boardLabel);
  appendTextCell(row, item.createdAt ? new Date(item.createdAt).toLocaleDateString() : "-");
  const actions = document.createElement("td");
  actions.className = "row-actions";
  actions.append(makeButton("Remove", "secondary", () => removeBlacklistedBoard(item.id)));
  row.appendChild(actions);
  blacklistBoardsBody.appendChild(row);
}

function renderBlacklistedBoards() {
  if (!blacklistBoardsBody) return;
  clearElement(blacklistBoardsBody);
  if (blacklistBoardsSummary) blacklistBoardsSummary.textContent = `${boardBlacklistData.length} blocked`;
  if (boardBlacklistData.length === 0) {
    appendEmptyRow(blacklistBoardsBody, 3, "No blacklisted job boards yet.");
    return;
  }
  boardBlacklistData.forEach(renderBlacklistedBoardRow);
}

async function loadBlacklistedBoards() {
  boardBlacklistData = await apiFetch("/api/blacklisted-job-boards");
  renderBlacklistedBoards();
}

async function blacklistBoard(item) {
  const label = sourceLabel(item) || "this job board";
  if (!confirm(`Blacklist ${label}? Its listings will be hidden and it won't be crawled.`)) return;
  try {
    const result = await apiFetch(`/api/job-board-jobs/${item.id}/blacklist-board`, { method: "POST" });
    await Promise.all([loadJobs(), loadBlacklistedBoards()]);
    setFeedback(sourceFeedback, `${result.board?.boardLabel || label} blacklisted.`, "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Could not blacklist job board."), "error");
  }
}

async function removeBlacklistedBoard(id) {
  try {
    await apiFetch(`/api/blacklisted-job-boards/${id}`, { method: "DELETE" });
    await Promise.all([loadBlacklistedBoards(), loadJobs()]);
    setFeedback(sourceFeedback, "Job board removed from blacklist.", "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Could not remove blacklisted job board."), "error");
  }
}

async function restoreJob(id) {
  try {
    await apiFetch(`/api/job-board-jobs/${id}/restore`, { method: "POST" });
    await Promise.all([loadJobs(), loadFilteredJobs(), loadArchivedJobs()]);
    setFeedback(sourceFeedback, "Job restored from archive.", "success");
  } catch (error) {
    setFeedback(sourceFeedback, parseApiError(error, "Could not restore job."), "error");
  }
}

let archiveData = [];

function renderArchiveRow(item) {
  const row = document.createElement("tr");
  appendTextCell(row, item.title);
  appendTextCell(row, item.company);
  appendTextCell(row, item.location);
  appendLinkCell(row, item.url, "Open");
  const actions = document.createElement("td");
  actions.className = "row-actions";
  actions.append(
    makeButton("Restore", "secondary", () => restoreJob(item.id)),
    makeButton("Add to pipeline", "linklike", () => promoteJob(item.id))
  );
  row.appendChild(actions);
  archiveBody.appendChild(row);
}

function renderArchive() {
  if (!archiveBody) return;
  const q = (archiveSearch?.value || "").trim().toLowerCase();
  const filtered = q
    ? archiveData.filter((job) => searchJob(job).toLowerCase().includes(q))
    : archiveData;
  if (archiveSummary) {
    archiveSummary.textContent =
      `${archiveData.length} archived` + (q ? ` (${filtered.length} match)` : "");
  }
  clearElement(archiveBody);
  if (!filtered.length) {
    appendEmptyRow(archiveBody, 5, archiveData.length ? "No matches." : "No archived jobs yet.");
    return;
  }
  filtered.forEach(renderArchiveRow);
}

async function loadArchivedJobs() {
  archiveData = await apiFetch("/api/job-board-jobs/archived");
  renderArchive();
}

function formatDuration(durationMs) {
  const seconds = Math.round((Number(durationMs) || 0) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

function setProgressBar(bar, value, target) {
  if (!bar) return;
  const count = Math.max(0, Number(value) || 0);
  const max = Math.max(1, Number(target) || 1);
  bar.style.width = `${Math.min(100, Math.round((count / max) * 100))}%`;
}

async function loadSessionProgress() {
  const since = authSessionStartedAt();
  const payload = await apiFetch(`/api/crawler/progress?since=${encodeURIComponent(since)}`);
  const crawler = payload.crawler || {};
  const aiReview = payload.aiReview || {};
  const jobsFound = Number(crawler.jobsFound ?? 0);
  const crawlerRuns = Number(crawler.runs ?? 0);
  const aiPasses = Number(aiReview.passes ?? 0);
  const aiReviewed = Number(aiReview.reviewed ?? 0);
  const matchesAdded = Number(aiReview.matchingJobsAdded ?? aiReview.approved ?? 0);

  if (sessionCrawlerUptime) sessionCrawlerUptime.textContent = formatDuration(payload.elapsedMs);
  if (sessionCrawlerFound) sessionCrawlerFound.textContent = String(jobsFound);
  if (sessionCrawlerRuns) sessionCrawlerRuns.textContent = String(crawlerRuns);
  if (sessionAiPasses) sessionAiPasses.textContent = `${aiPasses} pass(es)`;
  if (sessionAiReviewed) sessionAiReviewed.textContent = String(aiReviewed);
  if (sessionAiMatches) sessionAiMatches.textContent = String(matchesAdded);
  setProgressBar(sessionCrawlerBar, jobsFound, 50);
  setProgressBar(sessionAiBar, matchesAdded || aiReviewed, matchesAdded ? 25 : 50);
  if (sessionProgressNote) {
    const started = new Date(payload.since).toLocaleTimeString();
    sessionProgressNote.textContent =
      `Counting since login at ${started}. Background refresh runs every 30 seconds on this page.`;
  }
}

function startSessionProgressPolling() {
  if (sessionProgressTimer) clearInterval(sessionProgressTimer);
  void loadSessionProgress().catch(() => {
    if (sessionProgressNote) sessionProgressNote.textContent = "Session progress is not available yet.";
  });
  sessionProgressTimer = setInterval(() => {
    void loadSessionProgress().catch(() => {
      if (sessionProgressNote) sessionProgressNote.textContent = "Session progress refresh failed.";
    });
  }, 30_000);
}

async function loadCrawlerHealth() {
  const payload = await apiFetch("/api/crawler/health");
  const summary = payload.summary || {};
  crawlerLastRun.textContent = summary.lastRunAt
    ? `${new Date(summary.lastRunAt).toLocaleString()} (${summary.lastRunStatus || "n/a"})`
    : "No runs yet";
  crawlerSuccessRate.textContent = `${summary.successRateLast24h ?? 0}%`;
  crawlerNewJobs.textContent = String(summary.newJobsLast24h ?? 0);
  crawlerSourceCount.textContent = String(summary.sourcesCount ?? 0);
  crawlerHealthNote.textContent =
    summary.minutesSinceLastRun === null || summary.minutesSinceLastRun === undefined
      ? "Crawler has not run yet."
      : `Last run ${summary.minutesSinceLastRun} minute(s) ago. Avg duration ${formatDuration(summary.averageDurationMs)}.`;
}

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
  setFeedback(sourceFeedback, `Reading ${file.name}...`, "info");
  const fileBase64 = await fileToBase64(file);
  if (!fileBase64) throw new Error("The selected file is empty or unreadable");
  setFeedback(sourceFeedback, "Extracting sources...", "info");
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
    sourceFeedback,
    `Imported ${result.urlsImported} URL(s) and added ${result.searchUrlsAdded} company search(es).`,
    "success"
  );
}

async function loadBatchBackends() {
  try {
    const [backendPayload, connections] = await Promise.all([
      loadLocalAiBackends(),
      apiFetch("/api/connections")
    ]);
    populateAiTargetSelect(batchBackend, backendPayload, { cloudConnections: connections });
  } catch {
    try {
      populateAiTargetSelect(batchBackend, await loadLocalAiBackends());
    } catch {
      // Leave the current default option in place.
    }
  }
}

function setBar(bar, count, total) {
  bar.style.width = `${total > 0 ? Math.round((count / total) * 100) : 0}%`;
}

function renderBatchErrors(errors) {
  clearElement(batchErrors);
  (errors || []).slice(0, 50).forEach((error) => {
    const row = document.createElement("div");
    row.textContent = `${error.url} - ${error.error}`;
    batchErrors.appendChild(row);
  });
}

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
      return;
    }
    const totalUrls = batch.totalUrls || total || 1;
    setBar(batchCrawlBar, batch.crawled, totalUrls);
    batchCrawlCount.textContent = `${batch.crawled}/${totalUrls}`;
    setBar(batchExtractBar, batch.extracted, totalUrls);
    batchExtractCount.textContent = `${batch.extracted}/${totalUrls}`;
    batchSummary.textContent = `Saved ${batch.listingsSaved} listing(s) | ${batch.failed} failed | backend: ${batch.backend}`;
    renderBatchErrors(batch.errors);
    if (batch.status === "running") {
      batchStage.textContent =
        batch.stage === "resolving"
          ? "Resolving company career pages..."
          : `Crawling and extracting ${totalUrls} URL(s)...`;
    }
    if (batch.status === "done" || batch.status === "failed") {
      clearInterval(batchPollTimer);
      batchPollTimer = null;
      batchStage.textContent = batch.status === "done" ? "Done." : "Finished with errors.";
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
  const file = batchFile?.files?.[0];
  if (!file) {
    setFeedback(batchFeedback, "Choose a URL or company file first.", "error");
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
    const selection = parseAiTargetSelection(String(batchBackend?.value || ""));
    if (selection.connectionId) body.connectionId = selection.connectionId;
    if (selection.localBackend) body.localBackend = selection.localBackend;
    const result = await uploadBatch(body, (pct) => {
      batchUploadBar.style.width = `${pct}%`;
      batchUploadPct.textContent = `${pct}%`;
    });
    batchUploadBar.style.width = "100%";
    batchUploadPct.textContent = "100%";
    batchStage.textContent = `Crawling and extracting ${result.totalUrls} URL(s)...`;
    pollBatch(result.batchId, result.totalUrls);
  } catch (error) {
    setFeedback(batchFeedback, parseApiError(error, "Bulk import failed."), "error");
    batchStart.disabled = false;
  }
}

let criteriaMaxChars = 6000;

function updateCriteriaCharcount() {
  if (!criteriaCharcount || !criteriaText) return;
  const len = criteriaText.value.length;
  criteriaCharcount.textContent = `${len} / ${criteriaMaxChars} chars`;
  criteriaCharcount.style.color = len > criteriaMaxChars ? "var(--danger, #c0392b)" : "";
}

async function loadCriteria() {
  if (!criteriaText) return;
  try {
    const data = await apiFetch("/api/role-search/criteria");
    criteriaMaxChars = Number(data.maxChars) || criteriaMaxChars;
    criteriaText.value = data.criteria || "";
    if (criteriaEnabled) criteriaEnabled.checked = data.enabled !== false;
    if (criteriaStatus) {
      criteriaStatus.textContent = data.criteria
        ? `Saved${data.sourceName ? ` from ${data.sourceName}` : ""}${data.enabled === false ? " (disabled)" : " (active)"}`
        : "Not set";
    }
    updateCriteriaCharcount();
  } catch (error) {
    if (criteriaStatus) criteriaStatus.textContent = "Could not load";
    setFeedback(criteriaFeedback, parseApiError(error, "Could not load criteria."), "error");
  }
}

async function saveCriteriaText() {
  if (!criteriaText) return;
  const value = criteriaText.value.trim();
  if (value.length > criteriaMaxChars) {
    setFeedback(criteriaFeedback, `Criteria is too long (${value.length}/${criteriaMaxChars} chars). Trim it and try again.`, "error");
    return;
  }
  try {
    if (saveCriteriaButton) saveCriteriaButton.disabled = true;
    setFeedback(criteriaFeedback, "Saving criteria...", "info");
    const saved = await apiFetch("/api/role-search/criteria", {
      method: "POST",
      body: JSON.stringify({ criteria: value, enabled: criteriaEnabled ? criteriaEnabled.checked : true })
    });
    if (criteriaStatus) {
      criteriaStatus.textContent = saved.criteria
        ? `Saved${saved.enabled === false ? " (disabled)" : " (active)"}`
        : "Not set";
    }
    setFeedback(
      criteriaFeedback,
      value
        ? "Criteria saved. The next smart-search review will apply it."
        : "Criteria cleared.",
      "success"
    );
  } catch (error) {
    setFeedback(criteriaFeedback, parseApiError(error, "Could not save criteria."), "error");
  } finally {
    if (saveCriteriaButton) saveCriteriaButton.disabled = false;
  }
}

// Plain-text files are read in the browser; binary types (pdf/docx) go to the server extractor.
async function handleCriteriaFile(file) {
  const isText = /\.(md|markdown|txt|text|json)$/i.test(file.name);
  setFeedback(criteriaFeedback, `Reading ${file.name}...`, "info");
  let text;
  if (isText) {
    text = await file.text();
  } else {
    const fileBase64 = await fileToBase64(file);
    if (!fileBase64) throw new Error("The selected file is empty or unreadable");
    const result = await apiFetch("/api/role-search/criteria/extract", {
      method: "POST",
      body: JSON.stringify({ fileName: file.name, fileBase64 })
    });
    text = result.text || "";
  }
  text = String(text).slice(0, criteriaMaxChars);
  criteriaText.value = text;
  updateCriteriaCharcount();
  setFeedback(criteriaFeedback, `Loaded ${file.name}. Review it, then Save Criteria.`, "info");
}

function wireControls() {
  wireSortableHeaders(sourcesBody, sourcesView, renderSources);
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
  jobsSourceFilter?.addEventListener("change", () => {
    jobsView.source = jobsSourceFilter.value;
    jobsView.page = 0;
    renderJobs();
  });
  jobsCompanyFilter?.addEventListener("change", () => {
    jobsView.company = jobsCompanyFilter.value;
    jobsView.page = 0;
    renderJobs();
  });
  jobsDateFilter?.addEventListener("change", () => {
    jobsView.withinDays = Number(jobsDateFilter.value) || 0;
    jobsView.page = 0;
    renderJobs();
  });
  jobsDecisionFilter?.addEventListener("change", () => {
    jobsView.decision = jobsDecisionFilter.value;
    jobsView.page = 0;
    renderJobs();
  });
  filteredSearch?.addEventListener("input", renderFilteredJobs);
  archiveSearch?.addEventListener("input", renderArchive);

  profileForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await saveCurrentProfile();
      setFeedback(
        finderFeedback,
        "Profile saved. The scheduled crawler and AI review (about every 20 minutes) will pick it up automatically.",
        "success"
      );
    } catch (error) {
      setFeedback(finderFeedback, parseApiError(error, "Could not save profile."), "error");
    }
  });

  // Selecting a saved profile loads it into the form for editing.
  profileSelect?.addEventListener("change", async () => {
    if (!profileSelect.value) {
      resetProfileForm();
      return;
    }
    try {
      await loadSelectedProfile();
      setFeedback(finderFeedback, "Loaded for editing. Change fields and Update Profile.", "info");
    } catch (error) {
      setFeedback(finderFeedback, parseApiError(error, "Could not load profile."), "error");
    }
  });
  document.getElementById("load-profile")?.addEventListener("click", async () => {
    try {
      await loadSelectedProfile();
      setFeedback(finderFeedback, "Loaded for editing. Change fields and Update Profile.", "info");
    } catch (error) {
      setFeedback(finderFeedback, parseApiError(error, "Could not load profile."), "error");
    }
  });
  document.getElementById("delete-profile")?.addEventListener("click", async () => {
    try {
      await deleteCurrentProfile();
      setFeedback(finderFeedback, "Profile deleted.", "success");
    } catch (error) {
      setFeedback(finderFeedback, parseApiError(error, "Could not delete profile."), "error");
    }
  });
  document.getElementById("new-profile")?.addEventListener("click", () => {
    resetProfileForm();
    setFeedback(finderFeedback, "Ready for a new profile.", "info");
  });
  addBoardSourcesButton?.addEventListener("click", addBoardSourcesFromProfile);

  sourceForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(sourceForm);
    try {
      await apiFetch("/api/job-sources", {
        method: "POST",
        body: JSON.stringify({
          url: String(data.get("sourceUrl") || ""),
          sourceType: String(data.get("sourceType") || "career_page"),
          label: String(data.get("sourceLabel") || "")
        })
      });
      sourceForm.reset();
      await loadSources();
      setFeedback(sourceFeedback, "Source saved.", "success");
    } catch (error) {
      setFeedback(sourceFeedback, parseApiError(error, "Could not save source."), "error");
    }
  });
  importButton?.addEventListener("click", () => importInput?.click());
  importInput?.addEventListener("change", async () => {
    if (!importInput.files?.[0]) return;
    try {
      await handleImport(importInput.files[0]);
    } catch (error) {
      setFeedback(sourceFeedback, parseApiError(error, "Source import failed."), "error");
    } finally {
      importInput.value = "";
    }
  });
  crawlButton?.addEventListener("click", async () => {
    try {
      setFeedback(sourceFeedback, "Crawling all saved sources and running AI review...", "info");
      const result = await apiFetch("/api/job-sources/crawl", {
        method: "POST",
        body: JSON.stringify({ maxSources: 80 })
      });
      await Promise.all([
        loadJobs(),
        loadFilteredJobs(),
        loadBlacklistedCompanies(),
        loadCrawlerHealth(),
        loadSessionProgress()
      ]);
      setFeedback(
        sourceFeedback,
        crawlResultMessage(result),
        "success"
      );
    } catch (error) {
      setFeedback(sourceFeedback, parseApiError(error, "Crawler request failed."), "error");
    }
  });
  batchStart?.addEventListener("click", startBatch);

  saveCriteriaButton?.addEventListener("click", saveCriteriaText);
  criteriaText?.addEventListener("input", updateCriteriaCharcount);
  uploadCriteriaButton?.addEventListener("click", () => criteriaFileInput?.click());
  criteriaFileInput?.addEventListener("change", async () => {
    if (!criteriaFileInput.files?.[0]) return;
    try {
      await handleCriteriaFile(criteriaFileInput.files[0]);
    } catch (error) {
      setFeedback(criteriaFeedback, parseApiError(error, "Could not read the file."), "error");
    } finally {
      criteriaFileInput.value = "";
    }
  });
  criteriaEnabled?.addEventListener("change", saveCriteriaText);
}

async function init() {
  wireControls();
  await requireAuth();
  try {
    await loadPreferredStatesOptions();
  } catch {
    // Keep the rest of Job Finder usable even if the option list fails to load.
  }
  await Promise.all([
    loadProfilesList(),
    loadLatestProfile(),
    loadSources(),
    loadJobs(),
    loadFilteredJobs(),
    loadArchivedJobs(),
    loadBlacklistedCompanies(),
    loadBlacklistedBoards(),
    loadCrawlerHealth(),
    loadSessionProgress(),
    loadBatchBackends(),
    loadCriteria()
  ]);
  startSessionProgressPolling();
  // Set the Save/Update label + Delete state for the initially loaded profile.
  updateProfileFormMode();
}

init().catch((error) => {
  setFeedback(finderFeedback, parseApiError(error, "Job Finder failed to load."), "error");
});
