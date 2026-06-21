import {
  apiFetch,
  apiFetchRaw,
  clearElement,
  loadLocalAiBackends,
  parseAiTargetSelection,
  populateAiTargetSelect,
  requireAuth,
  setFeedback
} from "./common.js?v=13";

const form = document.getElementById("resume-form");
const feedback = document.getElementById("resume-feedback");
const historyEl = document.getElementById("resume-history");
const outputReview = document.getElementById("output-review");
const outputResume = document.getElementById("output-improved-resume");
const outputCover = document.getElementById("output-cover-letter");
const backendSelect = document.getElementById("resume-local-backend");
const submitButton = document.getElementById("resume-generate");
const submitLabel = submitButton?.textContent || "Generate Resume & Cover Letter";
const baseSelect = document.getElementById("resume-base-select");
const baseLabel = document.getElementById("resume-base-label");
const baseDeleteButton = document.getElementById("resume-base-delete");
const fileInput = document.getElementById("resume-file");
const uploadButton = document.getElementById("resume-upload");
const fileStatus = document.getElementById("resume-file-status");
const uploadLabel = uploadButton?.textContent || "Save Base Resume";
const resumeDownloadButton = document.getElementById("download-resume");
const coverDownloadButton = document.getElementById("download-cover");

let resumeDownloadUrl = "";
let coverDownloadUrl = "";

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

function parseApiError(error) {
  try {
    const parsed = JSON.parse(error.message);
    if (typeof parsed.error === "string") {
      return parsed.details ? `${parsed.error}: ${parsed.details}` : parsed.error;
    }
    const fieldErrors = parsed.error?.fieldErrors || {};
    const firstField = Object.keys(fieldErrors)[0];
    if (firstField && fieldErrors[firstField]?.[0]) {
      return `${firstField}: ${fieldErrors[firstField][0]}`;
    }
  } catch {
    return "Resume AI request failed.";
  }
  return "Resume AI request failed.";
}

function setLoading(loading) {
  if (!submitButton) return;
  if (loading) {
    submitButton.disabled = true;
    submitButton.innerHTML = '<span class="spinner"></span> Generating...';
    return;
  }
  submitButton.disabled = false;
  submitButton.textContent = submitLabel;
}

function setDownloadUrls(result = {}) {
  resumeDownloadUrl = result.resumeDownloadUrl || "";
  coverDownloadUrl = result.coverLetterDownloadUrl || "";
  if (resumeDownloadButton) resumeDownloadButton.disabled = !resumeDownloadUrl;
  if (coverDownloadButton) coverDownloadButton.disabled = !coverDownloadUrl;
}

function filenameFromDisposition(header, fallback) {
  const match = /filename="?([^"]+)"?/i.exec(header || "");
  return match ? match[1] : fallback;
}

async function downloadGenerated(url, fallbackName) {
  if (!url) return;
  const response = await apiFetchRaw(url);
  const blob = await response.blob();
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = filenameFromDisposition(response.headers.get("Content-Disposition"), fallbackName);
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(href);
}

async function loadBases(selectedId = "") {
  const bases = await apiFetch("/api/resume-lab/bases");
  clearElement(baseSelect);
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = bases.length ? "Select a base resume" : "Upload a base resume first";
  baseSelect.appendChild(placeholder);

  bases.forEach((item) => {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = `${item.label} (${item.fileExt.toUpperCase()})`;
    baseSelect.appendChild(option);
  });

  if (selectedId) {
    baseSelect.value = selectedId;
  } else if (bases[0]) {
    baseSelect.value = bases[0].id;
  }
}

async function loadHistory() {
  const records = await apiFetch("/api/resume-lab");
  clearElement(historyEl);
  if (!records.length) {
    const empty = document.createElement("div");
    empty.className = "muted";
    empty.textContent = "No resume generations yet.";
    historyEl.appendChild(empty);
    return;
  }

  records.forEach((item) => {
    const card = document.createElement("div");
    card.className = "chat-item assistant";
    const role = document.createElement("div");
    role.className = "chat-role";
    role.textContent = `${item.roleTarget}${item.company ? ` @ ${item.company}` : ""}`;

    const review = String(item.review || "No review");
    const snippet = document.createElement("div");
    snippet.textContent = `${review.slice(0, 280)}${review.length > 280 ? "..." : ""}`;

    const source = document.createElement("div");
    source.className = "muted";
    source.textContent = item.baseResumeLabel ? `Base: ${item.baseResumeLabel}` : "Base: legacy text";

    const updatedAt = document.createElement("div");
    updatedAt.className = "muted resume-history-date";
    updatedAt.textContent = new Date(item.updatedAt).toLocaleString();

    card.append(role, snippet, source, updatedAt);
    card.addEventListener("click", () => {
      if (form?.elements?.jobDescription) {
        form.elements.jobDescription.value = item.jobDescription || "";
      }
      if (baseSelect && item.baseResumeId) {
        baseSelect.value = item.baseResumeId;
      }
      outputReview.value = item.review || "";
      outputResume.value = item.improvedResume || "";
      outputCover.value = item.coverLetter || "";
      setDownloadUrls(item);
    });
    historyEl.appendChild(card);
  });
}

