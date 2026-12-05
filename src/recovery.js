// 恢复顺序：按 Kubernetes 驱逐优先级思路对 Pod 排序，
// 并贪心模拟逐个驱逐直到压力缺口/超额分配被补齐。

import { kindOfResource, quantityView, formatQuantity } from './quantity.js';

const QOS_TIER = { BestEffort: 0, Burstable: 1, Guaranteed: 2 };

const PRESSURE_RESOURCE_PRIORITY = ['memory', 'ephemeral-storage', 'pid'];

function pressureResourceOf(activeSignals) {
  for (const resource of PRESSURE_RESOURCE_PRIORITY) {
    if (activeSignals.some((signal) => signal.resource === resource && signal.status === 'breached')) {
      return resource;
    }
  }
  return activeSignals[0]?.resource ?? 'memory';
}

/**
 * 汇总恢复目标量：取「Pod requests 相对真实 Allocatable 的超额」与
 * 「cgroup 实测可用量低于 eviction 底线的缺口」的较大值。
 */
export function buildRecoveryTargets(overcommitments, pressure) {
  const targets = new Map();
  const sources = new Map();

  const addTarget = (resource, amount, source) => {
    if (!(amount > 0n)) {
      return;
    }
    const current = targets.get(resource) ?? 0n;
    if (amount > current) {
      targets.set(resource, amount);
      sources.set(resource, source);
    }
  };

  for (const finding of overcommitments) {
    if (finding.code === 'OVERCOMMIT_REQUESTS_VS_REAL_ALLOCATABLE' ||
        finding.code === 'OVERCOMMIT_REQUESTS_VS_KUBELET_ALLOCATABLE') {
      addTarget(finding.resource, BigInt(finding.excess.base), `overcommit:${finding.code}`);
    }
  }

  for (const signal of pressure.active) {
    if (signal.deficit?.base) {
      // 只把与调度资源同量纲的缺口纳入 Pod 回收向量；
      // inode 计数等维度保留在压力信号报告中，避免字节/计数混算。
      if (signal.kind === kindOfResource(signal.resource)) {
        addTarget(signal.resource, BigInt(signal.deficit.base), `pressure:${signal.key}`);
      }
    }
  }

  return { targets, sources };
}

function rankCandidates(podAgg, pressureResource) {
  const ranked = podAgg.byPod
    .filter((pod) => pod.phase !== 'Succeeded' && pod.phase !== 'Failed')
    .map((pod) => {
      const usageBase = pod.usage.get(pressureResource) ?? 0n;
      const requestBase = pod.requests.get(pressureResource) ?? 0n;
      const excessUsage = usageBase > requestBase ? usageBase - requestBase : 0n;
      const primaryReclaim = pod.reclaim.get(pressureResource) ?? 0n;
      return { pod, qosTier: QOS_TIER[pod.qosClass] ?? 1, excessUsage, primaryReclaim };
    })
    .sort((a, b) => {
      if (a.qosTier !== b.qosTier) {
        return a.qosTier - b.qosTier;
      }
      const protectedA = a.pod.protected ? 1 : 0;
      const protectedB = b.pod.protected ? 1 : 0;
      if (protectedA !== protectedB) {
        return protectedA - protectedB;
      }
      if (a.excessUsage !== b.excessUsage) {
        return a.excessUsage > b.excessUsage ? -1 : 1;
      }
      if (a.primaryReclaim !== b.primaryReclaim) {
        return a.primaryReclaim > b.primaryReclaim ? -1 : 1;
      }
      if (a.pod.priority !== b.pod.priority) {
        return a.pod.priority - b.pod.priority;
      }
      return a.pod.name < b.pod.name ? -1 : a.pod.name > b.pod.name ? 1 : 0;
    });

  return ranked;
}

function buildReclaimViews(pod, resources) {
  const reclaim = {};
  for (const resource of resources) {
    const base = pod.reclaim.get(resource) ?? 0n;
    reclaim[resource] = quantityView(base, kindOfResource(resource));
  }
  return reclaim;
}

