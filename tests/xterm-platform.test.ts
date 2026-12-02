import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
// @ts-expect-error plain ESM build script without type declarations
import { patchXtermPlatform } from "../scripts/xterm-platform-patch.mjs";

// Tests run from the repository root (npm test).
const XTERM_LIB = path.join(process.cwd(), "node_modules/@xterm/xterm/lib/xterm.js");

describe("xterm platform patch (macOS Option characters)", () => {
  it("rewrites the platform detection in the bundled xterm exactly once", () => {
    const source = readFileSync(XTERM_LIB, "utf8");
    const patched: string = patchXtermPlatform(source);
    assert.match(patched, /typeof navigator!=="undefined"&&navigator\.platform\?navigator\.platform:/);
    assert.doesNotMatch(patched, /\w+\.isNode\?"node":navigator\.platform/);
  });

  it("fails loudly when xterm changes the expression", () => {
    assert.throws(() => patchXtermPlatform("const x = 1;"), /expected 1 match/);
  });
});
