import {
  apiFetch,
  apiFetchRaw,
  appendChatMessage,
  clearElement,
  loadLocalAiBackends,
  parseAiTargetSelection,
  populateAiTargetSelect,
  readNdjsonStream,
  requireAuth,
  setFeedback,
  setRouteStatus
} from "./common.js?v=13";

const logEl = document.getElementById("ai-tab-log");
const form = document.getElementById("ai-tab-form");
const feedback = document.getElementById("ai-tab-feedback");
const messageInput = document.getElementById("ai-tab-message");
const routeStatus = document.getElementById("ai-tab-route");
const semanticMemoryEl = document.getElementById("ai-tab-semantic-memory");
const semanticStatusEl = document.getElementById("ai-tab-semantic-status");
const userProfileEl = document.getElementById("ai-tab-user-profile");
const factForm = document.getElementById("ai-fact-form");
const factCategorySelect = document.getElementById("ai-fact-category");
const factValueInput = document.getElementById("ai-fact-value");
const factEvidenceInput = document.getElementById("ai-fact-evidence");
const rejectedFactsEl = document.getElementById("ai-fact-rejected");
const jdForm = document.getElementById("jd-form");
const jdResultEl = document.getElementById("jd-result");
const jdFeedback = document.getElementById("jd-feedback");
const jdAnalyzeBtn = document.getElementById("jd-analyze");
const modelSelect = document.getElementById("ai-tab-model");
const reasoningToggle = document.getElementById("ai-tab-reasoning");
const readyStateEl = document.getElementById("ai-tab-ready-state");
const longPastePanel = document.getElementById("ai-long-paste-panel");
const longPasteSummary = document.getElementById("ai-long-paste-summary");
const analyzeInsteadButton = document.getElementById("ai-analyze-instead");
const dismissLongPasteButton = document.getElementById("ai-dismiss-long-paste");
const jdDrawer = document.getElementById("jd-drawer");
const jdTextInput = document.getElementById("jd-text");
const jdImageInput = document.getElementById("jd-image-input");
const jdFromImageBtn = document.getElementById("jd-from-image");
const jdImageStatus = document.getElementById("jd-image-status");

/** Read a File as base64 (strips the data: URL prefix) for upload. */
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

// JD-from-screenshot: OCR/extract an image or document into the JD textarea.
jdFromImageBtn?.addEventListener("click", () => jdImageInput?.click());
jdImageInput?.addEventListener("change", async () => {
  const file = jdImageInput.files && jdImageInput.files[0];
  if (!file) return;
  if (jdImageStatus) jdImageStatus.textContent = "Reading…";
  try {
    const fileBase64 = await fileToBase64(file);
    const res = await apiFetch("/api/resume-lab/extract", {
      method: "POST",
      body: JSON.stringify({ fileName: file.name, fileBase64 })
    });
    const text = (res && res.text) || "";
    if (jdTextInput) jdTextInput.value = text;
    if (jdImageStatus) jdImageStatus.textContent = `Loaded ${text.length} chars from ${file.name}`;
  } catch (err) {
    if (jdImageStatus) jdImageStatus.textContent = "Could not read that file — try a clearer image";
  } finally {
    jdImageInput.value = "";
  }
});
const LONG_CHAT_WARNING_CHARS = 7000;
const JD_EFFECTIVE_CHARS = 12000;
let aiPageReady = false;
let aiPageFailed = false;
let dismissedLongPasteKey = "";

// [value, label] — must match PROFILE_FACT_CATEGORIES on the server.
const FACT_CATEGORIES = [
  ["role_target", "Role target"],
  ["skill", "Skill"],
  ["industry", "Industry"],
  ["location_preference", "Location preference"],
  ["work_preference", "Work preference"],
  ["strength", "Strength"],
  ["constraint", "Constraint"],
  ["deal_breaker", "Deal-breaker"],
  ["resume_evidence", "Resume evidence"],
  ["job_search_preference", "Job-search preference"]
];

// Grow the composer textarea with its content, up to the CSS max-height (200px).
function autoGrowMessage() {
  if (!messageInput) return;
  messageInput.style.height = "auto";
  messageInput.style.height = `${Math.min(messageInput.scrollHeight, 200)}px`;
}

function setAiReadyState(message, state = "info") {
  if (!readyStateEl) return;
  readyStateEl.textContent = message;
  readyStateEl.dataset.state = state;
}

function longPasteKey(message) {
  return message.slice(0, 2000);
}

