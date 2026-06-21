import { apiFetch, appendLinkCell, appendTextCell, clearElement, requireAuth, setFeedback } from "./common.js?v=13";

const profileForm = document.getElementById("role-profile-form");
const feedback = document.getElementById("roles-feedback");
const resultsBody = document.getElementById("role-results-body");
const summary = document.getElementById("role-results-summary");
const profileSelect = document.getElementById("role-profile-select");

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") {
      return parsed.error;
    }
  } catch {
    return "Role search request failed.";
  }
  return "Role search request failed.";
}

function parseCsvInput(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseLines(value) {
  return String(value || "")
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseCheckedValues(name) {
  return Array.from(document.querySelectorAll(`input[name="${name}"]:checked`)).map(
    (item) => item.value
  );
}

function setPasswordInput(input, hasSavedPassword) {
  if (!input) return;
  input.value = "";
  input.placeholder = hasSavedPassword ? "Saved password unchanged" : "";
}

async function loadProfile() {
  const profile = await apiFetch("/api/role-search/profile");
  if (!profile) {
    return;
  }
  applyProfileToForm(profile);
}

function applyProfileToForm(profile) {
  if (!profile) return;
  if (profileSelect && profile.id) {
    profileSelect.value = profile.id;
  }
  if (profileForm.elements.profileId) {
    profileForm.elements.profileId.value = profile.id || "";
  }
  if (profileForm.elements.profileName) {
    profileForm.elements.profileName.value = profile.profileName || "Default";
  }
  profileForm.elements.targetRole.value = profile.targetRole || "";
  profileForm.elements.targetLocation.value = profile.targetLocation || "";
  profileForm.elements.keywords.value = (profile.keywords || []).join(", ");
  profileForm.elements.careerPages.value = (profile.careerPages || []).join("\n");
  const boards = profile.jobBoards || [];
  document.querySelectorAll("input[name=jobBoards]").forEach((item) => {
    item.checked = boards.includes(item.value);
  });
  profileForm.elements.linkedinUsername.value = profile.jobBoardCredentials?.linkedin?.username || "";
  setPasswordInput(
    profileForm.elements.linkedinPassword,
    Boolean(profile.jobBoardCredentials?.linkedin?.hasPassword)
  );
  profileForm.elements.indeedUsername.value = profile.jobBoardCredentials?.indeed?.username || "";
  setPasswordInput(
    profileForm.elements.indeedPassword,
    Boolean(profile.jobBoardCredentials?.indeed?.hasPassword)
  );
  profileForm.elements.glassdoorUsername.value = profile.jobBoardCredentials?.glassdoor?.username || "";
  setPasswordInput(
    profileForm.elements.glassdoorPassword,
    Boolean(profile.jobBoardCredentials?.glassdoor?.hasPassword)
  );
}

async function loadProfilesList() {
  const profiles = await apiFetch("/api/role-search/profiles");
  if (!profileSelect) return;
  clearElement(profileSelect);
  if (!profiles.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No saved profiles";
    profileSelect.appendChild(option);
    return;
  }
  profiles.forEach((profile) => {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = `${profile.profileName} (${profile.targetRole})`;
    profileSelect.appendChild(option);
  });
}

async function loadSelectedProfile() {
  if (!profileSelect || !profileSelect.value) return;
  const profile = await apiFetch(`/api/role-search/profile/${profileSelect.value}`);
  applyProfileToForm(profile);
}

function resetProfileForm() {
  profileForm.reset();
  setPasswordInput(profileForm.elements.linkedinPassword, false);
  setPasswordInput(profileForm.elements.indeedPassword, false);
  setPasswordInput(profileForm.elements.glassdoorPassword, false);
  if (profileForm.elements.profileId) {
    profileForm.elements.profileId.value = "";
  }
  if (profileForm.elements.profileName) {
    profileForm.elements.profileName.value = "New Profile";
  }
}

function renderMatches(matches) {
  clearElement(resultsBody);
  summary.textContent = `${matches.length} matching roles`;

  matches.forEach((item) => {
    const row = document.createElement("tr");
    appendTextCell(row, item.score);
    appendTextCell(row, item.title);
    appendLinkCell(row, item.url, "Open role");
    appendTextCell(row, item.sourcePage);
    resultsBody.appendChild(row);
  });
}

async function init() {
  await requireAuth();
  await loadProfilesList();
  await loadProfile();

  profileForm?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(profileForm);
    try {
      await apiFetch("/api/role-search/profile", {
        method: "POST",
        body: JSON.stringify({
          profileId: String(data.get("profileId") || ""),
          profileName: String(data.get("profileName") || ""),
          targetRole: String(data.get("targetRole") || ""),
          targetLocation: String(data.get("targetLocation") || ""),
          keywords: parseCsvInput(data.get("keywords")),
          careerPages: parseLines(data.get("careerPages")),
          jobBoards: parseCheckedValues("jobBoards"),
          jobBoardCredentials: {
            linkedin: {
              username: String(data.get("linkedinUsername") || ""),
              password: String(data.get("linkedinPassword") || "")
            },
            indeed: {
              username: String(data.get("indeedUsername") || ""),
              password: String(data.get("indeedPassword") || "")
            },
            glassdoor: {
              username: String(data.get("glassdoorUsername") || ""),
              password: String(data.get("glassdoorPassword") || "")
            }
          }
        })
      });
      setFeedback(feedback, "Role search profile saved.", "success");
      await loadProfilesList();
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  document.getElementById("load-profile")?.addEventListener("click", async () => {
    try {
      await loadSelectedProfile();
      setFeedback(feedback, "Profile loaded.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });

  document.getElementById("new-profile")?.addEventListener("click", () => {
    resetProfileForm();
    setFeedback(feedback, "Ready for a new profile.", "info");
  });

  document.getElementById("run-role-search")?.addEventListener("click", async () => {
    try {
      setFeedback(feedback, "Searching career pages...", "info");
      const result = await apiFetch("/api/role-search/run", {
        method: "POST",
        body: JSON.stringify({
          maxPages: 10,
          profileId: String(profileForm?.elements?.profileId?.value || "") || undefined
        })
      });
      renderMatches(result.matches || []);
      setFeedback(feedback, "Role search complete.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });
}

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});

