import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyQos, aggregatePods } from '../src/pods.js';
import { buildRecoveryPlan } from '../src/recovery.js';
import { analyzeNode } from '../src/analyze.js';
import { minimalNode, makePod, loadExample } from '../test-support/fixtures.js';

test('QoS 分类：显式优先，否则按 request/limit 推导', () => {
  assert.equal(classifyQos(makePod('a', { qosClass: 'BestEffort' }), { requests: new Map() }), 'BestEffort');
  const guaranteed = aggregatePods([
    makePod('g', { requests: { cpu: '1', memory: '1Gi' }, limits: { cpu: '1', memory: '1Gi' } }),
  ]).byPod[0];
  assert.equal(guaranteed.qosClass, 'Guaranteed');
  const burstable = aggregatePods([
    makePod('b', { requests: { cpu: '1', memory: '1Gi' }, limits: { cpu: '2', memory: '2Gi' } }),
  ]).byPod[0];
  assert.equal(burstable.qosClass, 'Burstable');
  const besteffort = aggregatePods([makePod('e', {})]).byPod[0];
  assert.equal(besteffort.qosClass, 'BestEffort');
});

test('恢复排序：BestEffort -> 超额 Burstable -> Guaranteed，系统 Pod 靠后', () => {
  const report = analyzeNode(minimalNode({
    capacity: { cpu: '8', memory: '16Gi' },
    evictionHard: { 'memory.available': '2Gi' },
    cgroup: { memory: { available: '1Gi' } },
    pods: [
      makePod('gu-system', {
        namespace: 'kube-system',
        qosClass: 'Guaranteed',
        priorityClassName: 'system-cluster-critical',
        requests: { memory: '1Gi' },
        limits: { memory: '1Gi' },
        usage: { memory: '1Gi' },
      }),
      makePod('gu-user', {
        namespace: 'prod',
        qosClass: 'Guaranteed',
        requests: { memory: '4Gi' },
        limits: { memory: '4Gi' },
        usage: { memory: '4Gi' },
      }),
      makePod('bu-over', {
        namespace: 'stage',
        qosClass: 'Burstable',
        requests: { memory: '1Gi' },
        limits: { memory: '8Gi' },
        usage: { memory: '6Gi' },
      }),
      makePod('be-job', {
        namespace: 'batch',
        qosClass: 'BestEffort',
        usage: { memory: '3Gi' },
      }),
    ],
  }));

  const names = report.recovery.order.map((pod) => pod.name);
  assert.deepEqual(names, ['be-job', 'bu-over', 'gu-user', 'gu-system']);
  assert.equal(report.recovery.order[0].rank, 1);
  assert.ok(report.recovery.order[3].protected);
});

test('贪心计划逐 Pod 累计回收，覆盖目标后停止并记录覆盖信号', () => {
  const podAgg = aggregatePods([
    makePod('be', { qosClass: 'BestEffort', usage: { memory: '512Mi' } }),
    makePod('bu', { qosClass: 'Burstable', requests: { memory: '1Gi' }, usage: { memory: '1Gi' } }),
    makePod('gu', {
      qosClass: 'Guaranteed',
      requests: { memory: '4Gi' },
      limits: { memory: '4Gi' },
      usage: { memory: '4Gi' },
    }),
  ]);
  const overcommitments = [
    { code: 'OVERCOMMIT_REQUESTS_VS_REAL_ALLOCATABLE', resource: 'memory', excess: { base: (2n * 1024n ** 3n).toString() } },
  ];
  const pressure = { active: [], signals: [], near: [] };
  const recovery = buildRecoveryPlan({ podAgg, pressure, overcommitments });

  assert.equal(recovery.plan.steps.length, 3);
  assert.deepEqual(recovery.plan.evictedPods, ['default/be', 'default/bu', 'default/gu']);
  assert.equal(recovery.plan.covered, true);
  assert.deepEqual(recovery.plan.steps[2].newlyCovered, ['memory']);
  assert.equal(recovery.plan.unresolved.length, 0);
});

test('Mirror/静态 Pod 不进入驱逐顺序而进入 excluded', () => {
  const report = analyzeNode(minimalNode({
    pods: [
      makePod('static-pod', {
        annotations: { 'kubernetes.io/config.mirror': 'abc' },
        requests: { memory: '1Gi' },
      }),
      makePod('normal', { qosClass: 'BestEffort', usage: { memory: '1Gi' } }),
    ],
  }));
  assert.deepEqual(report.recovery.order.map((pod) => pod.name), ['normal']);
  assert.equal(report.recovery.excluded[0].name, 'static-pod');
});

test('可驱逐量不足以覆盖目标时报告 unresolved 缺口', () => {
  const report = analyzeNode(minimalNode({
    capacity: { memory: '4Gi' },
    evictionHard: { 'memory.available': '1Gi' },
    cgroup: { memory: { available: '0.2Gi' } },
    pods: [
      makePod('tiny', { qosClass: 'BestEffort', usage: { memory: '100Mi' } }),
    ],
  }));
  assert.equal(report.recovery.plan.covered, false);
  assert.equal(report.recovery.plan.unresolved.length, 1);
  assert.ok(BigInt(report.recovery.plan.unresolved[0].gap.base) > 0n);
});

test('重叠事故样例的恢复顺序与两步计划符合预期', async () => {
  const scenario = await loadExample('node-overlap.json');
  const report = analyzeNode(scenario);
  assert.equal(report.recovery.order[0].name, 'etl-job-batch-0');
  assert.equal(report.recovery.order.length, 14);
  const corednsRank = report.recovery.order.findIndex((pod) => pod.name === 'coredns-6d8c');
  const orderApiRank = report.recovery.order.findIndex((pod) => pod.name === 'order-api-7d9f');
  assert.ok(orderApiRank < corednsRank, '用户 Guaranteed 应先于 kube-system 保护 Pod');
  assert.deepEqual(
    report.recovery.plan.evictedPods,
    ['batch/etl-job-batch-0', 'stage/ml-trainer-0d1e'],
  );
  assert.equal(report.recovery.plan.covered, true);
  assert.ok(report.recovery.remediation.length >= 5);
  assert.ok(report.recovery.remediation.some((action) => action.action === 'cordon'));
});
