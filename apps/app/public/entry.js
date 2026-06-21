import { apiFetch, requireAuth, setFeedback } from "./common.js?v=13";

const form = document.getElementById("entry-form");
const feedback = document.getElementById("entry-feedback");
const title = document.getElementById("entry-title");

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") {
      return parsed.error;
    }
  } catch {
    return "Unable to complete request.";
  }
  return "Unable to complete request.";
}

function getEntryId() {
  const params = new URLSearchParams(location.search);
  return params.get("id");
}

async function loadEntry(id) {
  const opp = await apiFetch(`/api/opportunities/${encodeURIComponent(id)}`);
  title.textContent = `Editing: ${opp.title}`;

  form.elements.company.value = opp.company || "";
  form.elements.title.value = opp.title || "";
  form.elements.status.value = opp.status || "Saved";
  form.elements.priority.value = opp.priority || "Medium";
  form.elements.jobUrl.value = opp.jobUrl || "";
  form.elements.location.value = opp.location || "";
  form.elements.nextAction.value = opp.nextAction || "";
  form.elements.nextActionDue.value = opp.nextActionDue || "";
  form.elements.responseDate.value = opp.responseDate || "";
  form.elements.decisionNotes.value = opp.decisionNotes || "";
}

async function init() {
  await requireAuth();
  const id = getEntryId();
  if (!id) {
    setFeedback(feedback, "Missing entry id.", "error");
    return;
  }

  await loadEntry(id);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const data = new FormData(form);
      await apiFetch(`/api/opportunities/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({
          company: String(data.get("company") || ""),
          title: String(data.get("title") || ""),
          status: String(data.get("status") || ""),
          priority: String(data.get("priority") || ""),
          jobUrl: String(data.get("jobUrl") || ""),
          location: String(data.get("location") || ""),
          nextAction: String(data.get("nextAction") || ""),
          nextActionDue: String(data.get("nextActionDue") || ""),
          responseDate: String(data.get("responseDate") || ""),
          decisionNotes: String(data.get("decisionNotes") || "")
        })
      });
      setFeedback(feedback, "Entry updated.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  document.getElementById("delete-entry")?.addEventListener("click", async () => {
    if (!confirm("Delete this entry?")) return;
    try {
      await apiFetch(`/api/opportunities/${encodeURIComponent(id)}`, {
        method: "DELETE"
      });
      location.href = "entries.html";
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });
}

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});