/**
 * 生成恢复顺序与贪心驱逐计划。
 * @returns {{ order: Array, excluded: Array, plan: object }}
 */
export function buildRecoveryPlan({ podAgg, pressure, overcommitments }) {
  const pressureResource = pressureResourceOf(pressure.active);
  const { targets, sources } = buildRecoveryTargets(overcommitments, pressure);
  const targetResources = [...targets.keys()];
  const ranked = rankCandidates(podAgg, pressureResource);

  const order = [];
  const excluded = [];
  let rank = 0;

  for (const item of ranked) {
    const { pod } = item;
    if (!pod.evictable) {
      excluded.push({
        name: pod.name,
        namespace: pod.namespace,
        qosClass: pod.qosClass,
        reason: pod.reasons.join('；') || '不可驱逐状态',
      });
      continue;
    }
    rank += 1;
    const rationale = [`QoS=${pod.qosClass}（${pod.qosClass === 'BestEffort' ? '无 request，最先回收' : pod.qosClass === 'Burstable' ? '按实测超额/用量排序' : 'requests=limits，最后考虑'}）`];
    const usageBase = pod.usage.get(pressureResource) ?? 0n;
    const requestBase = pod.requests.get(pressureResource) ?? 0n;
    if (usageBase > requestBase) {
      rationale.push(
        `${pressureResource} 实测 ${formatQuantity(usageBase, kindOfResource(pressureResource))} 超过 request ${formatQuantity(requestBase, kindOfResource(pressureResource))}`,
      );
    }
    rationale.push(
      `驱逐可回收 ${pressureResource} 约 ${formatQuantity(item.primaryReclaim, kindOfResource(pressureResource))}（按 cgroup 用量优先，缺失时按 request）`,
    );
    if (pod.protected) {
      rationale.push(` advisory 保护：${pod.reasons.join('；')}，建议作为最后手段`);
    }

    order.push({
      rank,
      name: pod.name,
      namespace: pod.namespace,
      qosClass: pod.qosClass,
      priority: pod.priority,
      priorityClassName: pod.priorityClassName,
      protected: pod.protected,
      protectedReasons: pod.reasons,
      pressureResource,
      reasons: rationale,
      reclaim: buildReclaimViews(pod, targetResources.length > 0 ? targetResources : [...pod.reclaim.keys()]),
    });
  }

  const targetViews = {};
  for (const [resource, amount] of targets) {
    targetViews[resource] = {
      target: quantityView(amount, kindOfResource(resource)),
      source: sources.get(resource) ?? null,
    };
  }

  const cumulative = new Map(targetResources.map((resource) => [resource, 0n]));
  const steps = [];
  let coveredAll = targetResources.length === 0;

  for (const candidate of order) {
    if (coveredAll) {
      break;
    }
    const internal = ranked.find((item) => item.pod.name === candidate.name && item.pod.namespace === candidate.namespace);
    const pod = internal.pod;
    const previouslyCovered = new Set(
      targetResources.filter((resource) => cumulative.get(resource) >= targets.get(resource)),
    );

    const stepReclaims = {};
    for (const resource of targetResources) {
      const reclaimBase = pod.reclaim.get(resource) ?? 0n;
      cumulative.set(resource, cumulative.get(resource) + reclaimBase);
      stepReclaims[resource] = quantityView(reclaimBase, kindOfResource(resource));
    }

    const newlyCovered = targetResources.filter(
      (resource) =>
        cumulative.get(resource) >= targets.get(resource) && !previouslyCovered.has(resource),
    );

    steps.push({
      order: steps.length + 1,
      pod: candidate.name,
      namespace: candidate.namespace,
      qosClass: candidate.qosClass,
      reclaims: stepReclaims,
      cumulative: Object.fromEntries(
        targetResources.map((resource) => [resource, quantityView(cumulative.get(resource), kindOfResource(resource))]),
      ),
      remaining: Object.fromEntries(
        targetResources.map((resource) => {
          const gap = targets.get(resource) - cumulative.get(resource);
          return [resource, quantityView(gap > 0n ? gap : 0n, kindOfResource(resource))];
        }),
      ),
      newlyCovered,
    });

    coveredAll = targetResources.every((resource) => cumulative.get(resource) >= targets.get(resource));
  }

  const unresolved = targetResources
    .map((resource) => {
      const gap = targets.get(resource) - cumulative.get(resource);
      return {
        resource,
        target: quantityView(targets.get(resource), kindOfResource(resource)),
        reclaimed: quantityView(cumulative.get(resource), kindOfResource(resource)),
        gap: quantityView(gap > 0n ? gap : 0n, kindOfResource(resource)),
        covered: gap <= 0n,
      };
    })
    .filter((item) => !item.covered);

  return {
    order,
    excluded,
    plan: {
      targets: targetViews,
      steps,
      evictedPods: steps.map((step) => `${step.namespace}/${step.pod}`),
      covered: coveredAll,
      unresolved,
      message:
        targetResources.length === 0
          ? '当前没有需要回收的压力缺口或超额分配，无需驱逐 Pod。'
          : coveredAll
            ? `按顺序驱逐 ${steps.length} 个 Pod 后可覆盖全部恢复目标。`
            : `按排序驱逐全部可驱逐 Pod 后仍有 ${unresolved.length} 个资源缺口，需要扩容、修正阈值或调整预留。`,
    },
  };
}

