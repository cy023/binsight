#!/usr/bin/env node
const actions = require('./actions');
const {startStdioServer} = require('./mcpServer');
const pkg = require('../../package.json');

const KNOWN_SUBCOMMANDS = new Set(['diagnose', 'read', 'search', 'trace', 'protocol', 'context', 'diff', 'schemas', 'mcp']);

const USAGE = `Binsight CLI & MCP Server v${pkg.version || '0.1.0'}

Usage:
  binsight diagnose <file> [--baseline <file>] [--max-anomalies <N>] [--flow] [--pretty]
  binsight read <file> [--offset <N|0x...>] [--length <N>] [--pretty]
  binsight search <file> <query> [--mode <hex|text|text-nocase|uint32le|uint32be|float32le>] [--offset <N|0x...>] [--all] [--prev] [--pretty]
  binsight trace <file> --schema <id|path> [--page <N>] [--page-size <N>] [--anomalies] [--analyze] [--type <val>] [--block <N>] [--hide-empty] [--include-raw] [--pretty]
  binsight protocol <file> --schema <id|path> [--anomalies] [--correlate] [--type <val>] [--limit <N>] [--include-raw] [--pretty]
  binsight context <file> [--schema <id|path>] [--index <N> | --offset <N|0x...>] [--before <N>] [--after <N>] [--include-raw] [--pretty]
  binsight diff <target> <baseline> [--max-regions <N>] [--pretty]
  binsight schemas [--workspace <dir>] [--show-dirs] [--verbose] [--pretty]
  binsight schemas validate [path...] [--strict] [--workspace <dir>] [--pretty]
  binsight mcp                     Start stdio JSON-RPC MCP server

Shorthand:
  binsight <file> [diagnose flags] Equivalent to "binsight diagnose <file> ..."

User Schema Paths (shared across VS Code, CLI & MCP):
  - BINSIGHT_SCHEMA_PATH           Extra schema directories (delimited by ':' on POSIX, ';' on Windows)
  - ~/.config/binsight/schemas/    Default XDG user schema directory (%APPDATA%\\binsight\\schemas on Windows)
`;

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq > 0) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (tok === '-h') {
      flags.help = true;
    } else if (tok === '-v') {
      flags.version = true;
    } else {
      positionals.push(tok);
    }
  }
  return {positionals, flags};
}

