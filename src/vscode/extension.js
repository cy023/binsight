const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const {getUserSchemaDirs} = require('../core/analyzer');
const {BinsightSidebarProvider} = require('./sidebarProvider');
const {parsePastedInputToBuffer, writeTempBinary, setupBinsightWebview} = require('./webviewSession');
const {registerSchemaDiagnostics} = require('./schemaDiagnostics');

const MODE_LABELS = {
  'hex-editor': 'Hex',
  'struct-view': 'Struct',
  'record-trace': 'Trace',
  'protocol-analyze': 'Protocol',
  'registers': 'Registers'
};

const SCHEMA_TEMPLATES = {
  'struct-view': (name) => ({
    schemaVersion: '1.0',
    mode: 'struct-view',
    name,
    endianness: 'little',
    structSize: 32,
    fields: [
      {name: 'MAGIC', offset: '0x00', size: 4, type: 'ascii', description: 'Header signature'},
      {name: 'VERSION', offset: '0x04', size: 2, type: 'uint', description: 'Format version'},
      {name: 'FLAGS', offset: '0x06', size: 2, type: 'bin', description: 'Feature flags'}
    ]
  }),
  'registers': (name) => ({
    schemaVersion: '1.0',
    mode: 'registers',
    name,
    baseAddress: '0x40000000',
    endianness: 'little',
    registers: [{
      name: 'CTRL',
      offset: '0x00',
      size: 4,
      access: 'RW',
      resetValue: '0x00000000',
      fields: [
        {name: 'ENABLE', bits: '0', type: 'uint', description: 'Enable peripheral'},
        {name: 'STATUS', bits: '3:1', type: 'uint', description: 'Operational status'}
      ]
    }]
  }),
  'record-trace': (name) => ({
    schemaVersion: '1.0',
    mode: 'record-trace',
    name,
    endianness: 'little',
    entrySize: 64,
    blockSize: 0,
    discriminator: {offset: 0, size: 1, mask: '0xFF'},
    variants: {
      '0x01': {
        name: 'EVENT',
        fields: [
          {name: 'TYPE', offset: '0x00', size: 1, type: 'hex'},
          {name: 'TIMESTAMP', offset: '0x04', size: 4, type: 'uint'}
        ]
      }
    }
  }),
  'protocol-analyze': (name) => ({
    schemaVersion: '1.0',
    mode: 'protocol-analyze',
    name,
    endianness: 'big',
    wordWidth: 4,
    packetFraming: {headerSize: 16, dataSegLenOffset: 10},
    discriminator: {offset: 0, size: 1, mask: '0xFF'},
    variants: {
      '0x01': {
        name: 'COMMAND',
        rows: [{row: 0, fields: [{name: 'TYPE', bits: '31:24', type: 'hex'}, {name: 'TAG', bits: '7:0', type: 'hex'}]}]
      }
    }
  })
};

/**
 * Retrieve the URI of the currently active editor or custom tab (including binary tabs).
 */
function getActiveTabFileUri() {
  if (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri.scheme === 'file') {
    return vscode.window.activeTextEditor.document.uri;
  }
  try {
    const activeTab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
    if (activeTab && activeTab.input && activeTab.input.uri && activeTab.input.uri.scheme === 'file') {
      return activeTab.input.uri;
    }
  } catch (_) {
  }
  return null;
}

const CUSTOM_EDITOR_EXTS = new Set(['.bin', '.raw', '.dat', '.hex']);

