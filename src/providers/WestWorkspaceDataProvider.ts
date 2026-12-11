import * as vscode from 'vscode';
import * as path from 'path';
import { WestWorkspace } from '../models/WestWorkspace';
import {
  getEffectiveWorkspaceApplicationEntry,
  readWorkspaceApplicationEntries,
  resolveWorkspaceApplicationPath,
} from '../utils/zephyr/workspaceApplications';
import { getKnownWestWorkspacePathsNotOpen } from '../utils/zephyr/knownWestWorkspaces';

type WestWorkspaceProviderItem =
  | WestWorkspaceTreeItem
  | WestWorkspaceNotOpenTreeItem
  | WestWorkspaceApplicationsTreeItem
  | WestWorkspaceApplicationTreeItem
  | WestWorkspaceRootConfigurationsTreeItem
  | WestWorkspaceEnvTreeItem
  | WestWorkspaceEnvValueTreeItem;

export class WestWorkspaceDataProvider implements vscode.TreeDataProvider<WestWorkspaceProviderItem> {
  private _onDidChangeTreeData: vscode.EventEmitter<WestWorkspaceProviderItem | undefined | void> = new vscode.EventEmitter<WestWorkspaceProviderItem | undefined | void>();
  readonly onDidChangeTreeData: vscode.Event<WestWorkspaceProviderItem | undefined | void> = this._onDidChangeTreeData.event;

  getTreeItem(element: WestWorkspaceProviderItem): vscode.TreeItem | Thenable<vscode.TreeItem> {
    return element;
  }

  getChildren(element?: WestWorkspaceProviderItem | undefined): vscode.ProviderResult<WestWorkspaceProviderItem[]> {
    if(element === undefined) {
      const items: WestWorkspaceProviderItem[] = [];
      for(let workspaceFolder of vscode.workspace.workspaceFolders ?? []) {
        if(WestWorkspace.isWestWorkspaceFolder(workspaceFolder)) {
          const westWorkspace = new WestWorkspace(workspaceFolder.name, workspaceFolder.uri);
          const item = new WestWorkspaceTreeItem(westWorkspace, vscode.TreeItemCollapsibleState.Collapsed);
          items.push(item);
        }
      }
      // Known on this machine but not open here: listed so they are not lost,
      // opened when the user adds them to the window.
      for (const workspacePath of getKnownWestWorkspacePathsNotOpen()) {
        items.push(new WestWorkspaceNotOpenTreeItem(workspacePath, WestWorkspace.isWestWorkspacePath(workspacePath)));
      }
      return Promise.resolve(items);
    }

    if(element instanceof WestWorkspaceTreeItem) {
      const items: WestWorkspaceProviderItem[] = [];
      const applications = getWorkspaceApplicationTreeItems(element.westWorkspace);
      if (applications.length > 0) {
        items.push(new WestWorkspaceApplicationsTreeItem(element.westWorkspace, applications.length));
      }
      items.push(new WestWorkspaceRootConfigurationsTreeItem(
        element.westWorkspace,
        applications.length === 0
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
      ));
      return Promise.resolve(items);
    }

    if(element instanceof WestWorkspaceApplicationsTreeItem) {
      return Promise.resolve(getWorkspaceApplicationTreeItems(element.westWorkspace));
    }

    if(element instanceof WestWorkspaceRootConfigurationsTreeItem) {
      return Promise.resolve(getWorkspaceRootConfigurationTreeItems(element.westWorkspace));
    }

    if(element instanceof WestWorkspaceEnvTreeItem) {
      // Get Zephyr environment variables
      const items: WestWorkspaceEnvValueTreeItem[] = [];
      let values = element.westWorkspace.envVars[element.envKey];
      if(values) {
        for(let value of values) {
          const envValueItem = new WestWorkspaceEnvValueTreeItem(element.westWorkspace, element.envKey, value);
          items.push(envValueItem);
        }
      }

      return Promise.resolve(items);
    }

    return Promise.resolve([]);
  }


  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

}

function getWorkspaceRootConfigurationTreeItems(westWorkspace: WestWorkspace): WestWorkspaceEnvTreeItem[] {
  return WestWorkspace.envVarKeys.map(key => new WestWorkspaceEnvTreeItem(westWorkspace, key));
}

function getWorkspaceApplicationTreeItems(westWorkspace: WestWorkspace): WestWorkspaceApplicationTreeItem[] {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(westWorkspace.rootUri);
  if (!workspaceFolder) {
    return [];
  }

  const items: WestWorkspaceApplicationTreeItem[] = [];
  const entries = readWorkspaceApplicationEntries(workspaceFolder);
  // Only mark a row as "selected" when there are several apps to choose
  // from - when there's just one, the tick is noise since selection is
  // implicit and unchangeable.
  const showSelection = entries.length > 1;
  const effectiveEntry = showSelection ? getEffectiveWorkspaceApplicationEntry(workspaceFolder) : undefined;
  const effectivePath = effectiveEntry
    ? resolveWorkspaceApplicationPath(effectiveEntry, workspaceFolder)
    : undefined;
  const normalizedSelectedPath = effectivePath ? path.normalize(effectivePath) : undefined;

  for (const entry of entries) {
    const appPath = resolveWorkspaceApplicationPath(entry, workspaceFolder);
    if (appPath) {
      const isSelected = !!normalizedSelectedPath && path.normalize(appPath) === normalizedSelectedPath;
      items.push(new WestWorkspaceApplicationTreeItem(westWorkspace, appPath, isSelected));
    }
  }

  return items;
}

