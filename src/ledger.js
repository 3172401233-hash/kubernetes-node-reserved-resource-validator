// 真实 Allocatable 账本：把 capacity、kube/system 预留与 eviction 底线
// 分层落到每个资源上，并与 Pod 声明、cgroup 状态并排呈现。

import { kindOfResource, quantityView, percentOf } from './quantity.js';
import { cgroupForResource } from './cgroup.js';

const CANONICAL_ORDER = ['cpu', 'memory', 'hugepages-2Mi', 'hugepages-1Gi', 'ephemeral-storage', 'pods'];

export function compareResourceNames(a, b) {
  const indexA = CANONICAL_ORDER.indexOf(a);
  const indexB = CANONICAL_ORDER.indexOf(b);
  const rankA = indexA === -1 ? (a.startsWith('hugepages-') ? 100 : 200) : indexA;
  const rankB = indexB === -1 ? (b.startsWith('hugepages-') ? 100 : 200) : indexB;
  if (rankA !== rankB) {
    return rankA - rankB;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 分层 Allocatable 公式（本工具的离线语义）：
 *   reservedTotal      = kubeReserved + systemReserved（两类消费者不同，相加）
 *   kubeletAllocatable = capacity - reservedTotal（与 kubelet status.allocatable 同口径）
 *   realAllocatable    = capacity - reservedTotal - evictionFloor
 * evictionFloor 是 kubelet 必须保持的可用底线；kubelet 上报的 Allocatable
 * 并不扣除它，因此调度到 kubeletAllocatable 上限会侵蚀驱逐保护带。
 * 任一层超出容量时，调度口径下限钳为 0，原始带符号值保留在 *Signed 字段。
 */
export function computeRealAllocatable({
  capacity = 0n,
  kubeReserved = 0n,
  systemReserved = 0n,
  evictionFloor = 0n,
} = {}) {
  const reservedTotal = kubeReserved + systemReserved;
  const kubeletSigned = capacity - reservedTotal;
  const realSigned = capacity - reservedTotal - evictionFloor;
  return {
    reservedTotal,
    kubeletAllocatable: kubeletSigned > 0n ? kubeletSigned : 0n,
    kubeletAllocatableSigned: kubeletSigned,
    realAllocatable: realSigned > 0n ? realSigned : 0n,
    realAllocatableSigned: realSigned,
    evictionFloor,
  };
}

function mapRawValue(rawMap, resource) {
  return rawMap?.get(resource) ?? null;
}

function buildResourceEntry(resource, context) {
  const { capacity, kubeReserved, systemReserved, reportedAllocatable, floors, cgroup, podAgg } = context;
  const kind = kindOfResource(resource);
  const capacityBase = capacity.bases.get(resource) ?? 0n;
  const kubeBase = kubeReserved.bases.get(resource) ?? 0n;
  const systemBase = systemReserved.bases.get(resource) ?? 0n;
  const reportedBase = reportedAllocatable.bases.get(resource) ?? null;
  const evictionBase = floors.get(`${resource}\u0000${kind}`) ?? 0n;

  const layers = computeRealAllocatable({
    capacity: capacityBase,
    kubeReserved: kubeBase,
    systemReserved: systemBase,
    evictionFloor: evictionBase,
  });

  const requestsBase = podAgg.totals.requests.get(resource) ?? 0n;
  const limitsBase = podAgg.totals.limits.get(resource) ?? 0n;
  const usageBase = podAgg.totals.usage.get(resource) ?? 0n;

  const cgroupStats = cgroupForResource(resource, cgroup);
  let nonPodUsage = null;
  if (cgroupStats.usage !== null && cgroupStats.usage !== undefined) {
    const estimated = cgroupStats.usage - usageBase;
    nonPodUsage = estimated > 0n ? estimated : 0n;
  }

  return {
    resource,
    kind,
    capacity: quantityView(capacityBase, kind, mapRawValue(capacity.raw, resource)),
    reportedAllocatable:
      reportedBase === null
        ? null
        : quantityView(reportedBase, kind, mapRawValue(reportedAllocatable.raw, resource)),
    kubeReserved: quantityView(kubeBase, kind, mapRawValue(kubeReserved.raw, resource)),
    systemReserved: quantityView(systemBase, kind, mapRawValue(systemReserved.raw, resource)),
    reservedTotal: quantityView(layers.reservedTotal, kind),
    evictionFloor: evictionBase > 0n ? quantityView(evictionBase, kind) : null,
    kubeletAllocatable: quantityView(layers.kubeletAllocatable, kind),
    kubeletAllocatableSignedBase: layers.kubeletAllocatableSigned.toString(),
    realAllocatable: quantityView(layers.realAllocatable, kind),
    realAllocatableSignedBase: layers.realAllocatableSigned.toString(),
    podRequests: quantityView(requestsBase, kind),
    podLimits: quantityView(limitsBase, kind),
    podUsage: quantityView(usageBase, kind),
    cgroup: {
      usage: cgroupStats.usage === null || cgroupStats.usage === undefined
        ? null
        : quantityView(cgroupStats.usage, kind),
      workingSet:
        cgroupStats.workingSet === null || cgroupStats.workingSet === undefined
          ? null
          : quantityView(cgroupStats.workingSet, kind),
      available:
        cgroupStats.available === null || cgroupStats.available === undefined
          ? null
          : quantityView(cgroupStats.available, kind),
      capacity:
        cgroupStats.capacity === null || cgroupStats.capacity === undefined
          ? null
          : quantityView(cgroupStats.capacity, kind),
      nonPodUsageEstimate: nonPodUsage === null ? null : quantityView(nonPodUsage, kind),
    },
    ratios: {
      requestsToKubeletPercent: percentOf(requestsBase, layers.kubeletAllocatable),
      requestsToRealPercent: percentOf(requestsBase, layers.realAllocatable),
      limitsToCapacityPercent: percentOf(limitsBase, capacityBase),
      cgroupUsageToCapacityPercent: percentOf(cgroupStats.usage ?? 0n, capacityBase),
    },
  };
}

export function buildResourceLedger(context) {
  const names = new Set();
  for (const map of [
    context.capacity.bases,
    context.kubeReserved.bases,
    context.systemReserved.bases,
    context.reportedAllocatable.bases,
    context.podAgg.totals.requests,
    context.podAgg.totals.limits,
    context.podAgg.totals.usage,
  ]) {
    for (const key of map.keys()) {
      names.add(key);
    }
  }
  for (const resource of context.cgroup.hugepages.keys()) {
    names.add(resource);
  }

  const resources = {};
  for (const resource of [...names].sort(compareResourceNames)) {
    resources[resource] = buildResourceEntry(resource, context);
  }
  return resources;
}
