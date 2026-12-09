import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeDom, type FakeDocument, type FakeEl } from "./fake-dom.ts";

type Modals = typeof import("../../../src/components/modals.ts");

let modals: Modals;
let fake: { document: FakeDocument; modalRoot: FakeEl; cleanup: () => void };

beforeAll(async () => {
  fake = installFakeDom();
  modals = await import("../../../src/components/modals.ts");
});

beforeEach(() => {
  fake.modalRoot.replaceChildren();
  for (const container of fake.document.body.querySelectorAll(".toast-container")) container.remove();
});

afterAll(() => {
  fake.cleanup();
});

describe("renderer UI hardening batch (refs #204)", () => {
  it("stacks rapid toasts in a flex column container", () => {
    vi.useFakeTimers();
    try {
      modals.toast("first", "info");
      modals.toast("second", "error");
      const containers = fake.document.body.querySelectorAll(".toast-container");
      expect(containers).toHaveLength(1);
      const toasts = containers[0].querySelectorAll(".toast");
      expect(toasts).toHaveLength(2);
      expect(toasts[0].textContent).toBe("first");
      expect(toasts[1].textContent).toBe("second");
      expect(toasts[1].classList.contains("toast-error")).toBe(true);
      // Toasts still dismiss themselves.
      vi.advanceTimersByTime(5000);
      expect(containers[0].querySelectorAll(".toast")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes an activity cue toast a button that jumps, then dismisses", () => {
    vi.useFakeTimers();
    try {
      const jumps: string[] = [];
      modals.toast("pi-editor is idle", "info", () => {
        jumps.push("go");
      });
      const el = fake.document.body.querySelectorAll(".toast")[0];
      expect(el.tagName).toBe("BUTTON");
      expect(el.type).toBe("button");
      expect(el.textContent).toBe("pi-editor is idle");
      el.click();
      expect(jumps).toEqual(["go"]);
      expect(fake.document.body.querySelectorAll(".toast")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("dismisses a toast once and ignores the timeout after that", () => {
    vi.useFakeTimers();
    try {
      const { dismiss } = modals.toast("pi-editor is idle", "info");
      dismiss();
      dismiss();
      expect(fake.document.body.querySelectorAll(".toast")).toHaveLength(0);
      vi.advanceTimersByTime(5000);
      expect(fake.document.body.querySelectorAll(".toast")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  
  
  
  
  
  describe("modal focus trap", () => {
    function openConfirm(): FakeEl[] {
      void modals.showConfirm("Title", "message");
      const backdrop = fake.modalRoot.querySelectorAll(".modal-backdrop").at(-1)!;
      return backdrop.querySelectorAll("button");
    }

    it("wraps Tab from the last button to the first", () => {
      const buttons = openConfirm();
      expect(buttons).toHaveLength(2);
      buttons[1].focus();
      const event = fake.document.dispatch("keydown", { key: "Tab", shiftKey: false, target: buttons[1] });
      expect(event.defaultPrevented).toBe(true);
      expect(fake.document.activeElement).toBe(buttons[0]);
    });

    it("wraps Shift+Tab from the first button to the last", () => {
      const buttons = openConfirm();
      buttons[0].focus();
      const event = fake.document.dispatch("keydown", { key: "Tab", shiftKey: true, target: buttons[0] });
      expect(event.defaultPrevented).toBe(true);
      expect(fake.document.activeElement).toBe(buttons[1]);
    });

    it("leaves mid-modal Tab and background keystrokes alone", () => {
      const buttons = openConfirm();
      buttons[0].focus();
      const forward = fake.document.dispatch("keydown", { key: "Tab", shiftKey: false, target: buttons[0] });
      expect(forward.defaultPrevented).toBe(false);
      expect(fake.document.activeElement).toBe(buttons[0]);
      // A Tab outside every backdrop is a background surface's own key.
      const background = fake.document.createElement("div");
      const outside = fake.document.dispatch("keydown", { key: "Tab", shiftKey: false, target: background });
      expect(outside.defaultPrevented).toBe(false);
    });

    it("traps within the topmost backdrop when modals nest", () => {
      const first = openConfirm();
      const second = openConfirm();
      second[1].focus();
      fake.document.dispatch("keydown", { key: "Tab", shiftKey: false, target: second[1] });
      expect(fake.document.activeElement).toBe(second[0]);
      expect(fake.document.activeElement).not.toBe(first[0]);
    });

    it("includes the showInput textbox in the Tab cycle", () => {
      void modals.showInput("New file", "name", "");
      const backdrop = fake.modalRoot.querySelectorAll(".modal-backdrop").at(-1)!;
      const order = backdrop.querySelectorAll("button, input");
      expect(order.map((el) => el.tagName.toLowerCase())).toEqual(["input", "button", "button"]);
      order[2].focus();
      fake.document.dispatch("keydown", { key: "Tab", shiftKey: false, target: order[2] });
      expect(fake.document.activeElement).toBe(order[0]);
    });
  });
});
