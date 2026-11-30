import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { App } from "obsidian";
import { BridgeRpcError, VaultOpsService } from "../src/bridge/vault-ops";
import {
  assertInWriteScope,
  isInWriteScope,
  parseWriteScope,
  VaultPathGuardError,
} from "../src/domain/path-guard";
import { DEFAULT_SETTINGS, migrateSettings } from "../src/domain/types";
import { makeShortTmpDir } from "./helpers/portable";
import { createMockObsidianApp } from "./obsidian-mock";

function isScopeError(err: unknown): boolean {
  return err instanceof BridgeRpcError && err.code === "write_scope_forbidden";
}

function writeNote(vaultRoot: string, relPath: string, content: string): void {
  const abs = path.join(vaultRoot, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

describe("Write scope: limit note edits to folders", () => {
  it("parses commas and new lines, trims, de-duplicates and drops unsafe entries", () => {
    assert.deepEqual(parseWriteScope(""), []);
    assert.deepEqual(parseWriteScope("  ,\n  "), []);
    assert.deepEqual(
      parseWriteScope(" KI-Output/ ,\n./Seminare/*/01_Outputs\n/Inbox//Drafts/ , KI-Output"),
      ["KI-Output", "Seminare/*/01_Outputs", "Inbox/Drafts"]
    );
    assert.deepEqual(parseWriteScope("Notes\\Daily"), ["Notes/Daily"]);
    assert.deepEqual(parseWriteScope("../Outside, Ok/../Escape, Fine"), ["Fine"]);
  });

  it("matches whole folder segments, supports * for one level and never the folder itself", () => {
    const scope = ["KI-Output", "Seminare/*/01_Outputs"];
    assert.equal(isInWriteScope("KI-Output/a.md", scope), true);
    assert.equal(isInWriteScope("KI-Output/Bilder/b.md", scope), true);
    assert.equal(isInWriteScope("Seminare/Kurs-A/01_Outputs/c.md", scope), true);
    assert.equal(isInWriteScope("KI-Output-old/a.md", scope), false);
    assert.equal(isInWriteScope("KI-Output", scope), false);
    assert.equal(isInWriteScope("Seminare/Kurs-A/02_Material/c.md", scope), false);
    assert.equal(isInWriteScope("Seminare/01_Outputs/c.md", scope), false);
    assert.equal(isInWriteScope("Notes/d.md", scope), false);
    assert.equal(isInWriteScope("Anything/at/all.md", []), true);
    assert.throws(
      () => assertInWriteScope("Notes/d.md", scope),
      (err: unknown) => err instanceof VaultPathGuardError && err.code === "write_scope_forbidden"
    );
  });

  it("keeps the setting through migration and defaults to the whole vault", () => {
    assert.equal(DEFAULT_SETTINGS.writeFolders, "");
    assert.equal(migrateSettings({ writeFolders: "  KI-Output  " }).writeFolders, "KI-Output");
    assert.equal(migrateSettings({ writeFolders: 42 }).writeFolders, "");
    assert.equal(migrateSettings({}).writeFolders, "");
  });

  it("blocks bridge writes outside the scope while reads stay allowed", async () => {
    const vaultRoot = makeShortTmpDir("herdr-scope-");
    try {
      writeNote(vaultRoot, "KI-Output/Inside.md", "# Inside\n");
      writeNote(vaultRoot, "Notes/Outside.md", "# Outside\n");
      const mockApp = createMockObsidianApp(vaultRoot);
      let scope = ["KI-Output", "Seminare/*/01_Outputs"];
      const ops = new VaultOpsService({
        app: mockApp as unknown as App,
        getPermissionMode: () => "read-write",
        getAllowHiddenReads: () => false,
        getWriteScope: () => scope,
      });

      await ops.dispatch("vault.create_note", { path: "KI-Output/New.md", content: "ok" }, "agent");
      assert.equal(fs.readFileSync(path.join(vaultRoot, "KI-Output", "New.md"), "utf8"), "ok");
      await ops.dispatch(
        "vault.create_note",
        { path: "Seminare/Kurs-A/01_Outputs/Plan.md", content: "plan" },
        "agent"
      );
      assert.ok(fs.existsSync(path.join(vaultRoot, "Seminare", "Kurs-A", "01_Outputs", "Plan.md")));

      await assert.rejects(
        () => ops.dispatch("vault.create_note", { path: "Notes/New.md", content: "no" }, "agent"),
        isScopeError
      );
      assert.equal(fs.existsSync(path.join(vaultRoot, "Notes", "New.md")), false);

      await assert.rejects(
        () =>
          ops.dispatch(
            "vault.update_note",
            { path: "Notes/Outside.md", content: "changed", mode: "replace" },
            "agent"
          ),
        isScopeError
      );
      assert.equal(fs.readFileSync(path.join(vaultRoot, "Notes", "Outside.md"), "utf8"), "# Outside\n");

      await assert.rejects(
        () =>
          ops.dispatch(
            "vault.rename_note",
            { path: "KI-Output/Inside.md", newPath: "Notes/Moved.md" },
            "agent"
          ),
        isScopeError
      );
      await assert.rejects(
        () =>
          ops.dispatch(
            "vault.rename_note",
            { path: "Notes/Outside.md", newPath: "KI-Output/Moved.md" },
            "agent"
          ),
        isScopeError
      );
      await assert.rejects(
        () => ops.dispatch("vault.trash_note", { path: "Notes/Outside.md" }, "agent"),
        isScopeError
      );
      await assert.rejects(
        () =>
          ops.dispatch(
            "vault.patch_frontmatter",
            { path: "Notes/Outside.md", set: { status: "done" } },
            "agent"
          ),
        isScopeError
      );
      assert.ok(fs.existsSync(path.join(vaultRoot, "KI-Output", "Inside.md")));
      assert.ok(fs.existsSync(path.join(vaultRoot, "Notes", "Outside.md")));

      const read = (await ops.dispatch("vault.read_note", { path: "Notes/Outside.md" }, "agent")) as {
        content: string;
      };
      assert.equal(read.content, "# Outside\n");

      const info = (await ops.dispatch("vault.info", {}, "agent")) as { writeScope: string[] };
      assert.deepEqual(info.writeScope, ["KI-Output", "Seminare/*/01_Outputs"]);

      // An empty scope restores the previous behaviour: the whole vault is writable.
      scope = [];
      await ops.dispatch("vault.create_note", { path: "Notes/Free.md", content: "free" }, "agent");
      assert.ok(fs.existsSync(path.join(vaultRoot, "Notes", "Free.md")));
    } finally {
      fs.rmSync(vaultRoot, { recursive: true, force: true });
    }
  });

  it("checks editor inserts against the path of the open note", async () => {
    const vaultRoot = makeShortTmpDir("herdr-scope-ed-");
    try {
      writeNote(vaultRoot, "KI-Output/Inside.md", "# Inside\n");
      writeNote(vaultRoot, "Notes/Outside.md", "# Outside\n");
      const mockApp = createMockObsidianApp(vaultRoot);
      let inserted = "";
      let openPath: string | null = "Notes/Outside.md";
      const view = {
        get file() {
          return openPath ? { path: openPath } : null;
        },
        getMode: () => "source",
        editor: {
          getValue: () => inserted,
          getCursor: () => ({ line: 0, ch: 0 }),
          getSelection: () => "",
          replaceRange: (text: string) => {
            inserted += text;
          },
          replaceSelection: (text: string) => {
            inserted = text;
          },
        },
      };
      (mockApp.workspace as unknown as { getActiveViewOfType: () => unknown }).getActiveViewOfType =
        () => view;
      const ops = new VaultOpsService({
        app: mockApp as unknown as App,
        getPermissionMode: () => "read-write",
        getAllowHiddenReads: () => false,
        getWriteScope: () => ["KI-Output"],
      });

      await assert.rejects(
        () => ops.dispatch("editor.insert_at_cursor", { text: "no" }, "agent"),
        isScopeError
      );
      await assert.rejects(
        () => ops.dispatch("editor.replace_selection", { text: "no" }, "agent"),
        isScopeError
      );
      openPath = null;
      await assert.rejects(
        () => ops.dispatch("editor.insert_at_cursor", { text: "no" }, "agent"),
        isScopeError
      );
      assert.equal(inserted, "");

      openPath = "KI-Output/Inside.md";
      await ops.dispatch("editor.insert_at_cursor", { text: "yes" }, "agent");
      assert.equal(inserted, "yes");

      // UI control typing into a note goes through captureUiMutation.
      await assert.rejects(
        async () => ops.captureUiMutation({ notePath: "Notes/Outside.md" } as never),
        isScopeError
      );
      const allowed = await ops.captureUiMutation({ notePath: "KI-Output/Inside.md" } as never);
      assert.equal(typeof allowed, "function");
    } finally {
      fs.rmSync(vaultRoot, { recursive: true, force: true });
    }
  });
});
