import { describe, expect, it } from "vitest";
import { normalizeCopiedTerminalText } from "../../../shared/terminal-control.ts";

describe("normalizeCopiedTerminalText", () => {
  it("collapses CR/LF variants to a single newline", () => {
    expect(normalizeCopiedTerminalText("a\r\nb\nc\rd")).toBe("a\nb\nc\nd");
    expect(normalizeCopiedTerminalText("a\n\rb")).toBe("a\nb");
  });

  it("keeps an intentional blank line, a trailing newline, and trailing spaces", () => {
    expect(normalizeCopiedTerminalText("a\n\nb\n")).toBe("a\n\nb\n");
    expect(normalizeCopiedTerminalText("hello  \nworld  ")).toBe("hello  \nworld  ");
  });
});

