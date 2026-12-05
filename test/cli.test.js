import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { repoRoot, examplePath } from '../test-support/fixtures.js';

const cliPath = `${repoRoot}/src/cli.js`;

function runCli(...args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

test('CLI 文本模式分析重叠样例：退出码 1 并输出三大结论', () => {
  const result = runCli(examplePath('node-overlap.json'));
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /真实 Allocatable/);
  assert.match(result.stdout, /超额分配/);
  assert.match(result.stdout, /阈值与预留问题/);
  assert.match(result.stdout, /恢复顺序/);
  assert.match(result.stdout, /etl-job-batch-0/);
  assert.match(result.stdout, /不连接节点|离线快照/);
});

test('CLI --json 输出可解析报告且 critical 退出码为 1', () => {
  const result = runCli(examplePath('node-overlap.json'), '--json');
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.verdict, 'critical');
  assert.ok(report.resources.memory.realAllocatable.display === '22Gi');
});

test('CLI 健康样例退出码 0', () => {
  const result = runCli(examplePath('node-healthy.json'));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /node-healthy-01/);
});

test('CLI 坏阈值样例 --json 列出阈值错误', () => {
  const result = runCli(examplePath('node-bad-thresholds.json'), '--json');
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  const codes = report.issues.map((issue) => issue.code);
  assert.ok(codes.includes('EVICTION_THRESHOLD_INVALID'));
  assert.ok(codes.includes('EVICTION_THRESHOLD_NON_POSITIVE'));
});

test('CLI 缺少参数时输出用法并以 2 退出', () => {
  const result = runCli();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /用法/);
});

test('CLI 读取不存在的文件以 2 退出', () => {
  const result = runCli(`${repoRoot}/examples/does-not-exist.json`);
  assert.equal(result.status, 2);
});
