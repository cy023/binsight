#!/usr/bin/env node
const actions = require('./actions');
const pkg = require('../../package.json');

const TOOLS = [
  {
    name: 'binsight_diagnose',
    description:
        'Automatically detect schema, decode registers/structs/traces/protocols, flag anomalies, and compute byte stats for a binary or hex file.',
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
    description:
        'Query paged or anomalous decoded entries from a Record Trace binary (optionally including wrap-around/latency analytics).',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {type: 'string'},
        schemaId: {type: 'string'},
        page: {type: 'number'},
        pageSize: {type: 'number'},
        anomaliesOnly: {type: 'boolean'},
        typeFilter: {type: 'string'},
        includeAnalytics: {
          type: 'boolean',
          description: 'Include ring-buffer wrap-around, sequence gaps, timestamp regressions & latency percentiles'
        },
        includeRawBytes: {type: 'boolean', description: 'Include raw entry byte arrays (default false to save tokens)'}
      },
      required: ['filePath', 'schemaId']
    }
  },
  {
    name: 'binsight_scan_protocol',
    description:
        'Scan decoded protocol packets (e.g. UFS UPIU) with anomaly filtering and optional Request<->Response transaction correlation.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {type: 'string'},
        schemaId: {type: 'string'},
        anomaliesOnly: {type: 'boolean'},
        typeFilter: {type: 'string'},
        limit: {type: 'number', description: 'Max packets per page (default 50, max 200)'},
        includeCorrelation: {
          type: 'boolean',
          description: 'Include CMD<->DATA<->RESP tag pairing (orphan requests, duplicate tags, error transactions)'
        },
        includeRawBytes: {type: 'boolean', description: 'Include raw headerBytes/payloadBytes arrays (default false)'}
      },
      required: ['filePath', 'schemaId']
    }
  },
  {
    name: 'binsight_context_window',
    description:
        'Return a compact decoded causal window [before..target..after] around a specific entry/packet index or file offset (token-efficient root-cause inspection).',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: {type: 'string'},
        schemaId: {type: 'string', description: 'Optional schema ID or path (auto-detected if omitted)'},
        index: {type: 'number', description: 'Target entry or packet index'},
        offset: {type: 'number', description: 'Alternative target file offset in bytes'},
        before: {type: 'number', description: 'Entries/packets (or 16B rows in hex) before target (default 5, max 50)'},
        after: {type: 'number', description: 'Entries/packets (or 16B rows in hex) after target (default 2, max 50)'},
        includeRawBytes: {type: 'boolean', description: 'Include raw byte arrays (default false)'}
      },
      required: ['filePath']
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
    description: 'List all available built-in, user global, and workspace *.binsight.json schemas.',
    inputSchema: {type: 'object', properties: {workspaceDir: {type: 'string'}}}
  },
  {
    name: 'binsight_validate_schema',
    description:
        'Validate *.binsight.json file(s)/directories on disk or an inline Schema 1.0 JSON object before saving (strict mode treats warnings as errors).',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: {type: 'string'},
          description: 'Optional list of *.binsight.json file or directory paths to validate'
        },
        schema: {
          type: 'object',
          description: 'Optional inline Schema 1.0 JSON object to validate in-memory without writing to disk'
        },
        strict: {type: 'boolean', description: 'When true, any warning causes valid=false (default false)'},
        workspaceDir: {type: 'string', description: 'Optional workspace directory when paths and schema are omitted'}
      }
    }
  }
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'binsight_diagnose':
      return await actions.diagnose(args);
    case 'binsight_read_hex':
      return actions.readHex(args);
    case 'binsight_search':
      return actions.search(args);
    case 'binsight_query_trace':
      return actions.queryTrace(args);
    case 'binsight_scan_protocol':
      return actions.scanProtocol(args);
    case 'binsight_context_window':
      return actions.contextWindow(args);
    case 'binsight_diff_baseline':
      return actions.diffBaseline(args);
    case 'binsight_list_schemas':
      return actions.listSchemas(args);
    case 'binsight_validate_schema':
      return actions.validateSchemas(args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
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
        serverInfo: {name: 'binsight-mcp', version: pkg.version || '0.1.0'}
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
  processRpcMessage,
  startStdioServer
};
