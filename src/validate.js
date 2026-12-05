// 配置校验：预留超容量、eviction 阈值非法/越界/与预留重叠、
// kubelet 上报 Allocatable 与 capacity-reserved 不一致等。

import { formatQuantity } from './quantity.js';
import { denominatorFor } from './cgroup.js';

function issue(code, severity, category, message, details = {}) {
  return { code, severity, category, message, ...details };
}

/**
 * @param {object} args
 * @param {object} args.parsed  { capacity, kubeReserved, systemReserved, reportedAllocatable }
 *        每个 map 形如 { bases: Map<resource, bigint>, raw: Map<resource, unknown> }
 * @param {Array} args.thresholds normalizeEvictionThresholds 的结果
 * @param {object} args.ledger buildResourceLedger 的结果
 * @param {object} args.cgroup normalizeCgroup 的结果
 * @param {Array} args.parseIssues 解析阶段已收集的 quantity 错误
 */
export function collectConfigIssues({ parsed, thresholds, ledger, cgroup, parseIssues = [] }) {
  const issues = [...parseIssues];
  const capacityBases = parsed.capacity.bases;

  for (const threshold of thresholds) {
    const { key, meta, raw } = threshold;
    const label = meta.label ?? key;

    if (threshold.parseError) {
      issues.push(
        issue(
          'EVICTION_THRESHOLD_INVALID',
          'error',
          'threshold',
          `eviction-hard ${key}=${JSON.stringify(raw)} 无法解析：${threshold.parseError}`,
          { signal: key, raw, resource: meta.resource },
        ),
      );
      continue;
    }

    if (threshold.percent !== null && (threshold.percent < 0 || threshold.percent > 100)) {
      issues.push(
        issue(
          'EVICTION_PERCENT_OUT_OF_RANGE',
          'error',
          'threshold',
          `eviction-hard ${key}=${JSON.stringify(raw)} 百分比越界（${threshold.percent}%），必须在 0~100 之间`,
          { signal: key, raw, percent: threshold.percent, resource: meta.resource },
        ),
      );
    }

    if (threshold.percent !== null && threshold.base === null) {
      issues.push(
        issue(
          'EVICTION_PERCENT_NO_DENOMINATOR',
          'warning',
          'threshold',
          `eviction-hard ${key}=${JSON.stringify(raw)} 是百分比，但缺少对应总量（capacity 或 cgroup 文件系统/inode/PID 总量），无法换算绝对底线`,
          { signal: key, raw, resource: meta.resource },
        ),
      );
    }

    if (!meta.known) {
      issues.push(
        issue(
          'UNKNOWN_EVICTION_SIGNAL',
          'warning',
          'threshold',
          `eviction-hard 信号 ${key} 不是 kubelet 标准信号，按资源 ${meta.resource} 的直接底线处理`,
          { signal: key, resource: meta.resource },
        ),
      );
    }

    if (threshold.base !== null) {
      if (threshold.base <= 0n) {
        issues.push(
          issue(
            'EVICTION_THRESHOLD_NON_POSITIVE',
            'error',
            'threshold',
            `eviction-hard ${key}=${JSON.stringify(raw)} 换算后为 ${formatQuantity(threshold.base, threshold.kind)}，可用量底线必须为正`,
            { signal: key, raw, resource: meta.resource, base: threshold.base.toString() },
          ),
        );
      }

      const denominator = threshold.percent !== null
        ? threshold.denominator
        : denominatorFor(meta, cgroup, capacityBases);

      if (denominator > 0n && threshold.base > denominator) {
        issues.push(
          issue(
            'EVICTION_THRESHOLD_EXCEEDS_CAPACITY',
            'error',
            'threshold',
            `eviction-hard ${key}=${JSON.stringify(raw)} 换算为 ${formatQuantity(threshold.base, threshold.kind)}，超过对应总量 ${formatQuantity(denominator, threshold.kind)}；节点会持续满足驱逐条件`,
            {
              signal: key,
              raw,
              resource: meta.resource,
              base: threshold.base.toString(),
              denominator: denominator.toString(),
            },
          ),
        );
      } else if (denominator > 0n && threshold.base * 4n > denominator) {
        issues.push(
          issue(
            'EVICTION_THRESHOLD_HIGH',
            'warning',
            'threshold',
            `eviction-hard ${key}=${JSON.stringify(raw)} 占总量 ${((Number(threshold.base * 10000n / denominator)) / 100).toFixed(2)}%，阈值偏高可能导致过早驱逐`,
            { signal: key, raw, resource: meta.resource, base: threshold.base.toString(), denominator: denominator.toString() },
          ),
        );
      }
    }
  }

  for (const entry of Object.values(ledger)) {
    const capacityBase = BigInt(entry.capacity.base);
    const reservedBase = BigInt(entry.reservedTotal.base);
    const floorBase = entry.evictionFloor ? BigInt(entry.evictionFloor.base) : 0n;
    const resource = entry.resource;

    if (capacityBase > 0n && reservedBase > capacityBase) {
      issues.push(
        issue(
          'RESERVED_EXCEEDS_CAPACITY',
          'error',
          'reserved',
          `${resource}: kube-reserved + system-reserved = ${entry.reservedTotal.display}，超过容量 ${entry.capacity.display}（超出 ${formatQuantity(reservedBase - capacityBase, entry.kind)}）`,
          { resource, overlap: (reservedBase - capacityBase).toString() },
        ),
      );
    }

    if (floorBase > 0n) {
      if (reservedBase + floorBase > capacityBase) {
        const overlap = reservedBase + floorBase - capacityBase;
        issues.push(
          issue(
            'EVICTION_FLOOR_ENGULFS_ALLOCATABLE',
            'error',
            'threshold',
            `${resource}: eviction 底线 ${entry.evictionFloor.display} 与预留 ${entry.reservedTotal.display} 之和超过容量 ${entry.capacity.display}（重叠/缺口 ${formatQuantity(overlap, entry.kind)}）；即使没有 Pod，守护进程用满预留后也会触发驱逐`,
            { resource, overlap: overlap.toString(), floor: floorBase.toString(), reserved: reservedBase.toString(), capacity: capacityBase.toString() },
          ),
        );
      } else {
        issues.push(
          issue(
            'EVICTION_FLOOR_OVERLAPS_ALLOCATABLE',
            'warning',
            'threshold',
            `${resource}: kubelet Allocatable ${entry.kubeletAllocatable.display} 未扣除 eviction 底线 ${entry.evictionFloor.display}；三者叠加后真实可调度上限为 ${entry.realAllocatable.display}，调度到 Allocatable 上限会吃掉驱逐保护带`,
            {
              resource,
              overlapAmount: floorBase.toString(),
              kubeletAllocatable: entry.kubeletAllocatable.base,
              realAllocatable: entry.realAllocatable.base,
            },
          ),
        );
      }
    }

    if (entry.reportedAllocatable !== null) {
      const reportedBase = BigInt(entry.reportedAllocatable.base);
      const expectedSigned = BigInt(entry.kubeletAllocatableSignedBase);
      if (reportedBase !== expectedSigned) {
        issues.push(
          issue(
            'ALLOCATABLE_MISMATCH',
            'warning',
            'allocatable',
            `${resource}: 节点上报 Allocatable ${entry.reportedAllocatable.display} 与 capacity - kube/system reserved 计算值 ${formatQuantity(expectedSigned > 0n ? expectedSigned : 0n, entry.kind)} 不一致`,
            {
              resource,
              reported: entry.reportedAllocatable.base,
              expected: expectedSigned.toString(),
            },
          ),
        );
      }
    }
  }

  for (const error of cgroup.parseErrors ?? []) {
    issues.push(
      issue(
        'INVALID_CGROUP_QUANTITY',
        'error',
        'cgroup',
        `cgroup 字段 ${error.label}=${JSON.stringify(error.raw)} 无法解析：${error.message}`,
        { field: error.label, raw: error.raw },
      ),
    );
  }

  return issues;
}
