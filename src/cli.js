#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { analyze } from './analyze.js';
import { renderTextReport } from './report-text.js';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const file = args.find((arg) => !arg.startsWith('-'));

if (!file) {
  console.error('用法: node src/cli.js <snapshot.json> [--json]');
  console.error('示例: node src/cli.js examples/node-overlap.json');
  process.exit(2);
}

let snapshot;
try {
  snapshot = JSON.parse(await readFile(file, 'utf8'));
} catch (error) {
  console.error(`读取或解析输入文件失败: ${error.message}`);
  process.exit(2);
}

const result = analyze(snapshot);
const reports = result.nodes ?? [result];

if (asJson) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  for (const report of reports) {
    process.stdout.write(`${renderTextReport(report)}\n\n`);
  }
  if (result.nodes) {
    process.stdout.write(`多节点汇总: ${JSON.stringify(result.summary)}\n`);
  }
}

if (reports.some((report) => report.verdict === 'critical')) {
  process.exitCode = 1;
}
