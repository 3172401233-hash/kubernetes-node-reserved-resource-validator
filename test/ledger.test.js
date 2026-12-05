import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeRealAllocatable, buildResourceLedger } from '../src/ledger.js';
import { aggregatePods } from '../src/pods.js';
import { normalizeCgroup } from '../src/cgroup.js';
import { evictionFloorMap, normalizeEvictionThresholds, parseEvictionHardInput } from '../src/signals.js';
import { parseBytes, parseCpu } from '../src/quantity.js';

const GI = 2n ** 30n;

test('真实 Allocatable 公式：capacity - kube - system - eviction floor', () => {
  const result = computeRealAllocatable({
    capacity: 16n * GI,
    kubeReserved: 2n * GI,
    systemReserved: 2n * GI,
    evictionFloor: 1n * GI,
  });
  assert.equal(result.reservedTotal, 4n * GI);
  assert.equal(result.kubeletAllocatable, 12n * GI);
  assert.equal(result.realAllocatable, 11n * GI);

  const noEviction = computeRealAllocatable({
    capacity: parseCpu('8'),
    kubeReserved: parseCpu('500m'),
    systemReserved: parseCpu('500m'),
  });
  assert.equal(noEviction.kubeletAllocatable, parseCpu('7'));
  assert.equal(noEviction.realAllocatable, parseCpu('7'));
});

test('预留/底线超出容量时调度口径钳为 0，带符号值保留用于报错', () => {
  const result = computeRealAllocatable({
    capacity: 8n * GI,
    kubeReserved: 4n * GI,
    systemReserved: 4n * GI,
    evictionFloor: 2n * GI,
  });
  assert.equal(result.kubeletAllocatable, 0n);
  assert.equal(result.realAllocatable, 0n);
  assert.equal(result.kubeletAllocatableSigned, 0n);
  assert.equal(result.realAllocatableSigned, -2n * GI);
});

test('账本整合 Pod 聚合、cgroup 与多信号 floor（临时存储取最严格文件系统）', () => {
  const capacity = { bases: new Map([['memory', 32n * GI], ['ephemeral-storage', 100n * GI]]), raw: new Map() };
  const reserved = { bases: new Map([['memory', 4n * GI], ['ephemeral-storage', 2n * GI]]), raw: new Map() };
  const emptyMap = { bases: new Map(), raw: new Map() };
  const thresholds = normalizeEvictionThresholds(
    parseEvictionHardInput({ 'nodefs.available': '10Gi', 'imagefs.available': '15Gi', 'memory.available': '2Gi' }),
    () => 0n,
  );
  const floors = evictionFloorMap(thresholds);
  const cgroup = normalizeCgroup({
    memory: { available: '1.8Gi', usage: '30Gi' },
    nodefs: { available: '8Gi', used: '92Gi', capacity: '100Gi' },
  });
  const podAgg = aggregatePods([
    { name: 'a', requests: { memory: '24Gi', 'ephemeral-storage': '90Gi' }, usage: { memory: '20Gi' } },
    { name: 'b', requests: { memory: '0' } },
  ]);

  const resources = buildResourceLedger({
    capacity,
    kubeReserved: reserved,
    systemReserved: emptyMap,
    reportedAllocatable: emptyMap,
    floors,
    cgroup,
    podAgg,
  });

  assert.equal(resources.memory.kubeletAllocatable.base, (28n * GI).toString());
  assert.equal(resources.memory.realAllocatable.base, (26n * GI).toString());
  assert.equal(resources.memory.podRequests.base, (24n * GI).toString());
  assert.equal(resources.memory.cgroup.available.base, parseBytes('1.8Gi').toString());
  assert.equal(resources.memory.cgroup.nonPodUsageEstimate.base, (30n * GI - 20n * GI).toString());

  // ephemeral floor = max(nodefs 10Gi, imagefs 15Gi) = 15Gi
  assert.equal(resources['ephemeral-storage'].evictionFloor.base, (15n * GI).toString());
  assert.equal(resources['ephemeral-storage'].realAllocatable.base, (83n * GI).toString());
  assert.equal(resources['ephemeral-storage'].cgroup.available.base, (8n * GI).toString());

  // floor-only 的 pid 不应凭空进入调度资源账本
  assert.equal(resources.pid, undefined);
});

test('资源排序：cpu、memory、hugepages、ephemeral、pods 有稳定顺序', () => {
  const capacity = {
    bases: new Map([
      ['pods', 110n],
      ['ephemeral-storage', 1n],
      ['hugepages-1Gi', 1n],
      ['hugepages-2Mi', 1n],
      ['memory', 1n],
      ['cpu', 1n],
    ]),
    raw: new Map(),
  };
  const resources = buildResourceLedger({
    capacity,
    kubeReserved: { bases: new Map(), raw: new Map() },
    systemReserved: { bases: new Map(), raw: new Map() },
    reportedAllocatable: { bases: new Map(), raw: new Map() },
    floors: new Map(),
    cgroup: normalizeCgroup(),
    podAgg: aggregatePods([]),
  });
  assert.deepEqual(Object.keys(resources), [
    'cpu',
    'memory',
    'hugepages-2Mi',
    'hugepages-1Gi',
    'ephemeral-storage',
    'pods',
  ]);
});
