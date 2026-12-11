import * as path from 'path';
import * as vscode from 'vscode';
import {
  ZEPHYR_PROJECT_WEST_WORKSPACE_SETTING_KEY,
  ZEPHYR_WORKBENCH_LIST_WEST_WORKSPACES_SETTING_KEY,
  ZEPHYR_WORKBENCH_SETTING_SECTION_KEY,
} from '../../constants';
import { WestWorkspace } from '../../models/WestWorkspace';
import { getConfiguredWorkbenchPath } from '../execUtils';
import { getWestWorkspaces } from '../utils';

/*
 * The west workspaces this machine knows, kept in the user setting
 * `zephyr-workbench.listWestWorkspaces`.
 *
 * Without it, the only place that remembers a west workspace is the window it
 * was added to: open an application folder on its own and its west workspace is
 * gone from the views. Every window lists the known ones, and adds one back
 * when the user picks it.
 */

function comparablePath(value: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(value);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** `known` followed by the paths of `added` it does not hold yet, in order, without duplicates. */
export function mergeWestWorkspacePaths(
  known: readonly string[],
  added: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const value of [...known, ...added]) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      continue;
    }
    const key = comparablePath(value.trim(), platform);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(path.resolve(value.trim()));
    }
  }
  return merged;
}

/** The paths of `known` that are not in `open`. */
export function westWorkspacePathsNotIn(
  known: readonly string[],
  open: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const openKeys = new Set(open.map(value => comparablePath(value, platform)));
  return mergeWestWorkspacePaths(known, [], platform).filter(value => !openKeys.has(comparablePath(value, platform)));
}

/** `known` without `removed`. */
export function withoutWestWorkspacePath(
  known: readonly string[],
  removed: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const removedKey = comparablePath(removed, platform);
  return mergeWestWorkspacePaths(known, [], platform).filter(value => comparablePath(value, platform) !== removedKey);
}

function readKnownWestWorkspacePaths(): string[] {
  const stored = vscode.workspace
    .getConfiguration(ZEPHYR_WORKBENCH_SETTING_SECTION_KEY)
    .get<unknown>(ZEPHYR_WORKBENCH_LIST_WEST_WORKSPACES_SETTING_KEY);
  return Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string') : [];
}

async function writeKnownWestWorkspacePaths(paths: string[]): Promise<void> {
  await vscode.workspace
    .getConfiguration(ZEPHYR_WORKBENCH_SETTING_SECTION_KEY)
    .update(ZEPHYR_WORKBENCH_LIST_WEST_WORKSPACES_SETTING_KEY, paths, vscode.ConfigurationTarget.Global);
}

/**
 * The west workspaces this window uses: the ones open as folders, and the ones
 * the open freestanding applications are linked to.
 */
function getWestWorkspacePathsInUse(): string[] {
  const linked = (vscode.workspace.workspaceFolders ?? [])
    .map(folder => getConfiguredWorkbenchPath(ZEPHYR_PROJECT_WEST_WORKSPACE_SETTING_KEY, folder))
    .filter((value): value is string => !!value && WestWorkspace.isWestWorkspacePath(value));
  return mergeWestWorkspacePaths(getWestWorkspaces().map(workspace => workspace.rootUri.fsPath), linked);
}

/** Add the west workspaces this window uses to the known ones. The setting is written only when it changes. */
export async function rememberWestWorkspacesInUse(): Promise<void> {
  const known = readKnownWestWorkspacePaths();
  const merged = mergeWestWorkspacePaths(known, getWestWorkspacePathsInUse());
  if (merged.length !== known.length) {
    await writeKnownWestWorkspacePaths(merged);
  }
}

/** The known west workspaces that are not open in this window. */
export function getKnownWestWorkspacePathsNotOpen(): string[] {
  return westWorkspacePathsNotIn(
    readKnownWestWorkspacePaths(),
    getWestWorkspaces().map(workspace => workspace.rootUri.fsPath),
  );
}

/** Remove a west workspace from the known ones. Its folder is not touched. */
export async function forgetWestWorkspace(workspacePath: string): Promise<void> {
  const known = readKnownWestWorkspacePaths();
  const kept = withoutWestWorkspacePath(known, workspacePath);
  if (kept.length !== known.length) {
    await writeKnownWestWorkspacePaths(kept);
  }
}
