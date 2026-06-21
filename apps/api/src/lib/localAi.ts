import { config } from "../config.js";

export type LocalAiBackend = "ollama" | "llama_cpp";

export type LocalAiBackendOption = {
  id: LocalAiBackend;
  label: string;
  model: string;
  isDefault: boolean;
  supportsEmbeddings: boolean;
};

const LOCAL_BACKEND_LABELS: Record<LocalAiBackend, string> = {
  ollama: "Ollama",
  llama_cpp: "llama.cpp"
};

export function isLocalAiBackend(value: string): value is LocalAiBackend {
  return value === "ollama" || value === "llama_cpp";
}

export function localBackendLabel(backend: LocalAiBackend): string {
  return LOCAL_BACKEND_LABELS[backend];
}

export function listLocalBackends(): LocalAiBackendOption[] {
  const backends: LocalAiBackendOption[] = [];

  if (config.ollamaEnabled) {
    backends.push({
      id: "ollama",
      label: localBackendLabel("ollama"),
      model: config.ollamaModel,
      isDefault: config.localAiBackend === "ollama",
      supportsEmbeddings: Boolean(config.ollamaEmbedModel)
    });
  }

  if (config.llamaCppEnabled) {
    backends.push({
      id: "llama_cpp",
      label: localBackendLabel("llama_cpp"),
      model: config.llamaCppModel,
      isDefault: config.localAiBackend === "llama_cpp",
      supportsEmbeddings: Boolean(config.llamaCppEmbedModel)
    });
  }

  return backends;
}

export function resolveLocalBackend(requested?: LocalAiBackend): LocalAiBackend {
  const backend = requested ?? config.localAiBackend;
  const available = listLocalBackends().some((item) => item.id === backend);
  if (!available) {
    throw new Error(`Local AI backend is not configured: ${backend}`);
  }
  return backend;
}

export function localChatModel(requested?: LocalAiBackend): string {
  const backend = resolveLocalBackend(requested);
  return backend === "llama_cpp" ? config.llamaCppModel : config.ollamaModel;
}

export function localBackendDescription(requested?: LocalAiBackend): string {
  const backend = resolveLocalBackend(requested);
  return `${localBackendLabel(backend)} (${localChatModel(backend)})`;
}

export function resolveEmbeddingConfig(): { backend: LocalAiBackend; model: string } {
  const backend = config.embedBackend;
  const model = backend === "llama_cpp" ? config.llamaCppEmbedModel : config.ollamaEmbedModel;
  if (!model) {
    throw new Error(`Semantic memory requires an embedding model for ${localBackendLabel(backend)}`);
  }
  return { backend, model };
}
