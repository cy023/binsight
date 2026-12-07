const fs = require('fs');
const os = require('os');
const path = require('path');
const {parseBinsightSchema, parseLayoutProfile} = require('./registerParser');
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
 * Read, parse, and label a *.binsight.json schema file from disk.
 */
function loadSchemaFromFile(filePath) {
  const real = path.resolve(filePath);
  const text = fs.readFileSync(real, 'utf8');
  const schema = parseBinsightSchema(text, `file:${real}`, real);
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
 * Discover *.binsight.json and *.binsight-layout.json files in given root directories (up to depth 3)
 * plus shared user-level schema directories (BINSIGHT_SCHEMA_PATH & ~/.config/binsight/schemas).
 * Precedence: workspace/local directories > user global schema directories > built-in schemas.
 */
function discoverWorkspaceConfigs(searchDirs, options = {}) {
  const includeUserDirs = options.includeUserDirs !== false;
  const discoveredSchemas = [];
  const discoveredLayouts = [];
  const seenFiles = new Set();

  function collectFrom(dirs, sourceLabel) {
    walkWorkspaceFiles(dirs, 3, (real, fileName) => {
      if (real.startsWith(BUILTIN_SCHEMAS_DIR + path.sep) || seenFiles.has(real)) return;
      seenFiles.add(real);
      if (fileName.endsWith('.binsight.json')) {
        try {
          const schema = loadSchemaFromFile(real);
          schema.source = sourceLabel;
          discoveredSchemas.push(schema);
        } catch (_) {
          // Ignore malformed files during auto-discovery
        }
      } else if (fileName.endsWith('.binsight-layout.json')) {
        try {
          const text = fs.readFileSync(real, 'utf8');
          const layout = parseLayoutProfile(text);
          layout.filePath = real;
          layout.fileName = fileName;
          layout.source = sourceLabel;
          discoveredLayouts.push(layout);
        } catch (_) {
          // Ignore malformed layout files
        }
      }
    });
  }

  collectFrom(searchDirs, 'workspace');
  if (includeUserDirs) {
    collectFrom(getUserSchemaDirs(false), 'user');
  }

  return {discoveredSchemas, discoveredLayouts};
}

/**
 * Hydrate a layout file against a target binary file
 */
function hydrateLayoutFromFile(layoutFilePath, binFilePath, baselineFilePath = null, patchOverlay = null) {
  const layoutDir = path.dirname(layoutFilePath);
  const rawText = fs.readFileSync(layoutFilePath, 'utf8');
  const layout = parseLayoutProfile(rawText);
  const extraSchemas = [];
  const hydratedSegments = [];

  for (const seg of layout.segments) {
    let schemaId = seg.schemaRef;
    let byteSpan = 64;
    let schemaBaseAddr = 0;

    if (!schemaId.startsWith('builtin-')) {
      const candidatePath =
          path.isAbsolute(schemaId) ? path.resolve(schemaId) : path.resolve(layoutDir, schemaId.replace(/^file:/, ''));
      if (fs.existsSync(candidatePath)) {
        const sText = fs.readFileSync(candidatePath, 'utf8');
        const parsedSchema = parseBinsightSchema(sText, `file:${candidatePath}`, candidatePath);
        parsedSchema.name = `${parsedSchema.name} (${path.basename(candidatePath)})`;
        extraSchemas.push(parsedSchema);
        schemaId = parsedSchema.id;
        byteSpan = parsedSchema.byteSpan;
        schemaBaseAddr = parsedSchema.baseAddress || 0;
      }
    }

    const slice = readFileChunk(binFilePath, seg.startOffset, byteSpan, patchOverlay);
    const baseSlice = baselineFilePath ? readFileChunk(baselineFilePath, seg.startOffset, byteSpan) : null;

    hydratedSegments.push({
      label: seg.label,
      startOffset: seg.startOffset,
      hwBaseAddress: seg.hwBaseAddress !== null ? seg.hwBaseAddress : schemaBaseAddr,
      schemaId,
      endianness: seg.endianness || null,
      bytes: slice.bytes,
      baselineBytes: baseSlice ? baseSlice.bytes : null
    });
  }

  return {layout, extraSchemas, hydratedSegments};
}

/**
 * Smartly match a binary/hex file to a discovered Layout Profile or the most relevant Schema (across all 4 schema
 * modes)
 */
function matchBestConfigForFile(filePath, allSchemas, discoveredLayouts) {
  const stem = path.parse(filePath).name.toLowerCase();
  const tokens = stem.split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !/^scenario\d*$/.test(t));

  for (const layout of discoveredLayouts) {
    const layoutStem = layout.fileName.replace(/\.binsight-layout\.json$/i, '').toLowerCase();
    if (stem === layoutStem || stem.startsWith(layoutStem) || layoutStem.startsWith(stem)) {
      return {matchedLayout: layout, matchedSchema: null};
    }
  }

  let bestSchema = allSchemas[0];
  let bestScore = -1;

  for (const sch of allSchemas) {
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
    if (sch.filePath) score += 1;

    if (score > bestScore) {
      bestScore = score;
      bestSchema = sch;
    }
  }

  return {matchedLayout: null, matchedSchema: bestSchema};
}

module.exports = {
  walkWorkspaceFiles,
  loadSchemaFromFile,
  getUserSchemaDirs,
  discoverWorkspaceConfigs,
  hydrateLayoutFromFile,
  matchBestConfigForFile
};
