// 超额分配检测：Pod requests/limits 对比真实 Allocatable、kubelet Allocatable
// 与容量；以及 Pod 数量对比 capacity.pods。

import { quantityView } from './quantity.js';

export function buildOvercommitments(resources, podAgg) {
  const findings = [];

  for (const entry of Object.values(resources)) {
    const resource = entry.resource;
    const kind = entry.kind;
    const requested = BigInt(entry.podRequests.base);
    const realCeiling = BigInt(entry.realAllocatable.base);
    const kubeletCeiling = BigInt(entry.kubeletAllocatable.base);
    const capacity = BigInt(entry.capacity.base);
    const limited = BigInt(entry.podLimits.base);

    if (requested > realCeiling) {
      const excess = requested - realCeiling;
      findings.push({
        code: 'OVERCOMMIT_REQUESTS_VS_REAL_ALLOCATABLE',
        severity: 'error',
        category: 'overcommit',
        resource,
        kind,
        message: `${resource}: Pod requests 合计 ${entry.podRequests.display} 超过真实 Allocatable ${entry.realAllocatable.display}，超额 ${quantityView(excess, kind).display}（占真实上限 ${entry.ratios.requestsToRealPercent ?? '—'}%）`,
        allocated: entry.podRequests,
        ceiling: entry.realAllocatable,
        kubeletCeiling: entry.kubeletAllocatable,
        excess: quantityView(excess, kind),
        percentOfReal: entry.ratios.requestsToRealPercent,
      });
    } else if (requested > kubeletCeiling) {
      const excess = requested - kubeletCeiling;
      findings.push({
        code: 'OVERCOMMIT_REQUESTS_VS_KUBELET_ALLOCATABLE',
        severity: 'error',
        category: 'overcommit',
        resource,
        kind,
        message: `${resource}: Pod requests 合计 ${entry.podRequests.display} 超过 kubelet Allocatable ${entry.kubeletAllocatable.display}，超额 ${quantityView(excess, kind).display}`,
        allocated: entry.podRequests,
        ceiling: entry.kubeletAllocatable,
        excess: quantityView(excess, kind),
        percentOfReal: entry.ratios.requestsToKubeletPercent,
      });
    }

    if (capacity > 0n && limited > capacity) {
      const excess = limited - capacity;
      findings.push({
        code: 'LIMITS_OVER_CAPACITY',
        severity: kind === 'cpu' ? 'warning' : 'error',
        category: 'overcommit',
        resource,
        kind,
        message: `${resource}: Pod limits 合计 ${entry.podLimits.display} 超过节点容量 ${entry.capacity.display}，超出 ${quantityView(excess, kind).display}${kind === 'cpu' ? '（CPU limits 超卖常见，关注节流）' : '（内存/存储 limit 超卖有 OOM/驱逐风险）'}`,
        allocated: entry.podLimits,
        ceiling: entry.capacity,
        excess: quantityView(excess, kind),
        percentOfCapacity: entry.ratios.limitsToCapacityPercent,
      });
    }
  }

  const podsEntry = resources.pods;
  if (podsEntry && BigInt(podsEntry.capacity.base) > 0n) {
    const podCapacity = BigInt(podsEntry.capacity.base);
    if (podAgg.runningCount > podCapacity) {
      findings.push({
        code: 'POD_COUNT_OVER_CAPACITY',
        severity: 'error',
        category: 'overcommit',
        resource: 'pods',
        kind: 'count',
        message: `运行中 Pod 数 ${podAgg.runningCount} 超过 capacity.pods ${podsEntry.capacity.display}`,
        allocated: quantityView(BigInt(podAgg.runningCount), 'count'),
        ceiling: podsEntry.capacity,
        excess: quantityView(BigInt(podAgg.runningCount) - podCapacity, 'count'),
      });
    }
  }

  return findings;
}
