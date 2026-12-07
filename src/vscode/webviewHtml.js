const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

function escapeHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getNonce() {
  let text = '';
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += possible.charAt(Math.floor(Math.random() * possible.length));
  }
  return text;
}

const STYLE_FILES = [
  'styles/base.css',
  'styles/registers.css',
  'styles/modes.css',
  'styles/hex.css',
  'styles/trace-protocol.css',
  'styles/components.css'
];

const SCRIPT_FILES = [
  {root: 'core', rel: 'codec.js'},
  {root: 'media', rel: 'core/protocolRenderer.js'},
  {root: 'media', rel: 'core/ui.js'},
  {root: 'media', rel: 'core.js'},
  {root: 'media', rel: 'modes/hex/codec.js'},
  {root: 'media', rel: 'modes/hex/state.js'},
  {root: 'media', rel: 'modes/hex/render.js'},
  {root: 'media', rel: 'modes/hex/actions.js'},
  {root: 'media', rel: 'modes/hex/events.js'},
  {root: 'media', rel: 'modes/hex/index.js'},
  {root: 'media', rel: 'modes/structView.js'},
  {root: 'media', rel: 'modes/recordTrace.js'},
  {root: 'media', rel: 'modes/protocol/state.js'},
  {root: 'media', rel: 'modes/protocol/render.js'},
  {root: 'media', rel: 'modes/protocol/index.js'},
  {root: 'media', rel: 'modes/registers/state.js'},
  {root: 'media', rel: 'modes/registers/render.js'},
  {root: 'media', rel: 'modes/registers/index.js'},
  {root: 'media', rel: 'main.js'}
];

/**
 * Generate Hardware Debugger HUD HTML for Webview
 */
function getWebviewHtml(context, webview, initialReport) {
  const mediaDir = path.join(context.extensionPath, 'media');
  const coreDir = path.join(context.extensionPath, 'src', 'core');
  const nonce = getNonce();

  const stylesHtml = STYLE_FILES
                         .map((rel) => {
                           const uri = webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, rel)));
                           return `<link rel="stylesheet" href="${uri}" />`;
                         })
                         .join('\n  ');

  const scriptsHtml = SCRIPT_FILES
                          .map((entry) => {
                            const baseDir = entry.root === 'core' ? coreDir : mediaDir;
                            const uri = webview.asWebviewUri(vscode.Uri.file(path.join(baseDir, entry.rel)));
                            return `<script nonce="${nonce}" src="${uri}"></script>`;
                          })
                          .join('\n  ');

  const compactReport = Array.isArray(initialReport?.schemas) ?
      {...initialReport, schemas: initialReport.schemas.map(({sourceText, ...rest}) => rest)} :
      initialReport;
  const serializedReport = JSON.stringify(compactReport).replace(/</g, '\\u003c');
  const template = fs.readFileSync(path.join(mediaDir, 'webview.html'), 'utf8');

  return template.replaceAll('{{CSP_SOURCE}}', webview.cspSource)
      .replaceAll('{{NONCE}}', nonce)
      .replaceAll('{{STYLES}}', stylesHtml)
      .replaceAll('{{TITLE_FILE_NAME}}', escapeHtml(initialReport.fileName))
      .replaceAll('{{FILE_PATH}}', escapeHtml(initialReport.filePath))
      .replaceAll('{{FILE_NAME}}', escapeHtml(initialReport.fileName))
      .replaceAll('{{FORMATTED_SIZE}}', escapeHtml(initialReport.formattedSize))
      .replaceAll('{{SERIALIZED_REPORT}}', serializedReport)
      .replaceAll('{{SCRIPTS}}', scriptsHtml);
}

module.exports = {getWebviewHtml, STYLE_FILES, SCRIPT_FILES};