function looksLikeJobDescription(message) {
  const text = message.toLowerCase();
  if (text.length < 1200) return false;
  const signals = [
    /\bjob description\b/,
    /\babout the role\b/,
    /\bresponsibilit(?:y|ies)\b/,
    /\bqualifications?\b/,
    /\brequirements?\b/,
    /\bmust[- ]have\b/,
    /\bnice[- ]to[- ]have\b/,
    /\bbenefits?\b/,
    /\bsalary\b/,
    /\byears? of experience\b/,
    /\bwe are looking for\b/
  ];
  const matches = signals.filter((pattern) => pattern.test(text)).length;
  return matches >= 2 || (text.length >= 3000 && matches >= 1);
}

function longPasteReason(message) {
  if (looksLikeJobDescription(message)) {
    return "This looks like a job description.";
  }
  if (message.length >= LONG_CHAT_WARNING_CHARS) {
    return "Large paste detected.";
  }
  return "";
}

function hideLongPastePanel() {
  if (longPastePanel) longPastePanel.hidden = true;
}

function updateLongPastePanel() {
  if (!messageInput || !longPastePanel) return;
  const message = messageInput.value.trim();
  const reason = longPasteReason(message);
  if (!reason || dismissedLongPasteKey === longPasteKey(message)) {
    hideLongPastePanel();
    return;
  }
  if (longPasteSummary) longPasteSummary.textContent = reason;
  longPastePanel.hidden = false;
}

function moveChatTextToJdAnalyzer() {
  const message = String(messageInput?.value || "").trim();
  if (!message) return;
  if (jdTextInput) jdTextInput.value = message;
  if (jdDrawer) jdDrawer.open = true;
  dismissedLongPasteKey = longPasteKey(message);
  hideLongPastePanel();
  setFeedback(jdFeedback, "Copied from chat. Add role/company if helpful, then Analyze JD.", "info");
  jdTextInput?.focus();
}

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") {
      return parsed.details ? `${parsed.error}: ${parsed.details}` : parsed.error;
    }
  } catch {
    return "AI request failed.";
  }
  return "AI request failed.";
}

function setSending(isSending) {
  if (!messageInput) return;
  messageInput.disabled = isSending;
  messageInput.setAttribute("aria-busy", isSending ? "true" : "false");
}

function renderLog(messages) {
  clearElement(logEl);
  if (!messages.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No conversation yet. Start chatting with AI.";
    logEl.appendChild(empty);
    return;
  }
  messages.forEach((item) => {
    appendChatMessage(logEl, item.role, item.content);
  });
  logEl.scrollTop = logEl.scrollHeight;
}

async function loadMemory() {
  const messages = await apiFetch("/api/ai/memory?scope=conversation");
  renderLog(messages);
}

function formatDateTime(value) {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Never" : date.toLocaleString();
}

function renderUserProfile(profile) {
  if (!userProfileEl) return;
  clearElement(userProfileEl);

  const counts = profile?.counts || {};
  const meta = document.createElement("div");
  meta.className = "profile-meta";
  meta.textContent =
    `Active ${counts.active || 0} · Draft ${counts.draft || 0} · Confirmed ${counts.confirmed || 0}` +
    (counts.needsReview ? ` · ⚠ ${counts.needsReview} needs review` : "") +
    ` · Updated ${formatDateTime(profile?.lastUpdatedAt)}`;
  userProfileEl.appendChild(meta);

  const summary = document.createElement("pre");
  summary.className = "profile-summary";
  summary.textContent = profile?.summary || "No active profile facts yet.";
  userProfileEl.appendChild(summary);

  if (!Array.isArray(profile?.sections) || profile.sections.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "Add profile facts through the API or future profile editor.";
    userProfileEl.appendChild(empty);
    return;
  }

  const sections = document.createElement("div");
  sections.className = "profile-sections";
  profile.sections.forEach((section) => {
    const group = document.createElement("section");
    group.className = "profile-section";

    const title = document.createElement("h3");
    title.textContent = section.title;
    group.appendChild(title);

    const list = document.createElement("ul");
    section.facts.forEach((fact) => {
      list.appendChild(factListItem(fact.text, fact.id, fact.status, fact.needsReview));
    });
    group.appendChild(list);
    sections.appendChild(group);
  });
  userProfileEl.appendChild(sections);
}

function factActionButton(label, onClick, variant) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `fact-action${variant ? ` ${variant}` : ""}`;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

