import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { App } from "obsidian";
import { BridgeRpcError, VaultOpsService } from "../src/bridge/vault-ops";
import {
  addWriteFolder,
  assertInWriteScope,
  folderWriteState,
  isInWriteScope,
  parseWriteScope,
  removeWriteFolder,
  VaultPathGuardError,
} from "../src/domain/path-guard";
import { DEFAULT_SETTINGS, migrateSettings, type HerdrPluginSettings } from "../src/domain/types";
import { renderWritableFolders } from "../src/ui/dashboard/vault-tab";
import { listWritableFolderCandidates, WriteFolderSuggestModal } from "../src/ui/write-scope-actions";
import { createFakeDomEnvironment, findAllNodes, type FakeDomNode } from "./helpers/fake-dom";
import { makeShortTmpDir } from "./helpers/portable";
import {
  __mockModals,
  createMockObsidianApp,
  resetObsidianUiMocks,
  TFile,
  TFolder,
} from "./obsidian-mock";

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function buttonsWithText(root: FakeDomNode, text: string): FakeDomNode[] {
  return findAllNodes(root, (n) => n.tagName === "BUTTON" && n.textContent === text);
}

function fakeFolderApp(paths: string[]): App {
  const items = [...paths.map((p) => new TFolder(p)), new TFile("Notes/a.md", 1)];
  return {
    vault: { configDir: ".obsidian", getAllLoadedFiles: () => items },
  } as unknown as App;
}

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

  it("adds and removes folders and describes a folder's state for menus", () => {
    assert.equal(addWriteFolder("", "Notes/"), "Notes");
    assert.equal(addWriteFolder("KI-Output", "Notes"), "KI-Output, Notes");
    assert.equal(addWriteFolder("KI-Output, Notes", "Notes"), "KI-Output, Notes");
    assert.equal(removeWriteFolder("KI-Output, Notes", "Notes/"), "KI-Output");
    assert.equal(removeWriteFolder("KI-Output", "KI-Output"), "");

    const scope = ["KI-Output", "Seminare/*/01_Outputs"];
    assert.deepEqual(folderWriteState("Notes", []), { kind: "whole-vault" });
    assert.deepEqual(folderWriteState("KI-Output", scope), { kind: "listed", pattern: "KI-Output" });
    assert.deepEqual(folderWriteState("KI-Output/Bilder", scope), {
      kind: "covered",
      pattern: "KI-Output",
    });
    assert.deepEqual(folderWriteState("Seminare/Kurs-A/01_Outputs", scope), {
      kind: "covered",
      pattern: "Seminare/*/01_Outputs",
    });
    assert.deepEqual(folderWriteState("Seminare/Kurs-A", scope), { kind: "read-only" });
  });

  it("offers only visible, not yet listed folders in the folder picker", () => {
    const app = fakeFolderApp(["/", "KI-Output", "Notes", ".obsidian", "Notes/.hidden", "Archive"]);
    const names = listWritableFolderCandidates(app, ["KI-Output"]).map((f) => f.path);
    assert.deepEqual(names, ["Archive", "Notes"]);
  });

  it("logs refused writes as outside the allowed folders", async () => {
    const vaultRoot = makeShortTmpDir("herdr-scope-log-");
    try {
      const ops = new VaultOpsService({
        app: createMockObsidianApp(vaultRoot) as unknown as App,
        getPermissionMode: () => "read-write",
        getAllowHiddenReads: () => false,
        getWriteScope: () => ["KI-Output"],
      });
      await assert.rejects(
        () => ops.dispatch("vault.create_note", { path: "Notes/x.md", content: "x" }, "agent"),
        isScopeError
      );
      const last = ops.getAuditLog().find((e) => !e.allowed);
      assert.ok(last?.summary.startsWith("Blocked write outside allowed folders:"));
    } finally {
      fs.rmSync(vaultRoot, { recursive: true, force: true });
    }
  });

  it("Vault tab: adds a folder via the picker, confirming the first limit", async () => {
    resetObsidianUiMocks();
    let settings: HerdrPluginSettings = { ...DEFAULT_SETTINGS, writeFolders: "" };
    const updates: string[] = [];
    const host = {
      app: fakeFolderApp(["KI-Output", "Notes"]),
      getSettings: () => settings,
      updateSettings: (patch: Partial<HerdrPluginSettings>) => {
        settings = { ...settings, ...patch };
        updates.push(settings.writeFolders);
        return Promise.resolve();
      },
    };
    const parent = createFakeDomEnvironment().createNode("div");
    renderWritableFolders(host as never, parent as never);
    assert.ok(findAllNodes(parent, (n) => n.textContent.startsWith("Whole vault.")).length === 1);

    buttonsWithText(parent, "Add folder")[0].click();
    const picker = __mockModals.find((m) => m instanceof WriteFolderSuggestModal) as
      | WriteFolderSuggestModal
      | undefined;
    assert.ok(picker);
    assert.deepEqual(
      picker.getItems().map((f) => f.path),
      ["KI-Output", "Notes"]
    );
    picker.onChooseItem(picker.getItems()[0]);
    await tick();
    const confirm = __mockModals[__mockModals.length - 1];
    buttonsWithText(confirm.contentEl as never, "Limit edits")[0].click();
    await tick();
    assert.deepEqual(updates, ["KI-Output"]);
  });

  it("Vault tab: removes folders, and asks before removing the last one", async () => {
    resetObsidianUiMocks();
    let settings: HerdrPluginSettings = { ...DEFAULT_SETTINGS, writeFolders: "KI-Output, Notes" };
    const updates: string[] = [];
    const host = {
      app: fakeFolderApp(["KI-Output", "Notes"]),
      getSettings: () => settings,
      updateSettings: (patch: Partial<HerdrPluginSettings>) => {
        settings = { ...settings, ...patch };
        updates.push(settings.writeFolders);
        return Promise.resolve();
      },
    };
    const parent = createFakeDomEnvironment().createNode("div");
    renderWritableFolders(host as never, parent as never);
    const rows = findAllNodes(parent, (n) => n.classList.contains("herdr-mc-write-scope-path"));
    assert.deepEqual(
      rows.map((r) => r.textContent),
      ["KI-Output", "Notes"]
    );

    buttonsWithText(parent, "×")[1].click();
    await tick();
    assert.deepEqual(updates, ["KI-Output"]);
    assert.equal(__mockModals.length, 0);

    const again = createFakeDomEnvironment().createNode("div");
    renderWritableFolders(host as never, again as never);
    buttonsWithText(again, "×")[0].click();
    await tick();
    const confirm = __mockModals[__mockModals.length - 1];
    const cancel = buttonsWithText(confirm.contentEl as never, "Cancel")[0];
    cancel.click();
    await tick();
    assert.deepEqual(updates, ["KI-Output"]);
  });

  it("never splits a real folder name into several list entries", () => {
    // A folder an agent may create inside its scope must not grant access elsewhere.
    assert.throws(() => addWriteFolder("KI-Output", "KI-Output/a, Konzepte"), /cannot be added/);
    assert.throws(() => addWriteFolder("", "Notes\nPrivate"), /cannot be added/);
    assert.throws(() => addWriteFolder("", "Notes/*"), /cannot be added/);
    assert.equal(addWriteFolder("", "Notes/*draft"), "Notes/*draft");
    assert.deepEqual(folderWriteState("KI-Output/a, Konzepte", ["KI-Output"]), { kind: "unlistable" });
    assert.deepEqual(folderWriteState("Notes/*", []), { kind: "unlistable" });
    const app = fakeFolderApp(["Notes", "Evil, Konzepte", "Notes/*", "Notes/Line\nBreak"]);
    assert.deepEqual(
      listWritableFolderCandidates(app, []).map((f) => f.path),
      ["Notes"]
    );
  });
});
