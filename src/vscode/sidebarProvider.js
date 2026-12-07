const vscode = require('vscode');
const path = require('path');
const {walkWorkspaceFiles, getUserSchemaDirs} = require('../core/analyzer');

class BinsightSidebarProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this._cache = null;
  }

  refresh() {
    this._cache = null;
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element) {
    return element;
  }

  getChildren(element) {
    const workspaceDirs = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    if (!element) {
      this._cache = this._scanAllFiles(workspaceDirs);

      const openItem = new vscode.TreeItem('Open Binary / Hex File...', vscode.TreeItemCollapsibleState.None);
      openItem.iconPath = new vscode.ThemeIcon('folder-opened');
      openItem.command = {command: 'binsight.inspectFile', title: 'Inspect Binary / Hex File'};

      const pasteItem = new vscode.TreeItem('Inspect Pasted Hex / Text...', vscode.TreeItemCollapsibleState.None);
      pasteItem.iconPath = new vscode.ThemeIcon('clippy');
      pasteItem.command = {command: 'binsight.inspectPastedHex', title: 'Inspect Pasted Hex / Text'};

      const newSchemaItem = new vscode.TreeItem('Create User Schema Template...', vscode.TreeItemCollapsibleState.None);
      newSchemaItem.iconPath = new vscode.ThemeIcon('new-file');
      newSchemaItem.command = {command: 'binsight.createUserSchema', title: 'Create User Schema Template'};

      const binsGroup = new vscode.TreeItem(
          `Binary / Hex Files (${this._cache.bins.length})`, vscode.TreeItemCollapsibleState.Expanded);
      binsGroup.contextValue = 'bins';

      const schemasGroup = new vscode.TreeItem(
          `Workspace Schemas (${this._cache.schemas.length})`, vscode.TreeItemCollapsibleState.Expanded);
      schemasGroup.contextValue = 'schemas';

      const userSchemasGroup = new vscode.TreeItem(
          `User Global Schemas (${this._cache.userSchemas.length})`, vscode.TreeItemCollapsibleState.Collapsed);
      userSchemasGroup.contextValue = 'userSchemas';
      userSchemasGroup.tooltip = getUserSchemaDirs(true).join('\n');

      const layoutsGroup = new vscode.TreeItem(
          `Layout Profiles (${this._cache.layouts.length})`, vscode.TreeItemCollapsibleState.Collapsed);
      layoutsGroup.contextValue = 'layouts';

      return [openItem, pasteItem, newSchemaItem, binsGroup, schemasGroup, userSchemasGroup, layoutsGroup];
    }

    if (!this._cache) {
      this._cache = this._scanAllFiles(workspaceDirs);
    }
    const files = this._cache[element.contextValue] || [];
    if (element.contextValue === 'userSchemas' && files.length === 0) {
      const hint = new vscode.TreeItem('Open User Schemas Folder...', vscode.TreeItemCollapsibleState.None);
      hint.iconPath = new vscode.ThemeIcon('folder');
      hint.command = {command: 'binsight.openUserSchemasFolder', title: 'Open User Schemas Folder'};
      return [hint];
    }

    return files.map((fPath) => {
      const name = path.basename(fPath);
      const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
      item.tooltip = fPath;
      item.description = element.contextValue === 'userSchemas' ?
          path.dirname(fPath) :
          path.relative(workspaceDirs[0] || path.dirname(fPath), path.dirname(fPath));
      if (element.contextValue === 'bins') {
        item.iconPath = new vscode.ThemeIcon('file-binary');
        item.command = {
          command: 'binsight.inspectFile',
          title: 'Inspect with Binsight',
          arguments: [vscode.Uri.file(fPath)]
        };
      } else {
        item.iconPath = new vscode.ThemeIcon('json');
        item.command = {command: 'vscode.open', title: 'Open JSON', arguments: [vscode.Uri.file(fPath)]};
      }
      return item;
    });
  }

  _scanAllFiles(roots) {
    const out = {bins: [], schemas: [], userSchemas: [], layouts: []};
    walkWorkspaceFiles(roots, 3, (real, fileName) => {
      const lower = fileName.toLowerCase();
      if (lower.endsWith('.bin') || lower.endsWith('.raw') || lower.endsWith('.dat') || lower.endsWith('.hex')) {
        out.bins.push(real);
      } else if (lower.endsWith('.binsight.json')) {
        out.schemas.push(real);
      } else if (lower.endsWith('.binsight-layout.json')) {
        out.layouts.push(real);
      }
    });
    const userDirs = getUserSchemaDirs(false);
    walkWorkspaceFiles(userDirs, 3, (real, fileName) => {
      const lower = fileName.toLowerCase();
      if (lower.endsWith('.binsight.json') || lower.endsWith('.binsight-layout.json')) {
        out.userSchemas.push(real);
      }
    });
    out.bins.sort();
    out.schemas.sort();
    out.userSchemas.sort();
    out.layouts.sort();
    return out;
  }
}

module.exports = {BinsightSidebarProvider};
