const vscode = require('vscode');
const {validateBinsightSchema} = require('../core/schemaValidator');

function isBinsightSchemaFile(fileName) {
  return String(fileName || '').toLowerCase().endsWith('.binsight.json');
}

function findIssueLine(lines, issue) {
  const key = issue.key ? String(issue.key).trim() : '';
  if (key) {
    const quotedKey = `"${key}"`;
    for (let i = 0; i < lines.length; i++) {
      const col = lines[i].indexOf(quotedKey);
      if (col >= 0) return {line: i, startCol: col, endCol: col + quotedKey.length};
    }
    for (let i = 0; i < lines.length; i++) {
      const col = lines[i].indexOf(key);
      if (col >= 0) return {line: i, startCol: col, endCol: col + key.length};
    }
  }
  const seg = String(issue.path || '').split('.').pop()?.replace(/\[\d+\]$/, '') || '';
  if (seg && seg !== '$') {
    const quoted = `"${seg}"`;
    for (let i = 0; i < lines.length; i++) {
      const col = lines[i].indexOf(quoted);
      if (col >= 0) return {line: i, startCol: col, endCol: col + quoted.length};
    }
  }
  return {line: 0, startCol: 0, endCol: Math.max(1, (lines[0] || '').length)};
}

function validateDocumentText(fileName, text) {
  const lines = String(text || '').split(/\r?\n/);
  const items = [];

  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    let line = 0;
    const posMatch = String(err.message || '').match(/position\s+(\d+)/i);
    if (posMatch) {
      const offset = parseInt(posMatch[1], 10);
      line = String(text || '').slice(0, offset).split(/\r?\n/).length - 1;
    }
    items.push({
      line: Math.max(0, Math.min(line, lines.length - 1)),
      startCol: 0,
      endCol: Math.max(1, (lines[line] || '').length),
      severity: 'error',
      code: 'JSON_SYNTAX_ERROR',
      message: err.message
    });
    return items;
  }

  const res = validateBinsightSchema(raw);
  for (const issue of [...res.errors, ...res.warnings]) {
    const loc = findIssueLine(lines, issue);
    items.push({
      ...loc,
      severity: issue.severity,
      code: issue.code,
      message: `[${issue.code}] ${issue.message}`
    });
  }
  return items;
}

function registerSchemaDiagnostics(context, onSchemaSaved = null) {
  if (!vscode.languages?.createDiagnosticCollection) return null;
  const collection = vscode.languages.createDiagnosticCollection('binsight');

  const runForDoc = (doc) => {
    if (!doc || doc.uri?.scheme !== 'file' || !isBinsightSchemaFile(doc.fileName)) return;
    const issues = validateDocumentText(doc.fileName, doc.getText());
    const diags = issues.map((it) => {
      const range = new vscode.Range(it.line, it.startCol, it.line, it.endCol);
      const sev = it.severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
      const d = new vscode.Diagnostic(range, it.message, sev);
      d.source = 'Binsight';
      d.code = it.code;
      return d;
    });
    collection.set(doc.uri, diags);
  };

  for (const doc of vscode.workspace.textDocuments || []) {
    runForDoc(doc);
  }

  const openSub = vscode.workspace.onDidOpenTextDocument?.(runForDoc);
  const saveSub = vscode.workspace.onDidSaveTextDocument?.((doc) => {
    runForDoc(doc);
    if (isBinsightSchemaFile(doc?.fileName) && typeof onSchemaSaved === 'function') {
      onSchemaSaved(doc);
    }
  });
  const closeSub = vscode.workspace.onDidCloseTextDocument?.((doc) => {
    if (doc?.uri && isBinsightSchemaFile(doc.fileName)) {
      collection.delete(doc.uri);
    }
  });

  context.subscriptions.push(collection);
  if (openSub) context.subscriptions.push(openSub);
  if (saveSub) context.subscriptions.push(saveSub);
  if (closeSub) context.subscriptions.push(closeSub);
  return collection;
}

module.exports = {
  validateDocumentText,
  registerSchemaDiagnostics
};
