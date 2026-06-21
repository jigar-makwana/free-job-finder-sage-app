import { beforeEach, describe, expect, it, vi } from "vitest";
import { aiChatJson } from "../lib/ai.js";
import { saveMemory } from "./memory.js";
import { extractDurableMemory } from "./aiChat.js";

vi.mock("../config.js", () => ({
  config: {
    memoryEnabled: true,
    memoryTopK: 5,
    memoryMinScore: 0.6
  }
}));

vi.mock("../lib/ai.js", () => ({
  aiChat: vi.fn(),
  aiChatJson: vi.fn(),
  withFairAiSlot: vi.fn((_userId: string, run: () => Promise<unknown>) => run())
}));

vi.mock("./memory.js", () => ({
  saveMemory: vi.fn(),
  searchMemory: vi.fn()
}));

const aiChatJsonMock = vi.mocked(aiChatJson);
const saveMemoryMock = vi.mocked(saveMemory);

describe("extractDurableMemory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMemoryMock.mockResolvedValue({
      id: "mem_test",
      type: "semantic",
      content: "User prefers concise bullet-point interview prep.",
      metadata: {},
      source: "ai_chat:conversation",
      confidence: 0.85,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z")
    });
  });

  it("saves non-sensitive extractor memories with chat metadata", async () => {
    aiChatJsonMock.mockResolvedValue(
      JSON.stringify({
        memories: [
          {
            type: "semantic",
            content: "User prefers concise bullet-point interview prep.",
            confidence: 0.85
          },
          {
            type: "semantic",
            content: "User password is hunter2.",
            confidence: 0.9
          }
        ]
      })
    );

    const saved = await extractDurableMemory(
      "user_test",
      "conversation",
      "I prefer concise bullet-point interview prep.",
      "Noted."
    );

    expect(saved).toBe(1);
    expect(saveMemoryMock).toHaveBeenCalledTimes(1);
    expect(saveMemoryMock).toHaveBeenCalledWith(
      "user_test",
      expect.objectContaining({
        type: "semantic",
        content: "User prefers concise bullet-point interview prep.",
        confidence: 0.85,
        source: "ai_chat:conversation",
        metadata: expect.objectContaining({ scope: "conversation" })
      })
    );
  });

  it("skips extraction entirely for sensitive user messages", async () => {
    const saved = await extractDurableMemory(
      "user_test",
      "conversation",
      "My password is hunter2.",
      "I cannot store that."
    );

    expect(saved).toBe(0);
    expect(aiChatJsonMock).not.toHaveBeenCalled();
    expect(saveMemoryMock).not.toHaveBeenCalled();
  });
});
