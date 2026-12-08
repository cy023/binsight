const fs = require('fs');
const os = require('os');
const path = require('path');
const {parseBinsightSchema} = require('./registerParser');
const {readFileChunk} = require('./binaryIo');

/**
 * Walk directories up to maxDepth, skipping dotfiles and node_modules,
 * invoking onFile(resolvedPath, entryName) once per unique file.
 */
function walkWorkspaceFiles(searchDirs, maxDepth, onFile) {
  const visitedFiles = new Set();

  function walk(dir, depth) {
    if (depth > maxDepth || !dir || !fs.existsSync(dir)) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, {withFileTypes: true});
    } catch (_) {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const real = path.resolve(fullPath);
        if (visitedFiles.has(real)) continue;
        visitedFiles.add(real);
        onFile(real, entry.name);
      }
    }
  }

  for (const d of searchDirs || []) {
    walk(d, 0);
  }
}

/**
 * Read, validate, parse, and label a *.binsight.json schema file from disk.
 * Uses canonical raw.id when declared (falling back to file:<absPath>).
 */
function loadSchemaFromFile(filePath) {
  const real = path.resolve(filePath);
  const text = fs.readFileSync(real, 'utf8');
  const raw = JSON.parse(text);
  const canonicalId = (raw && typeof raw.id === 'string' && raw.id.trim()) ? raw.id.trim() : `file:${real}`;
  const schema = parseBinsightSchema(text, canonicalId, real);
  schema.name = `${schema.name} (${path.basename(real)})`;
  return schema;
}

const BUILTIN_SCHEMAS_DIR = path.resolve(__dirname, '..', '..', 'schemas');

/**
 * Resolve shared user-level schema directories (used by VS Code, CLI, and MCP):
 *   1. Directories in BINSIGHT_SCHEMA_PATH (delimited by ':' on POSIX, ';' on Windows)
 *   2. XDG config path: $XDG_CONFIG_HOME/binsight/schemas (or ~/.config/binsight/schemas; %APPDATA%\binsight\schemas on Windows)
 */
function getUserSchemaDirs(includeMissing = false) {
  const candidates = [];
  const envPath = process.env.BINSIGHT_SCHEMA_PATH || '';
  for (const part of envPath.split(path.delimiter)) {
    const trimmed = part.trim();
    if (trimmed) candidates.push(path.resolve(trimmed));
  }

  let defaultDir;
  if (process.env.XDG_CONFIG_HOME) {
    defaultDir = path.join(process.env.XDG_CONFIG_HOME, 'binsight', 'schemas');
  } else if (process.platform === 'win32' && process.env.APPDATA) {
    defaultDir = path.join(process.env.APPDATA, 'binsight', 'schemas');
  } else {
    defaultDir = path.join(os.homedir(), '.config', 'binsight', 'schemas');
  }
  candidates.push(path.resolve(defaultDir));

  const seen = new Set();
  const out = [];
  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (includeMissing || fs.existsSync(dir)) {
      out.push(dir);
    }
  }
  return out;
}

/**
 * Merge discovered schemas with built-in schemas using strict precedence:
 *   Workspace > User Global > Built-in.
 */
function mergeSchemasByPrecedence(discoveredSchemas, builtinSchemas) {
  const seenIds = new Set();
  const merged = [];
  for (const sch of discoveredSchemas || []) {
    if (!sch || seenIds.has(sch.id)) continue;
    seenIds.add(sch.id);
    merged.push(sch);
  }
  for (const sch of builtinSchemas || []) {
    if (!sch || seenIds.has(sch.id)) continue;
    seenIds.add(sch.id);
    merged.push({...sch, source: sch.source || 'builtin'});
  }
  return merged;
}

/**
 * Discover *.binsight.json files in given root directories (up to depth 3)
 * plus shared user-level schema directories (BINSIGHT_SCHEMA_PATH & ~/.config/binsight/schemas).
 * Precedence: workspace > user > built-in.
 * Invalid schemas are refused and reported in `loadErrors`; same-layer duplicate IDs report in `warnings`.
 */
