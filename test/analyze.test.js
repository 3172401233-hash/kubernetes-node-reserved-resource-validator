import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, analyzeNode } from '../src/analyze.js';
import { loadExample } from '../test-support/fixtures.js';
import { parseBytes, parseCpu } from '../src/quantity.js';

test('重叠事故端到端：真实 Allocatable、超额、压力与恢复全部产出', async () => {
  const scenario = await loadExample('node-overlap.json');
  const report = analyzeNode(scenario);

  assert.equal(report.verdict, 'critical');
  assert.equal(report.node.name, 'node-overlap-01');

  const memory = report.resources.memory;
  assert.equal(memory.capacity.base, parseBytes('32Gi').toString());
  assert.equal(memory.kubeletAllocatable.base, parseBytes('24Gi').toString());
  assert.equal(memory.realAllocatable.base, parseBytes('22Gi').toString());
  assert.equal(memory.podRequests.base, parseBytes('24Gi').toString());
  assert.equal(memory.evictionFloor.base, parseBytes('2Gi').toString());

  const cpu = report.resources.cpu;
  assert.equal(cpu.kubeletAllocatable.base, parseCpu('7').toString());
  assert.equal(cpu.realAllocatable.base, parseCpu('7').toString());
  assert.equal(cpu.podRequests.base, parseCpu('7').toString());

  const storage = report.resources['ephemeral-storage'];
  assert.equal(storage.evictionFloor.base, parseBytes('15Gi').toString());
  assert.equal(storage.realAllocatable.base, parseBytes('83Gi').toString());
  assert.ok(BigInt(storage.podRequests.base) > BigInt(storage.realAllocatable.base));

  // hugepage 资源被独立计算且未误报超额
  assert.equal(report.resources['hugepages-2Mi'].realAllocatable.base, parseBytes('4Gi').toString());
  assert.equal(report.resources['hugepages-2Mi'].podRequests.base, parseBytes('2Gi').toString());
  assert.equal(report.resources['hugepages-1Gi'].podRequests.base, parseBytes('1Gi').toString());
  assert.ok(!report.overcommitments.some((item) => item.resource.startsWith('hugepages-')));

  const memoryOvercommit = report.overcommitments.find(
    (item) => item.code === 'OVERCOMMIT_REQUESTS_VS_REAL_ALLOCATABLE' && item.resource === 'memory',
  );
  assert.ok(memoryOvercommit);
  assert.equal(memoryOvercommit.excess.base, parseBytes('2Gi').toString());

  const storageOvercommit = report.overcommitments.find(
    (item) => item.code === 'OVERCOMMIT_REQUESTS_VS_REAL_ALLOCATABLE' && item.resource === 'ephemeral-storage',
  );
  assert.ok(storageOvercommit);

  const activeKeys = report.pressure.active.map((signal) => signal.key);
  for (const key of ['memory.available', 'nodefs.available', 'nodefs.inodesFree', 'imagefs.available', 'imagefs.inodesFree']) {
    assert.ok(activeKeys.includes(key), `压力信号应包含 ${key}`);
  }

  // 报告必须可直接 JSON 序列化（BigInt 已转为字符串视图）
  assert.doesNotThrow(() => JSON.stringify(report));
});

test('健康对照样例：无超额、无活跃压力，仅有层叠提示', async () => {
  const scenario = await loadExample('node-healthy.json');
  const report = analyzeNode(scenario);
  assert.notEqual(report.verdict, 'critical');
  assert.equal(report.pressure.active.length, 0);
  assert.equal(report.overcommitments.filter((item) => item.code.startsWith('OVERCOMMIT_REQUESTS')).length, 0);
  assert.ok(report.thresholdFindings.some((issue) => issue.code === 'EVICTION_FLOOR_OVERLAPS_ALLOCATABLE'));
  assert.equal(report.recovery.plan.steps.length, 0);
  assert.equal(report.recovery.plan.covered, true);
});

test('坏阈值样例端到端为 critical 且包含全部错误类别', async () => {
  const scenario = await loadExample('node-bad-thresholds.json');
  const report = analyze(scenario);
  assert.equal(report.verdict, 'critical');
  const codes = report.issues.map((issue) => issue.code);
  for (const code of [
    'EVICTION_THRESHOLD_INVALID',
    'EVICTION_PERCENT_OUT_OF_RANGE',
    'EVICTION_THRESHOLD_EXCEEDS_CAPACITY',
    'EVICTION_THRESHOLD_NON_POSITIVE',
  ]) {
    assert.ok(codes.includes(code), `缺少 ${code}`);
  }
});

test('analyze 支持 { nodes: [...] } 多节点包装', async () => {
  const [overlap, healthy] = await Promise.all([loadExample('node-overlap.json'), loadExample('node-healthy.json')]);
  const result = analyze({ nodes: [overlap, healthy] });
  assert.equal(result.nodes.length, 2);
  assert.equal(result.summary.nodeCount, 2);
  assert.equal(result.summary.criticalCount, 1);
  assert.equal(result.summary.warningCount, 1);
});

test('缺少 capacity 时抛出明确错误', () => {
  assert.throws(() => analyzeNode({ name: 'empty' }), /capacity/);
});
