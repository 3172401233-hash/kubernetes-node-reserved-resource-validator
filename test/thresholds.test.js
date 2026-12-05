import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeNode } from '../src/analyze.js';
import { loadExample, minimalNode, makePod } from '../test-support/fixtures.js';
import { parseBytes } from '../src/quantity.js';

function codes(report) {
  return report.issues.map((issue) => issue.code);
}

test('坏阈值样例：单位错误、百分比越界、超过容量、负数、底线吞噬分配', async () => {
  const scenario = await loadExample('node-bad-thresholds.json');
  const report = analyzeNode(scenario);
  const allCodes = codes(report);

  assert.ok(allCodes.includes('EVICTION_THRESHOLD_INVALID'), '16GB 应报无法解析');
  assert.ok(allCodes.includes('EVICTION_PERCENT_OUT_OF_RANGE'), '120% 应报越界');
  assert.ok(allCodes.includes('EVICTION_THRESHOLD_EXCEEDS_CAPACITY'), '60Gi > imagefs 40Gi 应报超容量');
  assert.ok(allCodes.includes('EVICTION_THRESHOLD_NON_POSITIVE'), '-10 应报非正');
  assert.ok(allCodes.includes('EVICTION_FLOOR_ENGULFS_ALLOCATABLE'), '存储底线+预留超容量应报吞噬');
  assert.equal(report.verdict, 'critical');

  const invalidUnit = report.issues.find((issue) => issue.code === 'EVICTION_THRESHOLD_INVALID');
  assert.match(invalidUnit.message, /16GB/);
});

test('重叠事故样例：三类层叠加产生 overlap 金额与真实 Allocatable', async () => {
  const scenario = await loadExample('node-overlap.json');
  const report = analyzeNode(scenario);

  const memoryOverlap = report.thresholdFindings.find(
    (issue) => issue.code === 'EVICTION_FLOOR_OVERLAPS_ALLOCATABLE' && issue.resource === 'memory',
  );
  assert.ok(memoryOverlap, 'memory 应有重叠提示');
  assert.equal(BigInt(memoryOverlap.overlapAmount), parseBytes('2Gi'));
  assert.equal(memoryOverlap.realAllocatable, parseBytes('22Gi').toString());

  const storageOverlap = report.thresholdFindings.find(
    (issue) => issue.code === 'EVICTION_FLOOR_OVERLAPS_ALLOCATABLE' && issue.resource === 'ephemeral-storage',
  );
  assert.ok(storageOverlap);
  assert.equal(BigInt(storageOverlap.overlapAmount), parseBytes('15Gi'));

  // 配置本身没有语法/越界错误
  assert.equal(
    report.thresholdFindings.some((issue) => issue.severity === 'error'),
    false,
    '重叠样例的阈值均合法，问题是叠加口径与超额/压力',
  );
});

test('上报 Allocatable 与 capacity-reserved 不一致会被标记', () => {
  const report = analyzeNode(minimalNode({
    capacity: { cpu: '8', memory: '8Gi' },
    allocatable: { cpu: '9', memory: '8Gi' },
  }));
  const mismatch = report.issues.find((issue) => issue.code === 'ALLOCATABLE_MISMATCH' && issue.resource === 'cpu');
  assert.ok(mismatch);
  assert.equal(mismatch.reported, '9000000000'); // 9 核 = 9e9 纳核
  assert.equal(mismatch.expected, '8000000000');
});

test('kube+system 预留超过容量报 RESERVED_EXCEEDS_CAPACITY', () => {
  const report = analyzeNode(minimalNode({
    capacity: { memory: '8Gi' },
    kubeReserved: { memory: '5Gi' },
    systemReserved: { memory: '5Gi' },
  }));
  assert.ok(codes(report).includes('RESERVED_EXCEEDS_CAPACITY'));
});

test('百分比缺少分母时给出警告而不是崩溃', () => {
  const report = analyzeNode(minimalNode({
    capacity: { memory: '8Gi' },
    evictionHard: { 'nodefs.available': '10%' },
  }));
  assert.ok(codes(report).includes('EVICTION_PERCENT_NO_DENOMINATOR'));
});

test('evictionHard 支持 kubelet 标志字符串形式', () => {
  const report = analyzeNode(minimalNode({
    capacity: { memory: '8Gi' },
    evictionHard: 'memory.available<1Gi',
  }));
  const memory = report.resources.memory;
  assert.equal(memory.evictionFloor.base, parseBytes('1Gi').toString());
  assert.equal(memory.realAllocatable.base, parseBytes('7Gi').toString());
});

test('Pod 声明中的坏单位被收集为 INVALID_QUANTITY 而不是抛异常', () => {
  const report = analyzeNode(minimalNode({
    pods: [makePod('bad', { requests: { memory: '2000MB' } })],
  }));
  assert.ok(codes(report).includes('INVALID_QUANTITY'));
});