async function executeCliCommand(argv) {
  if (!argv || argv.length === 0) {
    return {type: 'text', output: USAGE};
  }

  const first = argv[0];
  if (first === '--help' || first === '-h') {
    return {type: 'text', output: USAGE};
  }
  if (first === '--version' || first === '-v') {
    return {type: 'text', output: `${pkg.version || '0.1.0'}\n`};
  }

  let cmd = first;
  let rest = argv.slice(1);
  if (!KNOWN_SUBCOMMANDS.has(cmd)) {
    if (cmd.startsWith('-')) {
      throw new Error(`Unknown option or command: ${cmd}`);
    }
    // Backwards-compatible shorthand: binsight <file> [--baseline ...] [--pretty]
    cmd = 'diagnose';
    rest = argv;
  }

  if (cmd === 'mcp') {
    if (rest.includes('--help') || rest.includes('-h')) {
      return {type: 'text', output: 'Usage: binsight mcp\nStarts the stdio JSON-RPC MCP server.\n'};
    }
    return {type: 'mcp'};
  }

  const {positionals, flags} = parseFlags(rest);
  if (flags.help) {
    return {type: 'text', output: USAGE};
  }

  const pretty = Boolean(flags.pretty);
  let data;

  if (cmd === 'diagnose') {
    const filePath = positionals[0];
    if (!filePath) throw new Error('diagnose requires <file>');
    data = await actions.diagnose({
      filePath,
      baselinePath: typeof flags.baseline === 'string' ? flags.baseline : null,
      maxAnomalies: flags['max-anomalies'],
      includeFlow: Boolean(flags.flow)
    });
  } else if (cmd === 'read') {
    const filePath = positionals[0];
    if (!filePath) throw new Error('read requires <file>');
    data = actions.readHex({filePath, offset: flags.offset, length: flags.length});
  } else if (cmd === 'search') {
    const [filePath, query] = positionals;
    if (!filePath || query === undefined) throw new Error('search requires <file> <query>');
    data = actions.search({
      filePath,
      query,
      mode: typeof flags.mode === 'string' ? flags.mode : 'hex',
      startOffset: flags.offset,
      findAll: Boolean(flags.all),
      direction: flags.prev ? 'prev' : 'next'
    });
  } else if (cmd === 'trace') {
    const filePath = positionals[0];
    if (!filePath) throw new Error('trace requires <file>');
    data = actions.queryTrace({
      filePath,
      schemaId: typeof flags.schema === 'string' ? flags.schema : null,
      page: flags.page,
      pageSize: flags['page-size'],
      anomaliesOnly: Boolean(flags.anomalies),
      includeAnalytics: Boolean(flags.analyze),
      includeRawBytes: Boolean(flags['include-raw']),
      typeFilter: typeof flags.type === 'string' ? flags.type : 'all',
      blockIndex: flags.block,
      hideSkipped: Boolean(flags['hide-empty'])
    });
  } else if (cmd === 'protocol') {
    const filePath = positionals[0];
    if (!filePath) throw new Error('protocol requires <file>');
    data = actions.scanProtocol({
      filePath,
      schemaId: typeof flags.schema === 'string' ? flags.schema : null,
      anomaliesOnly: Boolean(flags.anomalies),
      includeCorrelation: Boolean(flags.correlate),
      includeRawBytes: Boolean(flags['include-raw']),
      typeFilter: typeof flags.type === 'string' ? flags.type : 'all',
      limit: flags.limit
    });
  } else if (cmd === 'context') {
    const filePath = positionals[0];
    if (!filePath) throw new Error('context requires <file>');
    data = actions.contextWindow({
      filePath,
      schemaId: typeof flags.schema === 'string' ? flags.schema : null,
      index: flags.index,
      offset: flags.offset,
      before: flags.before,
      after: flags.after,
      includeRawBytes: Boolean(flags['include-raw'])
    });
  } else if (cmd === 'diff') {
    const [targetPath, baselinePath] = positionals;
    if (!targetPath || !baselinePath) throw new Error('diff requires <target> <baseline>');
    data = actions.diffBaseline({targetPath, baselinePath, maxRegions: flags['max-regions']});
  } else if (cmd === 'schemas') {
    if (positionals[0] === 'validate') {
      data = actions.validateSchemas({
        targets: positionals.slice(1),
        workspaceDir: typeof flags.workspace === 'string' ? flags.workspace : null,
        strict: Boolean(flags.strict)
      });
      return {type: 'json', data, pretty, exitCode: data.valid ? 0 : 1};
    }
    const wsDir = typeof flags.workspace === 'string' ? flags.workspace : null;
    if (flags.verbose) {
      const info = actions.listSchemas({workspaceDir: wsDir, verbose: true});
      data = flags['show-dirs'] ? {userSchemaDirs: actions.getUserSchemaDirs(true), ...info} : info;
    } else {
      const schemas = actions.listSchemas({workspaceDir: wsDir});
      data = flags['show-dirs'] ? {userSchemaDirs: actions.getUserSchemaDirs(true), schemas} : schemas;
    }
  }

  return {type: 'json', data, pretty, exitCode: 0};
}

async function main() {
  const res = await executeCliCommand(process.argv.slice(2));
  if (res.type === 'mcp') {
    startStdioServer();
    return;
  }
  if (res.type === 'text') {
    process.stdout.write(res.output);
    return;
  }
  process.stdout.write((res.pretty ? JSON.stringify(res.data, null, 2) : JSON.stringify(res.data)) + '\n');
  if (res.exitCode && res.exitCode !== 0) {
    process.exit(res.exitCode);
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(JSON.stringify({error: err.message}) + '\n');
    process.exit(1);
  });
}

module.exports = {
  executeCliCommand,
  parseFlags,
  KNOWN_SUBCOMMANDS
};
