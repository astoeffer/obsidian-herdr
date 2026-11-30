import { type App, FuzzySuggestModal, Notice, TFolder } from "obsidian";
import {
  addWriteFolder,
  normalizeFolderPath,
  parseWriteScope,
  removeWriteFolder,
} from "../domain/path-guard";
import type { HerdrPluginSettings } from "../domain/types";
import { confirmAction } from "./modals";

type UpdateSettings = (patch: Partial<HerdrPluginSettings>) => Promise<void>;

/** Vault folders an agent could be allowed to edit: no root, no config or hidden folders. */
export function listWritableFolderCandidates(app: App, scope: readonly string[]): TFolder[] {
  const configDir = app.vault.configDir;
  return app.vault
    .getAllLoadedFiles()
    .filter((file): file is TFolder => file instanceof TFolder)
    .filter((folder) => {
      if (!folder.path || folder.path === "/") return false;
      const segments = folder.path.split("/");
      if (segments.some((seg) => seg.startsWith(".") || seg === configDir)) return false;
      // Names with a comma, line break or a "*" folder cannot be stored in the list safely.
      const normalized = normalizeFolderPath(folder.path);
      return normalized !== null && !scope.includes(normalized);
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

export class WriteFolderSuggestModal extends FuzzySuggestModal<TFolder> {
  private readonly folders: TFolder[];
  private readonly onChoose: (folder: TFolder) => void;

  constructor(app: App, folders: TFolder[], onChoose: (folder: TFolder) => void) {
    super(app);
    this.folders = folders;
    this.onChoose = onChoose;
    this.setPlaceholder("Choose a folder agents may edit...");
  }

  getItems(): TFolder[] {
    return this.folders;
  }

  getItemText(folder: TFolder): string {
    return folder.path;
  }

  onChooseItem(folder: TFolder): void {
    this.onChoose(folder);
  }
}

/**
 * Adds a folder to the write scope. The first folder turns "whole vault" into
 * "only these folders", so that step is confirmed first.
 */
export async function allowAgentEdits(
  app: App,
  settings: HerdrPluginSettings,
  updateSettings: UpdateSettings,
  folderPath: string
): Promise<boolean> {
  const scope = parseWriteScope(settings.writeFolders);
  if (scope.length === 0) {
    const ok = await confirmAction(app, {
      title: "Limit agent edits to this folder?",
      body: `Agents will only be able to change notes in '${folderPath}'. The rest of the vault becomes read only for them; they can still read and search it.`,
      confirmText: "Limit edits",
    });
    if (!ok) return false;
  }
  await updateSettings({ writeFolders: addWriteFolder(settings.writeFolders, folderPath) });
  new Notice(`Agents may now edit '${folderPath}'.`);
  return true;
}

/**
 * Removes a pattern from the write scope. Removing the last one would let agents
 * edit the whole vault again, so that step is confirmed as a risky action.
 */
export async function revokeAgentEdits(
  app: App,
  settings: HerdrPluginSettings,
  updateSettings: UpdateSettings,
  pattern: string
): Promise<boolean> {
  const next = removeWriteFolder(settings.writeFolders, pattern);
  if (!next) {
    const ok = await confirmAction(app, {
      title: "Allow edits in the whole vault?",
      body: `'${pattern}' is the last folder in the list. Without a folder limit, agents with Edit notes can change every note in the vault.`,
      confirmText: "Remove limit",
      danger: true,
    });
    if (!ok) return false;
  }
  await updateSettings({ writeFolders: next });
  new Notice(next ? `'${pattern}' is read only for agents again.` : "Agents may edit the whole vault.");
  return true;
}
