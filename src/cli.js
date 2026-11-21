#!/usr/bin/env node
const path = require('path');
const {diagnoseFile} = require('./diagnose');

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log('Usage: binsight-cli <filePath> [--baseline <baselinePath>] [--max-anomalies <N>] [--flow] [--pretty]');
    process.exit(0);
  }

  const filePath = args[0];
  let baselinePath = null;
  let maxAnomalies = 25;
  let pretty = false;
  let includeFlow = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--baseline' && args[i + 1])
      baselinePath = args[++i];
    else if (args[i] === '--max-anomalies' && args[i + 1])
      maxAnomalies = Number(args[++i]) || 25;
    else if (args[i] === '--flow')
      includeFlow = true;
    else if (args[i] === '--pretty')
      pretty = true;
  }

  const report = await diagnoseFile(
      filePath,
      {baselinePath, maxAnomalies, includeFlow, workspaceDirs: [process.cwd(), path.dirname(path.resolve(filePath))]});
  process.stdout.write((pretty ? JSON.stringify(report, null, 2) : JSON.stringify(report)) + '\n');
}

main().catch((err) => {
  process.stderr.write(JSON.stringify({error: err.message}) + '\n');
  process.exit(1);
});