/** A profile-fact row with status pill + Confirm/Reject/Restore controls. */
function factListItem(text, id, status, needsReview = false) {
  const item = document.createElement("li");
  item.className = "fact-row";

  const label = document.createElement("span");
  label.className = "fact-text";
  label.textContent = text;
  item.appendChild(label);

  if (status === "draft") {
    const pill = document.createElement("span");
    pill.className = "profile-pill";
    pill.textContent = "draft";
    item.appendChild(pill);
  }
  if (needsReview) {
    const pill = document.createElement("span");
    pill.className = "profile-pill review";
    pill.textContent = "⚠ needs review";
    item.appendChild(pill);
  }

  const actions = document.createElement("span");
  actions.className = "fact-actions";
  if (status === "draft") {
    actions.appendChild(factActionButton("Confirm", () => updateFactStatus(id, "active")));
  }
  if (status === "rejected") {
    actions.appendChild(factActionButton("Restore", () => updateFactStatus(id, "active")));
  } else {
    actions.appendChild(factActionButton("Reject", () => updateFactStatus(id, "rejected"), "danger"));
  }
  item.appendChild(actions);
  return item;
}

/** Render the model fact value (string/object) to readable text. */
function factText(fact) {
  const value = fact?.value;
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    return value.label || value.value || value.name || JSON.stringify(value);
  }
  return fact?.factKey || String(value ?? "");
}

