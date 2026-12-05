// Pod 资源声明聚合与 QoS 分类。
// 输入支持两种写法：
//   pod.requests / pod.limits / pod.usage：资源名 -> Quantity 字符串（推荐）
//   pod.containers: [{ requests, limits, usage }]：逐容器声明后求和

import { parseResourceValue, tryParseQuantity } from './quantity.js';

const TERMINAL_PHASES = new Set(['Succeeded', 'Failed']);

function mergeResourceMaps(maps, errors) {
  const merged = new Map();
  for (const map of maps) {
    if (!map) {
      continue;
    }
    for (const [resource, raw] of Object.entries(map)) {
      if (raw === undefined || raw === null) {
        continue;
      }
      const parsed = tryParseQuantity(raw, resource);
      if (!parsed.ok) {
        errors?.push({ resource, raw, message: parsed.error });
        continue;
      }
      merged.set(resource, (merged.get(resource) ?? 0n) + parsed.base);
    }
  }
  return merged;
}

export function podResourceMap(pod, field, errors) {
  if (pod[field] && typeof pod[field] === 'object') {
    return mergeResourceMaps([pod[field]], errors);
  }
  const containers = Array.isArray(pod.containers) ? pod.containers : [];
  const initContainers = Array.isArray(pod.initContainers) ? pod.initContainers : [];
  return mergeResourceMaps([
    ...containers.map((container) => container[field]),
    ...initContainers.map((container) => container[field]),
  ], errors);
}

function mapsEqualAsQuantity(requests, limits, resource) {
  const requestRaw = requests.get(resource);
  const limitRaw = limits.get(resource);
  if (requestRaw === undefined || limitRaw === undefined) {
    return false;
  }
  const requestParsed = tryParseQuantity(requestRaw, resource);
  const limitParsed = tryParseQuantity(limitRaw, resource);
  if (requestParsed.ok && limitParsed.ok) {
    return requestParsed.base === limitParsed.base;
  }
  return String(requestRaw) === String(limitRaw);
}

/**
 * 计算 QoS 等级（对齐 Kubernetes QoS 语义的简化实现）：
 * - 所有容器对 cpu 与 memory 都设置且 requests==limits -> Guaranteed
 * - 至少一个资源有 request -> Burstable
 * - 没有任何 request -> BestEffort
 * 显式 pod.qosClass 优先。
 */
export function classifyQos(pod, maps) {
  if (pod.qosClass === 'Guaranteed' || pod.qosClass === 'Burstable' || pod.qosClass === 'BestEffort') {
    return pod.qosClass;
  }
  const { requests, limits } = maps;
  if (requests.size === 0) {
    return 'BestEffort';
  }
  const containers = Array.isArray(pod.containers) && pod.containers.length > 0
    ? pod.containers
    : [{}];
  const guaranteed = containers.every((container) => {
    const containerRequests = container.requests ?? pod.requests ?? {};
    const containerLimits = container.limits ?? pod.limits ?? {};
    for (const resource of ['cpu', 'memory']) {
      const hasRequest = containerRequests[resource] !== undefined && containerRequests[resource] !== null;
      const hasLimit = containerLimits[resource] !== undefined && containerLimits[resource] !== null;
      if (!hasRequest || !hasLimit) {
        return false;
      }
      const equal = mapsEqualAsQuantity(
        new Map(Object.entries(containerRequests).map(([key, value]) => [key, value])),
        new Map(Object.entries(containerLimits).map(([key, value]) => [key, value])),
        resource,
      );
      if (!equal) {
        return false;
      }
    }
    return true;
  });
  return guaranteed ? 'Guaranteed' : 'Burstable';
}

export function podProtection(pod) {
  const reasons = [];
  if (pod.namespace === 'kube-system') {
    reasons.push('位于 kube-system 命名空间');
  }
  const priorityClassName = pod.priorityClassName ?? '';
  if (priorityClassName.startsWith('system-')) {
    reasons.push(`优先级类 ${priorityClassName}`);
  }
  const annotations = pod.annotations ?? {};
  if (annotations['kubernetes.io/config.mirror'] || pod.mirror === true || pod.static === true) {
    reasons.push('静态/Mirror Pod，不由调度器与普通驱逐流程管理');
  }
  return { protected: reasons.length > 0, reasons };
}

export function isTerminalPod(pod) {
  return TERMINAL_PHASES.has(pod.phase);
}

/** 聚合节点上全部 Pod 的 requests/limits/usage，并保留每个 Pod 的解析结果。 */
export function aggregatePods(pods = []) {
  const totals = {
    requests: new Map(),
    limits: new Map(),
    usage: new Map(),
  };
  const byPod = [];
  const parseErrors = [];

  for (const pod of pods) {
    const podErrors = [];
    const requests = podResourceMap(pod, 'requests', podErrors);
    const limits = podResourceMap(pod, 'limits', podErrors);
    const usage = podResourceMap(pod, 'usage', podErrors);
    for (const error of podErrors) {
      parseErrors.push({ pod: pod.name ?? 'unnamed-pod', namespace: pod.namespace ?? 'default', ...error });
    }
    const qosClass = classifyQos(pod, { requests, limits });
    const protection = podProtection(pod);

    for (const [resource, base] of requests) {
      totals.requests.set(resource, (totals.requests.get(resource) ?? 0n) + base);
    }
    for (const [resource, base] of limits) {
      totals.limits.set(resource, (totals.limits.get(resource) ?? 0n) + base);
    }
    for (const [resource, base] of usage) {
      totals.usage.set(resource, (totals.usage.get(resource) ?? 0n) + base);
    }

    byPod.push({
      name: pod.name ?? 'unnamed-pod',
      namespace: pod.namespace ?? 'default',
      uid: pod.uid ?? null,
      phase: pod.phase ?? 'Running',
      qosClass,
      priority: typeof pod.priority === 'number' ? pod.priority : 0,
      priorityClassName: pod.priorityClassName ?? null,
      node: pod.node ?? null,
      ...protection,
      evictable: !isTerminalPod(pod) && !protection.reasons.some((reason) => reason.includes('静态/Mirror')),
      requests,
      limits,
      usage,
      // 驱逐时实际可回收量：优先 cgroup 实测用量，缺失时退回 request。
      reclaim: new Map(
        [...new Set([...usage.keys(), ...requests.keys()])].map((resource) => [
          resource,
          usage.get(resource) ?? requests.get(resource) ?? 0n,
        ]),
      ),
    });
  }

  return {
    count: pods.length,
    runningCount: byPod.filter((pod) => !isTerminalPod({ phase: pod.phase })).length,
    totals,
    byPod,
    parseErrors,
  };
}

export function sumResourceMaps(maps) {
  const merged = new Map();
  for (const map of maps) {
    for (const [resource, base] of map) {
      merged.set(resource, (merged.get(resource) ?? 0n) + base);
    }
  }
  return merged;
}

export { parseResourceValue };