async function loadLocalBackendOptions() {
  if (!backendSelect) return;
  try {
    populateAiTargetSelect(backendSelect, await loadLocalAiBackends());
  } catch {
    // Leave the current default option in place.
  }
}

function wireCopyButtons() {
  const mapping = [
    ["copy-review", outputReview],
    ["copy-resume", outputResume],
    ["copy-cover", outputCover]
  ];

  mapping.forEach(([id, element]) => {
    document.getElementById(id)?.addEventListener("click", async () => {
      if (!element.value) return;
      await navigator.clipboard.writeText(element.value);
      setFeedback(feedback, "Copied to clipboard.", "success");
    });
  });
}

function setUploading(uploading) {
  if (!uploadButton) return;
  if (uploading) {
    uploadButton.disabled = true;
    uploadButton.innerHTML = '<span class="spinner"></span> Saving...';
    return;
  }
  uploadButton.disabled = !fileInput?.files?.length;
  uploadButton.textContent = uploadLabel;
}

function wireFileUpload() {
  if (!fileInput || !uploadButton) return;

  fileInput.addEventListener("change", () => {
    uploadButton.disabled = !fileInput.files?.length;
    if (fileStatus) fileStatus.textContent = "";
    if (baseLabel && fileInput.files?.[0] && !baseLabel.value) {
      baseLabel.value = fileInput.files[0].name.replace(/\.[^.]+$/, "");
    }
  });

  uploadButton.addEventListener("click", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    setUploading(true);
    if (fileStatus) fileStatus.textContent = `Reading ${file.name}...`;
    try {
      const fileBase64 = await fileToBase64(file);
      if (!fileBase64) throw new Error("The selected file is empty or unreadable");
      const saved = await apiFetch("/api/resume-lab/bases", {
        method: "POST",
        body: JSON.stringify({
          fileName: file.name,
          fileBase64,
          label: baseLabel?.value || ""
        })
      });
      await loadBases(saved.id);
      if (fileStatus) {
        fileStatus.textContent = `Saved ${saved.label || file.name} as a reusable base resume.`;
      }
      fileInput.value = "";
      if (baseLabel) baseLabel.value = "";
      setFeedback(feedback, "Base resume saved.", "success");
    } catch (error) {
      if (fileStatus) fileStatus.textContent = "";
      setFeedback(feedback, parseApiError(error), "error");
    } finally {
      setUploading(false);
    }
  });
}

function wireBaseDelete() {
  baseDeleteButton?.addEventListener("click", async () => {
    const id = baseSelect?.value || "";
    if (!id) {
      setFeedback(feedback, "Select a base resume to delete.", "error");
      return;
    }
    const label = baseSelect.options[baseSelect.selectedIndex]?.textContent || "selected base";
    if (!confirm(`Delete ${label}? Existing generated documents stay in history.`)) return;
    try {
      await apiFetch(`/api/resume-lab/bases/${id}`, { method: "DELETE" });
      await loadBases();
      setFeedback(feedback, "Base resume deleted.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });
}

function wireDownloads() {
  resumeDownloadButton?.addEventListener("click", async () => {
    try {
      await downloadGenerated(resumeDownloadUrl, "resume.docx");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });
  coverDownloadButton?.addEventListener("click", async () => {
    try {
      await downloadGenerated(coverDownloadUrl, "cover-letter.docx");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    }
  });
}

async function init() {
  await requireAuth();
  wireCopyButtons();
  wireFileUpload();
  wireBaseDelete();
  wireDownloads();
  setDownloadUrls();
  await Promise.all([loadBases(), loadHistory(), loadLocalBackendOptions()]);

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    setLoading(true);
    setDownloadUrls();
    setFeedback(feedback, "Generating resume and cover letter...", "info");

    try {
      const selection = parseAiTargetSelection(String(data.get("resumeLocalBackend") || ""));
      const result = await apiFetch("/api/resume-lab/review", {
        method: "POST",
        body: JSON.stringify({
          roleTarget: String(data.get("roleTarget") || ""),
          company: String(data.get("company") || ""),
          jobDescription: String(data.get("jobDescription") || ""),
          baseResumeId: String(data.get("baseResumeId") || ""),
          ...(selection.localBackend ? { localBackend: selection.localBackend } : {})
        })
      });

      outputReview.value = result.review || "";
      outputResume.value = result.improvedResume || "";
      outputCover.value = result.coverLetter || "";
      setDownloadUrls(result);
      await loadHistory();
      setFeedback(feedback, "Resume and cover letter generated.", "success");
    } catch (error) {
      setFeedback(feedback, parseApiError(error), "error");
    } finally {
      setLoading(false);
    }
  });
}

init().catch((error) => {
  setFeedback(feedback, parseApiError(error), "error");
});
