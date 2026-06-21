import { describe, expect, it } from "vitest";
import {
  isContextOverflowErrorMessage,
  parseDurableMemories,
  selectChatHistoryForBudget
} from "./aiChat.js";

describe("parseDurableMemories", () => {
  it("accepts extractor output wrapped in a memories property", () => {
    expect(
      parseDurableMemories(
        JSON.stringify({
          memories: [
            {
              type: "episodic",
              content: "User is preparing for recruiter screens this week.",
              confidence: 0.9
            }
          ]
        })
      )
    ).toEqual([
      {
        type: "episodic",
        content: "User is preparing for recruiter screens this week.",
        confidence: 0.9
      }
    ]);
  });

  it("defaults invalid types and clamps confidence", () => {
    expect(
      parseDurableMemories(
        JSON.stringify([
          {
            type: "personal",
            content: " Prefers concise interview prep bullets. ",
            confidence: 4
          }
        ])
      )
    ).toEqual([
      {
        type: "semantic",
        content: "Prefers concise interview prep bullets.",
        confidence: 1
      }
    ]);
  });

  it("drops empty and oversized memory candidates", () => {
    expect(
      parseDurableMemories(
        JSON.stringify({
          memories: [
            { type: "semantic", content: "" },
            { type: "semantic", content: "x".repeat(1001) },
            { type: "working", content: "Focus next answer on salary range framing.", confidence: -1 }
          ]
        })
      )
    ).toEqual([
      {
        type: "working",
        content: "Focus next answer on salary range framing.",
        confidence: 0
      }
    ]);
  });
});

describe("selectChatHistoryForBudget", () => {
  it("keeps recent short history within budget", () => {
    const history = [
      { role: "user" as const, content: "old " + "x".repeat(100) },
      { role: "assistant" as const, content: "recent answer" }
    ];

    expect(selectChatHistoryForBudget("system", history, "current", 1000)).toEqual(history);
  });

  it("drops older large turns before they can crowd out a long current message", () => {
    const history = [
      { role: "user" as const, content: "x".repeat(8000) },
      { role: "assistant" as const, content: "short answer" }
    ];

    expect(selectChatHistoryForBudget("system", history, "y".repeat(8000), 12000)).toEqual([
      { role: "assistant", content: "short answer" }
    ]);
  });
});

describe("isContextOverflowErrorMessage", () => {
  it("detects llama.cpp context overflow details", () => {
    expect(
      isContextOverflowErrorMessage("prompt size exceeded: 8227 tokens requested vs 8192 available")
    ).toBe(true);
  });
});