async function updateFactStatus(id, status) {
  try {
    await apiFetch(`/api/ai/profile/facts/${id}/status`, {
      method: "PATCH",
      body: JSON.stringify({ status })
    });
    await Promise.all([loadUserProfile(), loadRejectedFacts()]);
    setFeedback(
      feedback,
      status === "active" ? "Fact confirmed." : status === "rejected" ? "Fact rejected." : "Fact updated.",
      "success"
    );
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function loadUserProfile() {
  try {
    renderUserProfile(await apiFetch("/api/ai/profile"));
  } catch {
    renderUserProfile({ summary: "Profile unavailable.", sections: [], counts: {} });
  }
}

function populateFactCategories() {
  if (!factCategorySelect) return;
  clearElement(factCategorySelect);
  FACT_CATEGORIES.forEach(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    factCategorySelect.appendChild(option);
  });
}

async function loadRejectedFacts() {
  if (!rejectedFactsEl) return;
  clearElement(rejectedFactsEl);
  let facts = [];
  try {
    facts = await apiFetch("/api/ai/profile/facts?status=rejected");
  } catch {
    facts = [];
  }
  if (!Array.isArray(facts) || facts.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No rejected facts.";
    rejectedFactsEl.appendChild(empty);
    return;
  }
  const list = document.createElement("ul");
  facts.forEach((fact) => {
    list.appendChild(factListItem(factText(fact), fact.id, "rejected"));
  });
  rejectedFactsEl.appendChild(list);
}

function renderSemanticStatus(status) {
  if (!semanticStatusEl) return;
  clearElement(semanticStatusEl);

  const pill = document.createElement("span");
  const state = status?.status || "degraded";
  const className =
    state === "healthy"
      ? "health-status-success"
      : state === "disabled"
        ? "health-status-skipped"
        : "health-status-partial";
  pill.className = `health-status ${className}`;
  pill.textContent = state === "healthy" ? "Memory ready" : state === "disabled" ? "Memory off" : "Memory degraded";

  const detail = document.createElement("span");
  detail.className = "muted";
  const model = status?.model ? `${status.backend || "embedding"} / ${status.model}` : "No embedding model";
  const count = typeof status?.store?.itemCount === "number" ? ` · ${status.store.itemCount} saved` : "";
  detail.textContent = `${status?.details || "Semantic memory status unavailable."} ${model}${count}`;

  semanticStatusEl.append(pill, detail);

  const errors = [status?.embedding?.error, status?.store?.error].filter(Boolean);
  if (errors.length > 0) {
    const errorLine = document.createElement("div");
    errorLine.className = "memory-status-error";
    errorLine.textContent = errors.join(" | ");
    semanticStatusEl.appendChild(errorLine);
  }
}

function renderSemanticMemory(items, status = null) {
  if (!semanticMemoryEl) return;
  clearElement(semanticMemoryEl);
  if (!Array.isArray(items) || !items.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent =
      status?.status === "disabled"
        ? "Semantic memory is off; chat still works without durable vector recall."
        : status?.status === "degraded"
          ? "Semantic memory is unavailable right now; profile facts and chat history still work."
          : "No semantic memory yet.";
    semanticMemoryEl.appendChild(empty);
    return;
  }

  items.forEach((item) => {
    const row = document.createElement("div");
    row.className = "memory-item";

    const meta = document.createElement("div");
    meta.className = "memory-meta";
    const confidence =
      typeof item.confidence === "number" ? ` | confidence ${item.confidence.toFixed(2)}` : "";
    meta.textContent = `${item.type || "semantic"}${confidence}`;

    const content = document.createElement("div");
    content.textContent = item.content || "";

    row.append(meta, content);
    semanticMemoryEl.appendChild(row);
  });
}

async function loadSemanticMemory() {
  let status = null;
  try {
    status = await apiFetch("/api/ai/memory/status");
    renderSemanticStatus(status);
  } catch {
    status = { status: "degraded", details: "Semantic memory status unavailable." };
    renderSemanticStatus(status);
  }

  try {
    const items = await apiFetch("/api/ai/memory/recent");
    renderSemanticMemory(items, status);
  } catch {
    renderSemanticMemory([], status);
  }
}

async function loadModelOptions() {
  if (!modelSelect) return;
  try {
    const [backendPayload, connections] = await Promise.all([
      loadLocalAiBackends(),
      apiFetch("/api/connections")
    ]);
    populateAiTargetSelect(modelSelect, backendPayload, { cloudConnections: connections });
  } catch {
    try {
      populateAiTargetSelect(modelSelect, await loadLocalAiBackends());
    } catch {
      // Leave the current default option in place.
    }
  }
}

function jdSection(title, items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const wrap = document.createElement("div");
  wrap.className = "jd-section";
  const heading = document.createElement("h4");
  heading.textContent = title;
  const list = document.createElement("ul");
  items.forEach((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    list.appendChild(li);
  });
  wrap.append(heading, list);
  return wrap;
}

function renderJdAnalysis(analysis) {
  if (!jdResultEl) return;
  clearElement(jdResultEl);
  if (!analysis) return;

  if (analysis.truncated) {
    const note = document.createElement("div");
    note.className = "jd-truncation-note";
    const analyzedChars = analysis.analyzedChars || JD_EFFECTIVE_CHARS;
    const inputChars = analysis.inputChars || analyzedChars;
    note.textContent =
      analysis.notice ||
      `Only the first ${analyzedChars.toLocaleString()} of ${inputChars.toLocaleString()} characters were analyzed.`;
    jdResultEl.appendChild(note);
  }

  const score = document.createElement("div");
  score.className = "jd-score";
  score.textContent = `Match: ${analysis.matchScore || 0}/100`;
  jdResultEl.appendChild(score);
  if (analysis.matchReason) {
    const reason = document.createElement("p");
    reason.className = "muted";
    reason.textContent = analysis.matchReason;
    jdResultEl.appendChild(reason);
  }
  [
    ["Must-haves", analysis.mustHaves],
    ["Nice-to-haves", analysis.niceToHaves],
    ["Likely gaps / risks", analysis.gaps],
    ["Resume tailoring bullets", analysis.resumeBullets]
  ].forEach(([title, items]) => {
    const section = jdSection(title, items);
    if (section) jdResultEl.appendChild(section);
  });
  if (analysis.coverLetterAngle) {
    const wrap = document.createElement("div");
    wrap.className = "jd-section";
    const heading = document.createElement("h4");
    heading.textContent = "Cover-letter angle";
    const body = document.createElement("p");
    body.textContent = analysis.coverLetterAngle;
    wrap.append(heading, body);
    jdResultEl.appendChild(wrap);
  }
  const facts = renderSuggestedFacts(analysis.suggestedFacts);
  if (facts) jdResultEl.appendChild(facts);
}

function renderSuggestedFacts(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const wrap = document.createElement("div");
  wrap.className = "jd-section";
  const heading = document.createElement("h4");
  heading.textContent = "Suggested profile facts";
  wrap.appendChild(heading);
  items.forEach((fact) => {
    if (!fact || !fact.value || !fact.category) return;
    const row = document.createElement("div");
    row.className = "jd-fact-row";
    const text = document.createElement("span");
    text.className = "fact-text";
    text.textContent = `${fact.value} (${fact.category})`;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "fact-action";
    button.textContent = "Save";
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await apiFetch("/api/ai/profile/facts", {
          method: "POST",
          body: JSON.stringify({
            category: fact.category,
            value: fact.value,
            sources: [{ sourceType: "manual", sourceLabel: "From JD analysis" }]
          })
        });
        button.textContent = "Saved";
        await Promise.all([loadUserProfile(), loadRejectedFacts()]);
      } catch (error) {
        button.disabled = false;
        setFeedback(jdFeedback, parseApiError(error), "error");
      }
    });
    row.append(text, button);
    wrap.appendChild(row);
  });
  return wrap;
}

