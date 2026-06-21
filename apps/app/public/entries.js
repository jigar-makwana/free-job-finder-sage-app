import {
  apiFetch,
  appendInternalLinkCell,
  appendStatusCell,
  appendTextCell,
  clearElement,
  requireAuth,
  setFeedback
} from "./common.js?v=13";

const feedback = document.getElementById("entries-feedback");

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") {
      return parsed.error;
    }
  } catch {
    return "Could not load entries.";
  }
  return "Could not load entries.";
}

async function loadEntries() {
  const opportunities = await apiFetch("/api/opportunities");
  const tbody = document.getElementById("entries-table-body");
  clearElement(tbody);

  opportunities.forEach((opp) => {
    const row = document.createElement("tr");
    appendTextCell(row, opp.company);
    appendTextCell(row, opp.title);
    appendStatusCell(row, opp.status);
    appendTextCell(row, opp.priority);
    appendTextCell(row, opp.responseDate);
    appendInternalLinkCell(row, `entry.html?id=${encodeURIComponent(opp.id)}`, "Edit");
    tbody.appendChild(row);
  });

  const summary = document.getElementById("entries-summary");
  summary.textContent = `${opportunities.length} entries`;
}

async function init() {
  await requireAuth();
  await loadEntries();
}

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});