function discoverWorkspaceConfigs(searchDirs, options = {}) {
  const includeUserDirs = options.includeUserDirs !== false;
  const discoveredSchemas = [];
  const loadErrors = [];
  const warnings = [];
  const seenFiles = new Set();
  const globalSeenIds = new Set();

  function collectFrom(dirs, sourceLabel) {
    const layerSeenIds = new Map();
    walkWorkspaceFiles(dirs, 3, (real, fileName) => {
      if (real.startsWith(BUILTIN_SCHEMAS_DIR + path.sep) || seenFiles.has(real)) return;
      seenFiles.add(real);
      if (!fileName.endsWith('.binsight.json')) return;
      try {
        const schema = loadSchemaFromFile(real);
        schema.source = sourceLabel;
        if (layerSeenIds.has(schema.id)) {
          warnings.push({
            code: 'DUPLICATE_SCHEMA_ID',
            severity: 'warn',
            filePath: real,
            fileName,
            source: sourceLabel,
            message: `Duplicate schema id "${schema.id}" in ${sourceLabel} layer (already loaded from ${path.basename(layerSeenIds.get(schema.id))}); skipping.`
          });
          return;
        }
        layerSeenIds.set(schema.id, real);
        if (globalSeenIds.has(schema.id)) return;
        globalSeenIds.add(schema.id);
        discoveredSchemas.push(schema);
        for (const w of schema.validationWarnings || []) {
          warnings.push({...w, filePath: real, fileName, source: sourceLabel});
        }
      } catch (err) {
        loadErrors.push({
          filePath: real,
          fileName,
          kind: 'schema',
          source: sourceLabel,
          message: err.message,
          errors: err.validation?.errors || [{code: 'PARSE_ERROR', severity: 'error', path: '$', key: '', message: err.message}]
        });
      }
    });
  }

  collectFrom(searchDirs, 'workspace');
  if (includeUserDirs) {
    collectFrom(getUserSchemaDirs(false), 'user');
  }

  return {discoveredSchemas, loadErrors, warnings};
}

function globMatches(fileName, pattern) {
  const escaped = String(pattern || '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i').test(fileName);
}

function matchesMagic(filePath, magic, headerCache) {
  if (!magic || !magic.hex) return false;
  const hex = magic.hex;
  if (hex.length % 2 !== 0) return false;
  const want = [];
  for (let i = 0; i < hex.length; i += 2) want.push(parseInt(hex.slice(i, i + 2), 16));
  const off = Math.max(0, Number(magic.offset) || 0);
  if (off + want.length <= headerCache.bytes.length) {
    for (let i = 0; i < want.length; i++) {
      if (headerCache.bytes[off + i] !== want[i]) return false;
    }
    return true;
  }
  try {
    const chunk = readFileChunk(filePath, off, want.length);
    if (chunk.bytes.length < want.length) return false;
    for (let i = 0; i < want.length; i++) {
      if (chunk.bytes[i] !== want[i]) return false;
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Smartly match a binary/hex file to the most relevant Schema.
 * Precedence:
 *   1. Explicit `match.magic` byte signature
 *   2. Explicit `match.filePatterns` glob
 *   3. Filename token heuristic (score > 0)
 * Returns `{matchedSchema: null}` when nothing matches so unknown files open in Hex Editor.
 */
function matchBestConfigForFile(filePath, allSchemas) {
  const baseName = path.basename(filePath);
  const stem = path.parse(filePath).name.toLowerCase();
  const tokens = stem.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);

  const hasAnyMagic = (allSchemas || []).some((s) => s.match?.magic?.hex);
  if (hasAnyMagic && fs.existsSync(filePath)) {
    let headerCache = {bytes: []};
    try {
      headerCache = readFileChunk(filePath, 0, 512);
    } catch (_) {
    }
    for (const sch of allSchemas || []) {
      if (sch.match?.magic && matchesMagic(filePath, sch.match.magic, headerCache)) {
        return {matchedSchema: sch};
      }
    }
  }

  for (const sch of allSchemas || []) {
    const pats = sch.match?.filePatterns;
    if (Array.isArray(pats) && pats.some((p) => globMatches(baseName, p))) {
      return {matchedSchema: sch};
    }
  }

  let bestSchema = null;
  let bestScore = 0;

  for (const sch of allSchemas || []) {
    const schemaName = String(sch.name || '').toLowerCase();
    const fileOrId = String(sch.filePath ? path.basename(sch.filePath) : sch.id || '').toLowerCase();
    const descText = `${sch.mode} ${sch.description || ''}`.toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (schemaName.includes(tok))
        score += 25;
      else if (fileOrId.includes(tok))
        score += 15;
      else if (descText.includes(tok))
        score += 2;
    }
    if (score > 0 && sch.filePath) score += 1;

    if (score > bestScore) {
      bestScore = score;
      bestSchema = sch;
    }
  }

  return {matchedSchema: bestSchema};
}

module.exports = {
  walkWorkspaceFiles,
  loadSchemaFromFile,
  getUserSchemaDirs,
  mergeSchemasByPrecedence,
  discoverWorkspaceConfigs,
  matchBestConfigForFile
};
