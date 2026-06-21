import {
  apiFetch,
  appendEmptyRow,
  appendStatusCell,
  appendTextCell,
  clearElement,
  requireAuth,
  setFeedback
} from "./common.js?v=13";

const feedback = document.getElementById("admin-feedback");
const content = document.getElementById("admin-content");
const refreshButton = document.getElementById("admin-refresh");
const healthList = document.getElementById("admin-health-list");
const healthUpdated = document.getElementById("admin-health-updated");
const metricsEl = document.getElementById("admin-metrics");
const activeUsersBody = document.getElementById("admin-active-users-body");
const activeUsersSummary = document.getElementById("admin-active-users-summary");
const usersBody = document.getElementById("admin-users-body");
const usersSummary = document.getElementById("admin-users-summary");
const bulkDeleteButton = document.getElementById("admin-bulk-delete");
const bulkCount = document.getElementById("admin-bulk-count");
const selectAll = document.getElementById("admin-select-all");
const logFilters = document.getElementById("admin-log-filters");
const logService = document.getElementById("admin-log-service");
const logLevel = document.getElementById("admin-log-level");
const logLimit = document.getElementById("admin-log-limit");
const logsEl = document.getElementById("admin-logs");

let currentAdminUserId = "";
let isReadOnly = false;
let refreshTimer = null;

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    return typeof parsed.error === "string" ? parsed.error : "Admin request failed.";
  } catch {
    return "Admin request failed.";
  }
}

function formatDateTime(value) {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Never" : date.toLocaleString();
}

function metricCard(label, value, hint = "") {
  const card = document.createElement("div");
  card.className = "metric-card";
  const labelEl = document.createElement("div");
  labelEl.className = "metric-label";
  labelEl.textContent = label;
  const valueEl = document.createElement("div");
  valueEl.className = "metric-value";
  valueEl.textContent = value === null || value === undefined ? "-" : String(value);
  card.append(labelEl, valueEl);
  if (hint) {
    const hintEl = document.createElement("div");
    hintEl.className = "muted";
    hintEl.textContent = hint;
    card.appendChild(hintEl);
  }
  return card;
}

function healthClass(status) {
  if (status === "healthy") return "health-status-success";
  if (status === "degraded") return "health-status-partial";
  if (status === "down") return "health-status-failed";
  return "health-status-skipped";
}

function renderHealth(payload) {
  clearElement(healthList);
  healthUpdated.textContent = `Checked ${formatDateTime(new Date().toISOString())}`;
  const services = Array.isArray(payload?.services) ? payload.services : [];
  if (services.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No service health checks returned.";
    healthList.appendChild(empty);
    return;
  }
  services.forEach((item) => {
    const row = document.createElement("div");
    row.className = "admin-health-row";

    const name = document.createElement("strong");
    name.textContent = item.service || "service";

    const pill = document.createElement("span");
    pill.className = `health-status ${healthClass(item.status)}`;
    pill.textContent = item.status || "unknown";

    const detail = document.createElement("span");
    detail.className = "muted";
    const latency = typeof item.latencyMs === "number" ? ` · ${item.latencyMs}ms` : "";
    const extra = item.details?.lastFinishedAt
      ? ` · last ${formatDateTime(item.details.lastFinishedAt)}`
      : item.details?.httpStatus
        ? ` · HTTP ${item.details.httpStatus}`
        : "";
    detail.textContent = `${latency}${extra}`;

    row.append(name, pill, detail);
    healthList.appendChild(row);
  });
}

function renderMetrics(metrics) {
  clearElement(metricsEl);
  metricsEl.append(
    metricCard("Users", metrics?.users?.total, `${metrics?.users?.active || 0} active · ${metrics?.users?.disabled || 0} disabled`),
    metricCard("Admins", metrics?.users?.admins, `${metrics?.users?.mfaEnabled || 0} MFA-enabled users`),
    metricCard("Crawler runs", metrics?.crawler?.runs24h, `${metrics?.crawler?.jobsFound24h || 0} jobs in 24h`),
    metricCard("Jobs found", metrics?.listings?.found24h, `${metrics?.listings?.pendingReview || 0} pending AI review`),
    metricCard("AI reviewed", metrics?.smartSearch?.reviewed24h, `${metrics?.smartSearch?.approved24h || 0} approved · ${metrics?.smartSearch?.rejected24h || 0} rejected`),
    metricCard("Profile facts", metrics?.memory?.profileFacts, `${metrics?.memory?.activeProfileFacts || 0} active · ${metrics?.memory?.draftProfileFacts || 0} draft`),
    metricCard("Semantic memory", metrics?.memory?.semanticItems, "local pgvector items")
  );
}