export function buildRemediation({ issues, pressure, recovery }) {
  const actions = [];
  let order = 1;
  const thresholdErrors = issues.filter((issue) => issue.category === 'threshold' && issue.severity === 'error');
  const configErrors = issues.filter((issue) => ['reserved', 'allocatable', 'quantity', 'cgroup'].includes(issue.category) && issue.severity === 'error');

  actions.push({
    order: order++,
    action: 'cordon',
    title: '暂停调度',
    detail: '先将节点标记为不可调度（cordon）或在调度器侧摘除，避免继续把 Pod 分配到已重叠的预留带。',
  });

  if (pressure.active.length > 0) {
    actions.push({
      order: order++,
      action: 'evict',
      title: '按恢复顺序驱逐',
      detail: `当前活跃压力信号：${pressure.active.map((signal) => signal.key).join(', ')}。按 recovery.order 先 BestEffort、再 Burstable 超额 Pod、最后 Guaranteed/系统 Pod 执行驱逐；贪心计划：${recovery.plan.message}`,
    });
  }

  actions.push({
    order: order++,
    action: 'fix-threshold',
    title: thresholdErrors.length > 0 ? '修正错误 eviction 阈值' : '复核 eviction 阈值与重叠',
    detail:
      thresholdErrors.length > 0
        ? `共 ${thresholdErrors.length} 个阈值错误：${thresholdErrors.map((issue) => issue.code).join(', ')}。核对单位（CPU 用 m/核，内存用 Ki/Mi/Gi 或 K/M/G，勿写 GB/MB）、百分比范围与文件系统总量。`
        : '阈值本身可解析且未越界，但仍需确认 eviction 底线与 kube/system 预留的叠加关系，避免底线侵蚀调度上限。',
  });

  if (configErrors.length > 0) {
    actions.push({
      order: order++,
      action: 'fix-reserved',
      title: '消除预留与阈值重叠',
      detail: `修正 ${configErrors.map((issue) => issue.code).join(', ')}；以报告中的 realAllocatable（capacity - kube/system reserved - eviction floor）作为调度上限，或下调重叠的预留/阈值。`,
    });
  } else {
    actions.push({
      order: order++,
      action: 'align-allocatable',
      title: '对齐调度上限',
      detail: '把真实 Allocatable 同步到调度边界：若无法修改 kubelet 扣除 eviction-hard 的行为，应在调度/配额层按 realAllocatable 收紧 requests 总和。',
    });
  }

  actions.push({
    order: order++,
    action: 'observe-uncordon',
    title: '观察后恢复',
    detail: '确认 cgroup available/inodes/pid 回到阈值之上且无 MemoryPressure/DiskPressure，再 uncordon 并恢复调度。',
  });

  return actions;
}