async function init() {
  setAiReadyState("AI loading...");
  await requireAuth();
  populateFactCategories();

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const message = String(data.get("aiTabMessage") || "").trim();
    if (!message) {
      return;
    }
    if (!aiPageReady) {
      setFeedback(
        feedback,
        aiPageFailed ? "AI failed to load. Refresh after signing in and try again." : "AI is still loading. Try again in a moment.",
        aiPageFailed ? "error" : "info"
      );
      return;
    }
    setSending(true);
    const pasteReason = longPasteReason(message);
    setFeedback(
      feedback,
      pasteReason
        ? `${pasteReason} Analyze JD is more reliable; chat will still use trimmed context.`
        : "Thinking with edge AI...",
      "info"
    );

    appendChatMessage(logEl, "user", message);
    const assistantNode = appendChatMessage(logEl, "assistant", "");
    const assistantBody = assistantNode.lastElementChild;
    logEl.scrollTop = logEl.scrollHeight;

    try {
      const selectedTarget = String(modelSelect?.value || "");
      const selection = parseAiTargetSelection(selectedTarget);
      const reasoning = Boolean(reasoningToggle?.checked);
      const response = await apiFetchRaw("/api/ai/chat/stream", {
        method: "POST",
        body: JSON.stringify({
          message,
          scope: "conversation",
          includeRecentOpportunities: true,
          ...(reasoning ? { reasoning: true } : {}),
          ...selection
        })
      });

      let streamError = null;
      let meta = null;
      // Reasoning answers think first (no tokens during that), so show a placeholder.
      let thinking = reasoning;
      if (thinking) assistantBody.textContent = "Thinking…";
      await readNdjsonStream(response, (event) => {
        if (event.type === "token") {
          if (thinking) { assistantBody.textContent = ""; thinking = false; }
          assistantBody.textContent += event.value;
          logEl.scrollTop = logEl.scrollHeight;
        } else if (event.type === "done") {
          meta = event;
        } else if (event.type === "error") {
          streamError = event.error;
        }
      });

      if (streamError) {
        throw new Error(JSON.stringify({ error: streamError }));
      }

      setRouteStatus(routeStatus, meta);
      form.reset();
      autoGrowMessage();
      hideLongPastePanel();
      if (modelSelect) modelSelect.value = selectedTarget;
      await Promise.all([loadMemory(), loadUserProfile(), loadSemanticMemory(), loadModelOptions()]);
      setFeedback(feedback, `AI replied via ${meta?.route || "local"}.`, "success");
    } catch (error) {
      assistantNode.remove();
      setFeedback(feedback, parseApiError(error), "error");
    } finally {
      setSending(false);
      messageInput?.focus();
    }
  });

  // Enter sends; Shift+Enter inserts a newline. Ignore while an IME is composing.
  messageInput?.addEventListener("input", () => {
    autoGrowMessage();
    updateLongPastePanel();
  });
  messageInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form?.requestSubmit();
    }
  });

  analyzeInsteadButton?.addEventListener("click", moveChatTextToJdAnalyzer);

  dismissLongPasteButton?.addEventListener("click", () => {
    dismissedLongPasteKey = longPasteKey(String(messageInput?.value || "").trim());
    hideLongPastePanel();
    messageInput?.focus();
  });

  document.getElementById("ai-tab-clear")?.addEventListener("click", async () => {
    if (!confirm("Clear AI memory for this profile conversation?")) {
      return;
    }
    try {
      await apiFetch("/api/ai/memory/clear", {
        method: "POST",
        body: JSON.stringify({ scope: "conversation" })
      });
      await loadMemory();
      setFeedback(feedback, "AI memory cleared for this profile.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  document.getElementById("ai-tab-refresh-semantic")?.addEventListener("click", async () => {
    await loadSemanticMemory();
  });

  document.getElementById("ai-tab-refresh-profile")?.addEventListener("click", async () => {
    await Promise.all([loadUserProfile(), loadRejectedFacts()]);
  });

  document.getElementById("ai-tab-rebuild-profile")?.addEventListener("click", async () => {
    setFeedback(feedback, "Learning facts from your resumes & job profiles...", "info");
    try {
      const result = await apiFetch("/api/ai/profile/refresh", { method: "POST" });
      await Promise.all([loadUserProfile(), loadRejectedFacts()]);
      setFeedback(
        feedback,
        `Learned ${result?.roleProfileFacts || 0} profile + ${result?.resumeFacts || 0} resume facts.`,
        "success"
      );
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  jdForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const jobDescription = String(jdTextInput?.value || "").trim();
    if (!jobDescription) {
      setFeedback(jdFeedback, "Paste a job description first.", "error");
      return;
    }
    const roleTarget = String(document.getElementById("jd-role")?.value || "").trim();
    const company = String(document.getElementById("jd-company")?.value || "").trim();
    if (jdAnalyzeBtn) jdAnalyzeBtn.disabled = true;
    setFeedback(jdFeedback, "Analyzing the job description...", "info");
    try {
      const selection = parseAiTargetSelection(String(modelSelect?.value || ""));
      const result = await apiFetch("/api/ai/analyze-jd", {
        method: "POST",
        body: JSON.stringify({
          jobDescription,
          ...(roleTarget ? { roleTarget } : {}),
          ...(company ? { company } : {}),
          ...(selection.localBackend ? { localBackend: selection.localBackend } : {})
        })
      });
      renderJdAnalysis(result);
      setFeedback(
        jdFeedback,
        result?.truncated
          ? `Analysis ready. Only the first ${(result.analyzedChars || JD_EFFECTIVE_CHARS).toLocaleString()} characters were analyzed.`
          : "Analysis ready.",
        result?.truncated ? "info" : "success"
      );
    } catch (error) {
      setFeedback(jdFeedback, parseApiError(error), "error");
    } finally {
      if (jdAnalyzeBtn) jdAnalyzeBtn.disabled = false;
    }
  });

  document.getElementById("ai-profile-rewrite-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = document.getElementById("ai-profile-rewrite");
    const button = document.getElementById("ai-profile-rewrite-btn");
    const instruction = String(input?.value || "").trim();
    if (!instruction) {
      setFeedback(feedback, "Tell the AI how to fix your profile.", "error");
      return;
    }
    if (button) button.disabled = true;
    setFeedback(feedback, "Asking AI to update your profile...", "info");
    try {
      const result = await apiFetch("/api/ai/profile/rewrite", {
        method: "POST",
        body: JSON.stringify({ instruction })
      });
      if (result?.profile) renderUserProfile(result.profile);
      await loadRejectedFacts();
      if (input) input.value = "";
      setFeedback(feedback, `Profile updated: +${result?.added || 0} added, ${result?.rejected || 0} removed.`, "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    } finally {
      if (button) button.disabled = false;
    }
  });

  factForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const category = factCategorySelect?.value || "";
    const value = String(factValueInput?.value || "").trim();
    const note = String(factEvidenceInput?.value || "").trim();
    if (!category || !value) {
      setFeedback(feedback, "Pick a category and enter a fact.", "error");
      return;
    }
    try {
      const body = { category, value };
      if (note) {
        body.sources = [{ sourceType: "manual", sourceLabel: "User added", evidenceExcerpt: note }];
      }
      await apiFetch("/api/ai/profile/facts", { method: "POST", body: JSON.stringify(body) });
      factForm.reset();
      populateFactCategories();
      await loadUserProfile();
      setFeedback(feedback, "Fact added.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  document.getElementById("ai-tab-clear-semantic")?.addEventListener("click", async () => {
    if (!confirm("Clear semantic memory for this profile?")) {
      return;
    }
    try {
      await apiFetch("/api/ai/memory/items", { method: "DELETE" });
      await loadSemanticMemory();
      setFeedback(feedback, "Semantic memory cleared for this profile.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  const loadResults = await Promise.allSettled([
    loadMemory(),
    loadUserProfile(),
    loadRejectedFacts(),
    loadSemanticMemory(),
    loadModelOptions()
  ]);
  setRouteStatus(routeStatus, null);
  aiPageReady = true;
  const failedLoads = loadResults.filter((result) => result.status === "rejected").length;
  if (failedLoads > 0) {
    setAiReadyState("AI ready; some side panels could not load.", "success");
    setFeedback(feedback, "AI chat is ready. Some memory/profile panels may need refresh.", "info");
  } else {
    setAiReadyState("AI ready.", "success");
  }
}

init().catch((error) => {
  aiPageFailed = true;
  setAiReadyState("AI failed to load.", "error");
  setFeedback(feedback, parseApiError(error), "error");
});
