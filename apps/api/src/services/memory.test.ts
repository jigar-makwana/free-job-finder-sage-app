import { beforeEach, describe, expect, it, vi } from "vitest";
import { query } from "../db/pool.js";
import { aiEmbed } from "../lib/ai.js";
import {
  assertEmbeddingDimensions,
  getSemanticMemoryStatus,
  saveMemory,
  searchMemory
} from "./memory.js";

vi.mock("../config.js", () => ({
  config: {
    memoryEnabled: true,
    embedBackend: "ollama",
    embeddingModel: "nomic-embed-text",
    embeddingDimensions: 3,
    embedDocumentPrefix: "document: ",
    embedQueryPrefix: "query: "
  }
}));

vi.mock("../db/pool.js", () => ({
  query: vi.fn()
}));

vi.mock("../lib/ai.js", () => ({
  aiEmbed: vi.fn(),
  toVectorLiteral: (embedding: number[]) => `[${embedding.join(",")}]`
}));

vi.mock("../lib/crypto.js", () => ({
  encryptString: (value: string) => `enc:${value}`,
  decryptString: (value: string) => value.replace(/^enc:/, "")
}));

vi.mock("../lib/ids.js", () => ({
  generateId: () => "mem_test"
}));

const aiEmbedMock = vi.mocked(aiEmbed);
const queryMock = vi.mocked(query);

describe("assertEmbeddingDimensions", () => {
  it("rejects mismatched vectors before pgvector receives them", () => {
    expect(() => assertEmbeddingDimensions([0.1, 0.2], "write")).toThrowError(
      "Embedding dimension mismatch"
    );
  });

  it("rejects non-numeric vector values", () => {
    expect(() => assertEmbeddingDimensions([0.1, Number.NaN, 0.3], "write")).toThrowError(
      "Embedding response contained non-numeric values"
    );
  });
});

describe("semantic memory persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not insert memory when embedding dimensions are wrong", async () => {
    aiEmbedMock.mockResolvedValue([0.1, 0.2]);

    await expect(
      saveMemory("user_test", {
        type: "semantic",
        content: "Prefers remote platform roles."
      })
    ).rejects.toMatchObject({ status: 503 });

    expect(queryMock).not.toHaveBeenCalled();
  });

  it("does not search memory when query embedding dimensions are wrong", async () => {
    aiEmbedMock.mockResolvedValue([0.1, 0.2]);

    await expect(searchMemory("user_test", "remote roles")).rejects.toMatchObject({ status: 503 });

    expect(queryMock).not.toHaveBeenCalled();
  });

  it("inserts memory after validating the expected vector dimensions", async () => {
    aiEmbedMock.mockResolvedValue([0.1, 0.2, 0.3]);
    queryMock.mockResolvedValue({
      rows: [
        {
          id: "mem_test",
          type: "semantic",
          content: "enc:Prefers remote platform roles.",
          metadata: {},
          source: null,
          confidence: null,
          created_at: new Date("2026-06-05T00:00:00.000Z"),
          updated_at: new Date("2026-06-05T00:00:00.000Z")
        }
      ],
      rowCount: 1
    } as never);

    const item = await saveMemory("user_test", {
      type: "semantic",
      content: "Prefers remote platform roles."
    });

    expect(item.content).toBe("Prefers remote platform roles.");
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO memory_items"), [
      "mem_test",
      "user_test",
      "semantic",
      "enc:Prefers remote platform roles.",
      "{}",
      null,
      null,
      "[0.1,0.2,0.3]"
    ]);
  });
});

describe("getSemanticMemoryStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports healthy when embedding and store checks pass", async () => {
    aiEmbedMock.mockResolvedValue([0.1, 0.2, 0.3]);
    queryMock.mockResolvedValue({ rows: [{ count: "2" }], rowCount: 1 } as never);

    await expect(getSemanticMemoryStatus("user_test")).resolves.toMatchObject({
      enabled: true,
      configured: true,
      status: "healthy",
      embedding: { status: "ok", dimensions: 3 },
      store: { status: "ok", itemCount: 2 }
    });
  });

  it("reports degraded when the embedding model check fails", async () => {
    aiEmbedMock.mockRejectedValue(new Error("model not found"));
    queryMock.mockResolvedValue({ rows: [{ count: "0" }], rowCount: 1 } as never);

    await expect(getSemanticMemoryStatus("user_test")).resolves.toMatchObject({
      status: "degraded",
      embedding: { status: "failed", error: "model not found" },
      store: { status: "ok", itemCount: 0 }
    });
  });
});
