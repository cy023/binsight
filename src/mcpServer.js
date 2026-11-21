#!/usr/bin/env node
const path = require('path');
const {diagnoseFile} = require('./diagnose');
const {readFileChunk, searchFilePattern, scanBaselineDiffs} = require('./binaryIo');
const {queryRepeatEntries} = require('./recordTraceScanner');
const {scanProtocolPackets} = require('./protocolScanner');
const {getBuiltinSchemas} = require('./registerParser');
const {discoverWorkspaceConfigs} = require('./configDiscovery');

const TOOLS = [
  {
    name: 'binsight_diagnose',
    description:
        'Automatically detect schema/layout, decode registers/structs/traces/protocols, flag anomalies, and compute byte stats for a binary or hex file.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {type: 'string', description: 'Absolute or workspace path to target binary/hex file'},
        baselinePath: {type: 'string', description: 'Optional golden baseline binary/hex file for diffing'},
        maxAnomalies: {type: 'number', description: 'Max anomalous entries/packets to return (default 25)'},
        includeFlow: {
          type: 'boolean',
          description: 'Include compact 1-line-per-packet/entry flowTimeline for protocol-analyze or record-trace'
        }
      },
      required: ['filePath']
    }
  },
  {
    name: 'binsight_read_hex',
    description: 'Read a slice of bytes from a binary/hex file at a specific offset (returns hex + ASCII).',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {type: 'string'},
        offset: {type: 'number', description: 'Byte offset (default 0)'},
        length: {type: 'number', description: 'Number of bytes to read (max 4096, default 256)'}
      },
      required: ['filePath']
    }
  },
  {
    name: 'binsight_search',
    description: 'Search for hex (supports ?? wildcards), text, text-nocase, or numeric patterns in a binary file.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {type: 'string'},
        query: {type: 'string'},
        mode: {type: 'string', enum: ['hex', 'text', 'text-nocase', 'uint32le', 'uint32be', 'float32le']},
        startOffset: {type: 'number'},
        findAll: {type: 'boolean'}
      },
      required: ['filePath', 'query']
    }
  },
  {
    name: 'binsight_query_trace',
    description: 'Query paged or anomalous entries from a Record Trace binary using a matching schema.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {type: 'string'},
        schemaId: {type: 'string'},
        page: {type: 'number'},
        pageSize: {type: 'number'},
        anomaliesOnly: {type: 'boolean'},
        typeFilter: {type: 'string'}
      },
      required: ['filePath', 'schemaId']
    }
  },
  {
    name: 'binsight_scan_protocol',
    description: 'Scan protocol packets (e.g. UFS UPIU) from a binary trace with anomaly filtering.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {type: 'string'},
        schemaId: {type: 'string'},
        anomaliesOnly: {type: 'boolean'},
        typeFilter: {type: 'string'},
        limit: {type: 'number'}
      },
      required: ['filePath', 'schemaId']
    }
  },
  {
    name: 'binsight_diff_baseline',
    description: 'Compare two binary/hex files and return differing byte count and offset regions.',
    inputSchema: {
      type: 'object',
      properties: {targetPath: {type: 'string'}, baselinePath: {type: 'string'}},
      required: ['targetPath', 'baselinePath']
    }
  },
  {
    name: 'binsight_list_schemas',
    description: 'List all available built-in and workspace *.binsight.json schemas.',
    inputSchema: {type: 'object', properties: {workspaceDir: {type: 'string'}}}
  }
];

function resolveSchema(schemaId, filePath) {
  const dirs =
      filePath ? [path.dirname(path.resolve(filePath)), path.dirname(path.dirname(path.resolve(filePath)))] : [];
  const {discoveredSchemas} = discoverWorkspaceConfigs(dirs);
  const all = [...discoveredSchemas, ...getBuiltinSchemas()];
  const found = all.find((s) => s.id === schemaId);
  if (!found) throw new Error(`Schema not found: ${schemaId}`);
  return found;
}