export class WestWorkspaceApplicationsTreeItem extends vscode.TreeItem {
  constructor(
    public readonly westWorkspace: WestWorkspace,
    public readonly applicationCount: number,
  ) {
    super('Applications', vscode.TreeItemCollapsibleState.Expanded);
    this.description = `[${applicationCount}]`;
    this.tooltip = 'West workspace applications';
    this.iconPath = new vscode.ThemeIcon('folder');
  }

  contextValue = 'west-workspace-applications';
}

export class WestWorkspaceRootConfigurationsTreeItem extends vscode.TreeItem {
  constructor(
    public readonly westWorkspace: WestWorkspace,
    public readonly collapsibleState: vscode.TreeItemCollapsibleState,
  ) {
    super('Configurations', collapsibleState);
    this.tooltip = 'West workspace root configurations';
    this.iconPath = new vscode.ThemeIcon('variable');
  }

  contextValue = 'west-workspace-root-configurations';
}

export class WestWorkspaceApplicationTreeItem extends vscode.TreeItem {
  constructor(
    public readonly westWorkspace: WestWorkspace,
    public readonly appRootPath: string,
    public readonly isSelected: boolean = false,
  ) {
    // VS Code renders rows as: chevron, icon, label, description. The chevron
    // is controlled by collapsibleState, so selected apps keep the folder glyph
    // and use a text marker in the label.
    const baseLabel = path.basename(appRootPath);
    super(isSelected ? `\u2713 ${baseLabel}` : baseLabel, vscode.TreeItemCollapsibleState.None);
    this.description = path.relative(westWorkspace.rootUri.fsPath, appRootPath).replace(/\\/g, '/');
    this.tooltip = isSelected ? `${appRootPath}\n[selected]` : appRootPath;
    this.iconPath = new vscode.ThemeIcon('folder');
  }

  contextValue = 'west-workspace-application';
}

export class WestWorkspaceTreeItem extends vscode.TreeItem {
  constructor(
    public readonly westWorkspace: WestWorkspace,
    public readonly collapsibleState: vscode.TreeItemCollapsibleState,
  ) {
    super(`${westWorkspace.name}`, collapsibleState);

    this.tooltip = `${this.westWorkspace.rootUri.fsPath}`;
    this.description = `[${this.westWorkspace.version}]`;
    // Suffix the context value so menu items can be gated: `-hasvenv` when a
    // dedicated venv is set (for "Remove venv"), and `-blobs` when the Zephyr
    // version supports `west blobs` (>= 3.2), which shows the Blobs submenu.
    let contextValue = westWorkspace.venvPath ? 'west-workspace-hasvenv' : 'west-workspace';
    if (westWorkspace.supportsBlobs) {
      contextValue += '-blobs';
    }
    this.contextValue = contextValue;
  }

  //iconPath = new vscode.ThemeIcon('symbol-misc');
  iconPath = {
    light: path.join(__filename, '..', '..', 'res', 'icons','zephyr.svg'),
    dark: path.join(__filename, '..', '..', 'res', 'icons','zephyr.svg')
  };
}

/**
 * A west workspace known on this machine (setting listWestWorkspaces) that is
 * not open in this window. Its settings are only read once it is open, so the
 * row offers to add it to the window, or to forget it.
 */
export class WestWorkspaceNotOpenTreeItem extends vscode.TreeItem {
  constructor(
    public readonly workspacePath: string,
    public readonly exists: boolean,
  ) {
    super(path.basename(workspacePath), vscode.TreeItemCollapsibleState.None);
    this.description = exists ? 'not in this window' : 'not found';
    this.tooltip = exists
      ? `${workspacePath}\nKnown west workspace, not open in this window. Add it to the window to use it.`
      : `${workspacePath}\nThis west workspace is no longer found on disk.`;
    this.iconPath = new vscode.ThemeIcon(exists ? 'folder' : 'warning');
    this.contextValue = exists ? 'west-workspace-not-open' : 'west-workspace-missing';
  }
}

export class WestWorkspaceEnvTreeItem extends vscode.TreeItem {
  constructor(
    public readonly westWorkspace: WestWorkspace,
    public readonly envKey: string
  ) {
    // Match the application tree's behaviour: drop the chevron on empty
    // env-var rows (BOARD_ROOT, DTS_ROOT, ...) so they don't pretend to
    // have children when there's nothing to expand into.
    const isEmpty = westWorkspace.envVars[envKey].length === 0;
    super(envKey, isEmpty ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed);
    this.description = isEmpty ? '[not set]' : '';
    this.tooltip = envKey;
  }
  iconPath = new vscode.ThemeIcon('variable');
  contextValue = 'west-workspace-env';
}

export class WestWorkspaceEnvValueTreeItem extends vscode.TreeItem {
  constructor(
    public readonly westWorkspace: WestWorkspace,
    public readonly envKey: string,
    public readonly envValue: string
  ) {
    super(envValue, vscode.TreeItemCollapsibleState.None);
  }
  contextValue = 'west-workspace-env-value';
}