function userStatus(user) {
  if (user.disabledAt) return "disabled";
  if (user.active) return "active";
  return "inactive";
}

function actionButton(label, className, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.addEventListener("click", onClick);
  return button;
}

async function disableUser(user) {
  const confirmation = prompt(`Type ${user.displayName} to disable this profile.`);
  if (confirmation === null) return;
  try {
    await apiFetch(`/api/admin/users/${user.id}/disable`, {
      method: "POST",
      body: JSON.stringify({ confirmation })
    });
    setFeedback(feedback, `${user.displayName} disabled.`, "success");
    await loadAdminData();
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function restoreUser(user) {
  try {
    await apiFetch(`/api/admin/users/${user.id}/restore`, { method: "POST" });
    setFeedback(feedback, `${user.displayName} restored.`, "success");
    await loadAdminData();
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

async function deleteUser(user) {
  const expected = `DELETE ${user.displayName}`;
  const confirmation = prompt(
    `This permanently deletes ${user.displayName} and their data. Type ${expected} to continue.`
  );
  if (confirmation === null) return;
  try {
    await apiFetch(`/api/admin/users/${user.id}`, {
      method: "DELETE",
      body: JSON.stringify({ confirmation })
    });
    setFeedback(feedback, `${user.displayName} permanently deleted.`, "success");
    await loadAdminData();
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

// A user can be bulk-selected only if it's not you and not an admin (the API
// enforces the same rules, plus any PROTECTED_DISPLAY_NAMES accounts).
function isDeletable(user) {
  return user.id !== currentAdminUserId && !user.isAdmin;
}

function selectedUserIds() {
  return Array.from(usersBody.querySelectorAll(".admin-row-select:checked")).map((cb) => cb.value);
}

function updateBulkBar() {
  const count = selectedUserIds().length;
  if (bulkCount) bulkCount.textContent = `${count} selected`;
  if (bulkDeleteButton) bulkDeleteButton.disabled = count === 0;
}

async function bulkDeleteSelected() {
  const ids = selectedUserIds();
  if (ids.length === 0) return;
  if (
    !window.confirm(
      `Permanently delete ${ids.length} selected user(s) and all their data? ` +
        `Admins are skipped automatically.`
    )
  ) {
    return;
  }
  if (bulkDeleteButton) bulkDeleteButton.disabled = true;
  try {
    const result = await apiFetch("/api/admin/users/bulk-delete", {
      method: "POST",
      body: JSON.stringify({ userIds: ids, confirmation: "DELETE SELECTED" })
    });
    const skipped = Array.isArray(result?.skipped) ? result.skipped.length : 0;
    setFeedback(
      feedback,
      `Deleted ${result?.deletedCount || 0} user(s)${skipped ? `, skipped ${skipped} (protected/admin)` : ""}.`,
      "success"
    );
    await loadAdminData();
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
    updateBulkBar();
  }
}

function renderActiveUsers(users) {
  clearElement(activeUsersBody);
  const activeUsers = users
    .filter((user) => user.active)
    .sort((left, right) => new Date(right.lastSeenAt || 0).getTime() - new Date(left.lastSeenAt || 0).getTime())
    .slice(0, 8);
  activeUsersSummary.textContent = `${activeUsers.length} online now`;
  if (activeUsers.length === 0) {
    appendEmptyRow(activeUsersBody, 2, "No active users right now.");
    return;
  }
  activeUsers.forEach((user) => {
    const row = document.createElement("tr");
    appendTextCell(row, user.displayName);
    appendTextCell(row, formatDateTime(user.lastSeenAt));
    activeUsersBody.appendChild(row);
  });
}

function renderUsers(payload) {
  clearElement(usersBody);
  const users = Array.isArray(payload?.users) ? payload.users : [];
  renderActiveUsers(users);
  const summary = payload?.summary || {};
  usersSummary.textContent =
    `${summary.totalUsers || 0} total · ${summary.adminUsers || 0} admins · ` +
    `${summary.activeUsers || 0} active · ${summary.disabledUsers || 0} disabled`;

  if (selectAll) selectAll.checked = false;

  if (users.length === 0) {
    appendEmptyRow(usersBody, 7, "No users found.");
    updateBulkBar();
    return;
  }

  users.forEach((user) => {
    const row = document.createElement("tr");

    const selectCell = document.createElement("td");
    selectCell.className = "admin-select-col";
    if (isDeletable(user)) {
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "admin-row-select";
      checkbox.value = user.id;
      checkbox.addEventListener("change", updateBulkBar);
      selectCell.appendChild(checkbox);
    }
    row.appendChild(selectCell);

    appendTextCell(row, user.displayName);
    appendStatusCell(row, userStatus(user));
    appendStatusCell(row, user.mfaEnabled ? "enabled" : "off");
    appendStatusCell(row, user.isAdmin ? "admin" : "-");
    appendTextCell(row, formatDateTime(user.lastSeenAt));

    const actions = document.createElement("td");
    if (user.id === currentAdminUserId) {
      actions.textContent = "Current admin";
    } else if (user.disabledAt) {
      const group = document.createElement("div");
      group.className = "admin-action-group";
      group.append(
        actionButton("Restore", "secondary", () => restoreUser(user)),
        actionButton("Delete", "danger", () => deleteUser(user))
      );
      actions.appendChild(group);
    } else {
      const group = document.createElement("div");
      group.className = "admin-action-group";
      group.append(
        actionButton("Disable", "danger", () => disableUser(user)),
        actionButton("Delete", "danger", () => deleteUser(user))
      );
      actions.appendChild(group);
    }
    row.appendChild(actions);
    usersBody.appendChild(row);
  });

  updateBulkBar();
}

function renderLogs(events) {
  clearElement(logsEl);
  if (!Array.isArray(events) || events.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No app-owned admin events yet.";
    logsEl.appendChild(empty);
    return;
  }
  events.forEach((event) => {
    const row = document.createElement("div");
    row.className = `admin-log-row level-${event.level}`;
    const meta = document.createElement("div");
    meta.className = "memory-meta";
    meta.textContent = `${formatDateTime(event.createdAt)} · ${event.service} · ${event.level} · ${event.event}`;
    const message = document.createElement("div");
    message.textContent = event.message || "";
    row.append(meta, message);
    if (event.metadata && Object.keys(event.metadata).length > 0) {
      const details = document.createElement("details");
      details.className = "admin-log-detail";
      const summary = document.createElement("summary");
      summary.textContent = "details";
      const pre = document.createElement("pre");
      pre.className = "muted";
      pre.textContent = JSON.stringify(event.metadata, null, 2);
      details.append(summary, pre);
      row.appendChild(details);
    }
    logsEl.appendChild(row);
  });
}

function buildLogsUrl() {
  const params = new URLSearchParams();
  const service = logService?.value.trim();
  const level = logLevel?.value;
  const limit = logLimit?.value || "50";
  if (service) params.set("service", service);
  if (level) params.set("level", level);
  params.set("limit", limit);
  return `/api/admin/logs?${params.toString()}`;
}

let errorChart = null;
function renderEventChart(stats) {
  // Populate the Service filter dropdown from the live service list (keep selection).
  if (logService) {
    const current = logService.value;
    logService.innerHTML =
      '<option value="">All services</option>' +
      (stats?.services || []).map((s) => `<option value="${s}">${s}</option>`).join("");
    logService.value = current;
  }
  const canvas = document.getElementById("admin-error-chart");
  const empty = document.getElementById("admin-error-chart-empty");
  if (!canvas || typeof Chart === "undefined") return;
  const services = stats?.services || [];
  const labels = stats?.labels || [];
  const palette = ["#ef4444", "#f59e0b", "#3b82f6", "#10b981", "#a855f7", "#ec4899", "#14b8a6", "#6366f1"];
  const datasets = services.map((service, i) => {
    const sd = (stats.byService && stats.byService[service]) || { errors: [] };
    const data = labels.map((_, d) => sd.errors[d] || 0);
    return { label: service, data, backgroundColor: palette[i % palette.length] };
  });
  const total = datasets.reduce((sum, ds) => sum + ds.data.reduce((a, b) => a + b, 0), 0);
  if (empty) empty.hidden = total > 0;
  canvas.hidden = total === 0;
  if (errorChart) errorChart.destroy();
  if (total === 0) return;
  errorChart = new Chart(canvas, {
    type: "bar",
    data: { labels: labels.map((d) => d.slice(5)), datasets },
    options: {
      responsive: true,
      animation: false,
      scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 } } },
      plugins: { legend: { position: "bottom" } }
    }
  });
}

function errChartRange() {
  const sel = document.getElementById("admin-err-range");
  const to = Date.now();
  const value = sel ? sel.value : "7d";
  if (value === "24h") return { from: to - 24 * 3600 * 1000, to };
  if (value === "30d") return { from: to - 30 * 86400000, to };
  if (value === "custom") {
    const f = document.getElementById("admin-err-from")?.value;
    const t = document.getElementById("admin-err-to")?.value;
    return {
      from: f ? new Date(f).getTime() : to - 7 * 86400000,
      to: t ? new Date(t).getTime() : to
    };
  }
  return { from: to - 7 * 86400000, to };
}

async function reloadErrorChart() {
  const { from, to } = errChartRange();
  try {
    renderEventChart(await apiFetch(`/api/admin/event-stats?from=${from}&to=${to}`));
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  }
}

let throughputData = null;
function renderThroughput(data) {
  if (data) throughputData = data;
  if (!throughputData) return;
  const sel = document.getElementById("admin-tp-user");
  if (sel && sel.options.length <= 1) {
    sel.innerHTML =
      '<option value="__all__">All users</option>' +
      (throughputData.users || []).map((u) => `<option value="${u}">${u}</option>`).join("");
  }
  const who = sel ? sel.value : "__all__";
  const series = who === "__all__" ? throughputData.all : throughputData.byUser[who] || throughputData.all;
  const scopeNote = document.getElementById("admin-throughput-scope");
  if (scopeNote) {
    if (who === "__all__") {
      scopeNote.textContent = isReadOnly
        ? "All users: aggregate crawl, review, and approved-match counts. Per-user breakdown is admin-only."
        : "All users: aggregate crawl, review, and approved-match counts across every profile.";
    } else {
      scopeNote.textContent = `Selected user: ${who}. Counts and pending backlog are scoped to that profile.`;
    }
  }
  const backlog = document.getElementById("admin-tp-backlog");
  if (backlog) backlog.textContent = `${who === "__all__" ? "All-user" : "Selected-user"} backlog (pending): ${series.pending}`;
  const canvas = document.getElementById("admin-throughput-chart");
  if (!canvas || typeof Chart === "undefined") return;
  if (throughputChart) throughputChart.destroy();
  throughputChart = new Chart(canvas, {
    type: "line",
    data: {
      labels: (throughputData.days || []).map((d) => d.slice(5)),
      datasets: [
        { label: "Crawled", data: series.crawled, borderColor: "#3b82f6", backgroundColor: "#3b82f6", tension: 0.2 },
        { label: "Reviewed", data: series.reviewed, borderColor: "#f59e0b", backgroundColor: "#f59e0b", tension: 0.2 },
        { label: "Matches (approved)", data: series.approved, borderColor: "#10b981", backgroundColor: "#10b981", tension: 0.2 }
      ]
    },
    options: { responsive: true, animation: false, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }, plugins: { legend: { position: "bottom" } } }
  });
}

let throughputChart = null;
function tableRows(tbody, rows, emptyCols, emptyText, build) {
  if (!tbody) return;
  clearElement(tbody);
  if (!rows || rows.length === 0) {
    appendEmptyRow(tbody, emptyCols, emptyText);
    return;
  }
  rows.forEach((item) => tbody.appendChild(build(item)));
}

function renderObservability(obs) {
  if (!obs) return;

  const banner = document.getElementById("admin-error-banner");
  if (banner) {
    const n = obs.errorsLastHour || 0;
    banner.hidden = n < 5;
    banner.textContent = n >= 5 ? `⚠ ${n} error(s) in the last hour — check Recent Events filtered to Error.` : "";
  }

  tableRows(document.getElementById("admin-ticks-body"), obs.ticks, 6, "No runs yet.", (t) => {
    const row = document.createElement("tr");
    appendTextCell(row, t.displayName);
    appendTextCell(row, formatDateTime(t.finishedAt));
    appendTextCell(row, `${Math.round((t.durationMs || 0) / 1000)}s${t.overran ? " ⚠" : ""}`);
    appendTextCell(row, String(t.reviewed));
    appendTextCell(row, String(t.approved));
    appendStatusCell(row, t.status);
    return row;
  });

  tableRows(document.getElementById("admin-userfresh-body"), obs.users, 5, "No users.", (u) => {
    const row = document.createElement("tr");
    appendTextCell(row, u.displayName);
    appendTextCell(row, formatDateTime(u.lastSeenAt));
    appendTextCell(row, formatDateTime(u.lastMatchAt));
    appendTextCell(row, String(u.matches24h));
    appendTextCell(row, String(u.approvedTotal));
    return row;
  });

  tableRows(document.getElementById("admin-tables-body"), obs.tables, 3, "—", (t) => {
    const row = document.createElement("tr");
    appendTextCell(row, t.table);
    appendTextCell(row, String(t.rows));
    appendTextCell(row, t.size);
    return row;
  });

  const ah = document.getElementById("admin-aihosts");
  if (ah) {
    clearElement(ah);
    (obs.aiHosts || []).forEach((h) => {
      const chip = document.createElement("span");
      const good = h.status === "up";
      const bad = h.status === "unreachable" || /^http/.test(h.status);
      chip.className = `aihost ${good ? "ok" : bad ? "bad" : "muted"}`;
      chip.textContent = `${h.name}: ${h.status}${h.latencyMs != null ? ` · ${h.latencyMs}ms` : ""}`;
      ah.appendChild(chip);
    });
  }
}

function renderJobSources(data) {
  if (!data) return;
  const gauges = document.getElementById("admin-quota-gauges");
  if (gauges) {
    clearElement(gauges);
    (data.quotas || []).forEach((q) => {
      const pct = q.limit ? Math.min(100, Math.round((q.used / q.limit) * 100)) : 0;
      const over = q.limit && q.used >= q.limit;
      const wrap = document.createElement("div");
      wrap.className = "quota-gauge";
      const label = document.createElement("div");
      label.className = "quota-label";
      label.textContent = `${q.provider} (${q.monthBucket})`;
      const bar = document.createElement("div");
      bar.className = "quota-bar";
      const fill = document.createElement("div");
      fill.className = `quota-fill${over ? " over" : ""}`;
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      const num = document.createElement("div");
      num.className = "muted quota-num";
      num.textContent = `${q.used} / ${q.limit} this month`;
      wrap.append(label, bar, num);
      gauges.appendChild(wrap);
    });
  }
  tableRows(document.getElementById("admin-jobsources-body"), data.providers, 12, "No providers yet.", (p) => {
    const row = document.createElement("tr");
    appendTextCell(row, p.provider);
    appendTextCell(row, p.kind);
    appendStatusCell(row, p.status);
    appendTextCell(row, String(p.results24h));
    appendTextCell(row, String(p.pending));
    appendTextCell(row, String(p.crawled));
    appendTextCell(row, String(p.approved));
    appendTextCell(row, String(p.rejected));
    appendTextCell(row, String(p.apiCalls ?? 0));
    appendTextCell(row, String(p.rawResults ?? 0));
    appendTextCell(row, String(p.stagedLinks ?? 0));
    appendTextCell(row, p.lastActivityAt ? formatDateTime(p.lastActivityAt) : "—");
    return row;
  });
}

function renderWebSearchDiscovery(rows) {
  tableRows(document.getElementById("admin-discovery-body"), rows, 5, "No web-search discovery links yet.", (r) => {
    const row = document.createElement("tr");
    appendTextCell(row, r.provider);
    appendStatusCell(row, r.status);
    appendTextCell(row, r.title || "—");
    const urlCell = document.createElement("td");
    const a = document.createElement("a");
    a.href = r.resultUrl;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = r.resultUrl.slice(0, 60);
    urlCell.appendChild(a);
    row.appendChild(urlCell);
    appendTextCell(row, formatDateTime(r.createdAt));
    return row;
  });
}

async function loadAdminData() {
  refreshButton.disabled = true;
  try {
    const { from, to } = errChartRange();
    // Endpoints any authenticated user may read (server strips per-user data for non-admins).
    const [health, eventStats, observability, throughput, jobSources, discovery] = await Promise.all([
      apiFetch("/api/admin/health"),
      apiFetch(`/api/admin/event-stats?from=${from}&to=${to}`),
      apiFetch("/api/admin/observability"),
      apiFetch("/api/admin/throughput?days=14"),
      apiFetch("/api/admin/job-sources"),
      apiFetch("/api/admin/web-search-results?limit=50")
    ]);
    renderHealth(health);
    renderEventChart(eventStats);
    renderObservability(observability);
    renderThroughput(throughput);
    renderJobSources(jobSources);
    renderWebSearchDiscovery(discovery);
    // Admin-only endpoints (would 403 for read-only users, so skip them).
    if (!isReadOnly) {
      const [metrics, users, logs] = await Promise.all([
        apiFetch("/api/admin/metrics"),
        apiFetch("/api/admin/users"),
        apiFetch(buildLogsUrl())
      ]);
      renderMetrics(metrics);
      renderUsers(users);
      renderLogs(logs);
    }
    setFeedback(
      feedback,
      isReadOnly ? "Read-only view refreshed (user accounts & logs hidden)." : "Admin dashboard refreshed.",
      "success"
    );
  } catch (error) {
    setFeedback(feedback, parseApiError(error), "error");
  } finally {
    refreshButton.disabled = false;
  }
}

async function init() {
  await requireAuth();
  const status = await apiFetch("/api/admin/me");
  currentAdminUserId = status?.user?.id || "";
  isReadOnly = !status.isAdmin;

  content.hidden = false;
  if (isReadOnly) {
    // Hide every user/account/audit section; the server already withholds that data.
    document.querySelectorAll(".admin-only").forEach((el) => {
      el.hidden = true;
    });
    setFeedback(
      feedback,
      status.needsMfaForBootstrap
        ? "Read-only view. You've been granted admin — enable MFA (Dashboard → Two-Factor) to unlock full admin access."
        : "Read-only view — system health and aggregate activity only. Individual user accounts, identities, and audit logs are hidden.",
      "info"
    );
  }

  await loadAdminData();
  refreshButton?.addEventListener("click", () => {
    void loadAdminData();
  });
  bulkDeleteButton?.addEventListener("click", () => {
    void bulkDeleteSelected();
  });
  selectAll?.addEventListener("change", () => {
    usersBody.querySelectorAll(".admin-row-select").forEach((cb) => {
      cb.checked = selectAll.checked;
    });
    updateBulkBar();
  });
  logFilters?.addEventListener("submit", (event) => {
    event.preventDefault();
    void loadAdminData();
  });
  // Error-chart range controls.
  const errRangeSel = document.getElementById("admin-err-range");
  const errFrom = document.getElementById("admin-err-from");
  const errTo = document.getElementById("admin-err-to");
  errRangeSel?.addEventListener("change", () => {
    const custom = errRangeSel.value === "custom";
    if (errFrom) errFrom.hidden = !custom;
    if (errTo) errTo.hidden = !custom;
    if (!custom) void reloadErrorChart();
  });
  errFrom?.addEventListener("change", () => void reloadErrorChart());
  errTo?.addEventListener("change", () => void reloadErrorChart());
  // Throughput user selector (re-renders from already-loaded data).
  document.getElementById("admin-tp-user")?.addEventListener("change", () => renderThroughput());
  refreshTimer = setInterval(() => {
    void loadAdminData();
  }, 30000);
}

window.addEventListener("beforeunload", () => {
  if (refreshTimer) clearInterval(refreshTimer);
});

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});