async function handleToolCall(name, args = {}) {
  if (name === 'binsight_diagnose') {
    const dirs = [process.cwd(), path.dirname(path.resolve(args.filePath))];
    return await diagnoseFile(args.filePath, {
      baselinePath: args.baselinePath,
      maxAnomalies: args.maxAnomalies,
      includeFlow: Boolean(args.includeFlow),
      workspaceDirs: dirs
    });
  }
  if (name === 'binsight_read_hex') {
    const len = Math.max(1, Math.min(Number(args.length) || 256, 4096));
    const chunk = readFileChunk(args.filePath, args.offset || 0, len);
    return {
      offset: '0x' + chunk.offset.toString(16).toUpperCase().padStart(8, '0'),
      length: chunk.length,
      totalSize: chunk.totalSize,
      hex: chunk.bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' '),
      ascii: chunk.bytes.map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.')).join('')
    };
  }
  if (name === 'binsight_search') {
    return searchFilePattern(
        args.filePath, args.query, args.mode || 'hex', args.startOffset || 0, null, {findAll: Boolean(args.findAll)});
  }
  if (name === 'binsight_query_trace') {
    const schema = resolveSchema(args.schemaId, args.filePath);
    return queryRepeatEntries(args.filePath, schema, {
      page: args.page || 0,
      pageSize: Math.min(Number(args.pageSize) || 50, 200),
      anomaliesOnly: Boolean(args.anomaliesOnly),
      typeFilter: args.typeFilter || 'all'
    });
  }
  if (name === 'binsight_scan_protocol') {
    const schema = resolveSchema(args.schemaId, args.filePath);
    return scanProtocolPackets(args.filePath, schema, {
      anomaliesOnly: Boolean(args.anomaliesOnly),
      typeFilter: args.typeFilter || 'all',
      limit: Math.min(Number(args.limit) || 50, 200)
    });
  }
  if (name === 'binsight_diff_baseline') {
    return scanBaselineDiffs(args.targetPath, args.baselinePath, 200);
  }
  if (name === 'binsight_list_schemas') {
    const {discoveredSchemas} = discoverWorkspaceConfigs(args.workspaceDir ? [args.workspaceDir] : []);
    return [...discoveredSchemas, ...getBuiltinSchemas()].map(
        (s) => ({id: s.id, name: s.name, mode: s.mode, description: s.description || ''}));
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function processRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const {id, method, params} = msg;
  if (method === 'notifications/initialized') return null;

  try {
    let result = {};
    if (method === 'initialize') {
      result = {
        protocolVersion: '2024-11-05',
        capabilities: {tools: {}},
        serverInfo: {name: 'binsight-mcp', version: '0.1.0'}
      };
    } else if (method === 'ping') {
      result = {};
    } else if (method === 'tools/list') {
      result = {tools: TOOLS};
    } else if (method === 'tools/call') {
      const data = await handleToolCall(params?.name, params?.arguments || {});
      result = {content: [{type: 'text', text: JSON.stringify(data)}]};
    } else if (id === undefined) {
      return null;
    } else {
      return {jsonrpc: '2.0', id, error: {code: -32601, message: `Method not found: ${method}`}};
    }
    return id !== undefined ? {jsonrpc: '2.0', id, result} : null;
  } catch (err) {
    return id !== undefined ? {jsonrpc: '2.0', id, error: {code: -32000, message: err.message}} : null;
  }
}

function startStdioServer() {
  let buffer = Buffer.alloc(0);

  const sendReply = (reply) => {
    if (!reply) return;
    process.stdout.write(JSON.stringify(reply) + '\n');
  };

  process.stdin.on('data', async (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      const str = buffer.toString('utf8');
      if (str.startsWith('Content-Length:')) {
        const hdrEnd = buffer.indexOf('\r\n\r\n');
        if (hdrEnd < 0) break;
        const hdr = buffer.subarray(0, hdrEnd).toString('utf8');
        const m = /Content-Length:\s*(\d+)/i.exec(hdr);
        if (!m) {
          buffer = buffer.subarray(hdrEnd + 4);
          continue;
        }
        const len = parseInt(m[1], 10);
        const totalEnd = hdrEnd + 4 + len;
        if (buffer.length < totalEnd) break;
        const body = buffer.subarray(hdrEnd + 4, totalEnd).toString('utf8');
        buffer = buffer.subarray(totalEnd);
        const reply = await processRpcMessage(JSON.parse(body));
        if (reply) {
          const out = JSON.stringify(reply);
          process.stdout.write(`Content-Length: ${Buffer.byteLength(out, 'utf8')}\r\n\r\n${out}`);
        }
      } else {
        const nlIdx = buffer.indexOf('\n');
        if (nlIdx < 0) break;
        const line = buffer.subarray(0, nlIdx).toString('utf8').trim();
        buffer = buffer.subarray(nlIdx + 1);
        if (!line) continue;
        const reply = await processRpcMessage(JSON.parse(line));
        sendReply(reply);
      }
    }
  });
}

if (require.main === module) {
  startStdioServer();
}

module.exports = {
  TOOLS,
  handleToolCall,
  processRpcMessage
};
