import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SHIFT_ENTER_SEQUENCE, terminalKeyOverride } from "../src/terminal/key-sequences";

const key = (k: string, mods: Partial<Record<"shiftKey" | "ctrlKey" | "altKey" | "metaKey", boolean>> = {}) => ({
  key: k,
  shiftKey: false,
  ctrlKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe("terminalKeyOverride", () => {
  it("sends ESC+CR for Shift+Enter so agents insert a newline", () => {
    assert.equal(terminalKeyOverride(key("Enter", { shiftKey: true })), SHIFT_ENTER_SEQUENCE);
    assert.equal(SHIFT_ENTER_SEQUENCE, "\x1b\r");
  });

  it("leaves plain Enter and other Enter chords to xterm", () => {
    assert.equal(terminalKeyOverride(key("Enter")), null);
    assert.equal(terminalKeyOverride(key("Enter", { shiftKey: true, ctrlKey: true })), null);
    assert.equal(terminalKeyOverride(key("Enter", { shiftKey: true, metaKey: true })), null);
    assert.equal(terminalKeyOverride(key("Enter", { altKey: true })), null);
  });

  it("ignores other keys", () => {
    assert.equal(terminalKeyOverride(key("a", { shiftKey: true })), null);
  });
});