function supportsCustomEditor(filePath) {
  return CUSTOM_EDITOR_EXTS.has(path.extname(String(filePath || '')).toLowerCase());
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  const panelStatuses = new Map();

  function getActiveBinsightEntry() {
    for (const info of panelStatuses.values()) {
      if (info.active) return info;
    }
    return null;
  }

  function refreshStatusBar() {
    const activeEntry = getActiveBinsightEntry();
    if (activeEntry) {
      const modeTag = MODE_LABELS[activeEntry.mode] || activeEntry.mode;
      statusBarItem.text = `$(symbol-struct) Binsight · ${modeTag}`;
      statusBarItem.tooltip = `Binsight (${activeEntry.fileName}) — Click for quick actions`;
    } else {
      statusBarItem.text = '$(symbol-struct) Binsight';
      statusBarItem.tooltip = 'Binsight — Open active file or quick menu';
    }
  }

  statusBarItem.command = 'binsight.statusBarAction';
  refreshStatusBar();
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  const sessionCallbacks = {
    onStatusChange(panel, info) {
      panelStatuses.set(panel, info);
      refreshStatusBar();
    },
    onDispose(panel) {
      panelStatuses.delete(panel);
      refreshStatusBar();
    }
  };

  async function openBinsightPanel(filePath, options = {}) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.isDirectory()) {
        vscode.window.showInformationMessage('Binsight: Selected item is a directory. Please select a file.');
        return;
      }
    } catch (err) {
      vscode.window.showErrorMessage(`Binsight failed to read file: ${err.message}`);
      return;
    }

    const fileName = options.displayName || path.basename(filePath);
    const title = options.panelTitle || `Binsight: ${fileName}`;
    const panel = vscode.window.createWebviewPanel('binsightInspector', title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.file(path.join(context.extensionPath, 'media')),
        vscode.Uri.file(path.join(context.extensionPath, 'src', 'core'))
      ]
    });

    await setupBinsightWebview(context, panel, filePath, options, sessionCallbacks);
  }

  /**
   * Unified opener for local files: uses the native Custom Editor for supported extensions
   * (avoiding duplicate tabs), falling back to a standalone WebviewPanel for arbitrary extensions.
   */
  async function openFileInBinsight(uri) {
    if (!uri || uri.scheme !== 'file') {
      vscode.window.showWarningMessage('Binsight: Please select a local file to inspect.');
      return;
    }
    if (supportsCustomEditor(uri.fsPath)) {
      await vscode.commands.executeCommand('vscode.openWith', uri, 'binsight.binaryPreview');
      return;
    }
    await openBinsightPanel(uri.fsPath);
  }

  // 1. CustomReadonlyEditorProvider for *.bin / *.raw / *.dat / *.hex
  const customEditorProvider = {
    openCustomDocument(uri) {
      return {uri, dispose() {}};
    },
    async resolveCustomEditor(document, webviewPanel) {
      await setupBinsightWebview(context, webviewPanel, document.uri.fsPath, {}, sessionCallbacks);
    }
  };
  context.subscriptions.push(vscode.window.registerCustomEditorProvider(
      'binsight.binaryPreview', customEditorProvider,
      {webviewOptions: {retainContextWhenHidden: true}, supportsMultipleEditorsPerDocument: false}));

  // 2. Sidebar TreeDataProvider (Workspace + User Global Schemas)
  const sidebarProvider = new BinsightSidebarProvider();
  context.subscriptions.push(
      vscode.window.registerTreeDataProvider('binsight.sidebarView', sidebarProvider),
      vscode.commands.registerCommand('binsight.refreshSidebar', () => sidebarProvider.refresh()));

  // 3. Commands
  const inspectFileCmd = vscode.commands.registerCommand('binsight.inspectFile', async (uri) => {
    let targetUri = uri;
    if (!targetUri) {
      const picked = await vscode.window.showOpenDialog(
          {canSelectMany: false, canSelectFolders: false, openLabel: 'Open with Binsight'});
      if (!picked || picked.length === 0) return;
      targetUri = picked[0];
    }
    await openFileInBinsight(targetUri);
  });

  const inspectActiveCmd = vscode.commands.registerCommand('binsight.inspectActiveFile', async () => {
    const activeUri = getActiveTabFileUri();
    if (activeUri && activeUri.scheme === 'file') {
      await openFileInBinsight(activeUri);
      return;
    }
    await vscode.commands.executeCommand('binsight.inspectFile');
  });

  const statusBarActionCmd = vscode.commands.registerCommand('binsight.statusBarAction', async () => {
    const activeEntry = getActiveBinsightEntry();
    const activeUri = getActiveTabFileUri();
    if (!activeEntry && activeUri && activeUri.scheme === 'file') {
      await openFileInBinsight(activeUri);
      return;
    }
    const items = [];
    if (activeEntry && activeUri) {
      items.push({label: '$(file-code) Reopen as Text', description: 'Switch current file to text editor', cmd: 'binsight.reopenAsText'});
    }
    items.push(
        {label: '$(folder-opened) Open File...', description: 'Select a binary or hex file', cmd: 'binsight.inspectFile'},
        {label: '$(clippy) Paste Hex / Text', description: 'Inspect pasted bytes or text scratchpad', cmd: 'binsight.inspectPastedHex'},
        {label: '$(new-file) New Schema...', description: 'Create a user schema template', cmd: 'binsight.createUserSchema'},
        {label: '$(folder) Open Schemas Folder', description: 'Reveal ~/.config/binsight/schemas', cmd: 'binsight.openUserSchemasFolder'});
    const picked = await vscode.window.showQuickPick(items, {placeHolder: 'Binsight Quick Actions'});
    if (picked) await vscode.commands.executeCommand(picked.cmd);
  });

  const reopenAsTextCmd = vscode.commands.registerCommand('binsight.reopenAsText', async () => {
    const activeUri = getActiveTabFileUri();
    if (!activeUri) {
      vscode.window.showInformationMessage('Binsight: No active file to reopen as text.');
      return;
    }
    await vscode.commands.executeCommand('vscode.openWith', activeUri, 'default');
  });

  const inspectPastedHexCmd = vscode.commands.registerCommand('binsight.inspectPastedHex', async () => {
    let clipboardPrefill = '';
    try {
      const clip = await vscode.env.clipboard.readText();
      if (clip && clip.length <= 65536 && /[0-9a-fA-F]{2}/.test(clip)) {
        clipboardPrefill = clip.trim();
      }
    } catch (_) {
    }
    const tempPath = writeTempBinary('binsight-pasted', Buffer.alloc(0));
    await openBinsightPanel(tempPath, {
      isScratchpad: true,
      displayName: 'Scratchpad (Unsaved)',
      panelTitle: 'Binsight: Scratchpad',
      autoOpenPasteModal: true,
      pastePrefill: clipboardPrefill
    });
  });

  const createUserSchemaCmd = vscode.commands.registerCommand('binsight.createUserSchema', async () => {
    const pickedMode = await vscode.window.showQuickPick(
        [
          {label: 'struct-view', prefix: 'struct', description: 'Fixed-size binary header or struct'},
          {label: 'registers', prefix: 'reg', description: 'Hardware register map with bitfields'},
          {label: 'record-trace', prefix: 'trace', description: 'Paged repeating trace or ring buffer'},
          {label: 'protocol-analyze', prefix: 'protocol', description: 'Variable-length protocol packet stream'}
        ],
        {placeHolder: 'Choose schema mode for new user template'});
    if (!pickedMode) return;

    const rawName = await vscode.window.showInputBox({
      prompt: 'Enter schema slug (e.g. my-soc-pmic)',
      placeHolder: 'my-device',
      validateInput: (v) => (/^[a-zA-Z0-9_-]+$/.test(String(v || '').trim()) ? null : 'Use letters, digits, - or _')
    });
    if (!rawName) return;

    const slug = rawName.trim().toLowerCase();
    const userDir = getUserSchemaDirs(true)[0];
    fs.mkdirSync(userDir, {recursive: true});
    const filePath = path.join(userDir, `${pickedMode.prefix}-${slug}.binsight.json`);
    if (!fs.existsSync(filePath)) {
      const schemaObj = SCHEMA_TEMPLATES[pickedMode.label](slug.toUpperCase().replace(/-/g, '_'));
      fs.writeFileSync(filePath, JSON.stringify(schemaObj, null, 2) + '\n', 'utf8');
    }
    sidebarProvider.refresh();
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    await vscode.window.showTextDocument(doc);
  });

  const openUserSchemasFolderCmd = vscode.commands.registerCommand('binsight.openUserSchemasFolder', async () => {
    const userDir = getUserSchemaDirs(true)[0];
    fs.mkdirSync(userDir, {recursive: true});
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(userDir));
  });

  registerSchemaDiagnostics(context, () => sidebarProvider.refresh());

  context.subscriptions.push(
      inspectFileCmd, inspectActiveCmd, statusBarActionCmd, reopenAsTextCmd, inspectPastedHexCmd, createUserSchemaCmd,
      openUserSchemasFolderCmd);
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
  SCHEMA_TEMPLATES
};
