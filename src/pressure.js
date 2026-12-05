// 把归一化 eviction 阈值与 cgroup 实测 available/inodes 对照，
// 输出已触发/临近的压力信号与需要回收的缺口。

import { quantityView } from './quantity.js';

function currentFor(meta, cgroup) {
  switch (meta.scope) {
    case 'memory':
      return cgroup.memory.available;
    case 'nodefs':
      return meta.metric === 'inodesFree' ? cgroup.nodefs?.inodesFree ?? null : cgroup.nodefs?.available ?? null;
    case 'imagefs':
      return meta.metric === 'inodesFree' ? cgroup.imagefs?.inodesFree ?? null : cgroup.imagefs?.available ?? null;
    case 'pid':
      if (cgroup.pid.available !== null) {
        return cgroup.pid.available;
      }
      if (cgroup.pid.max !== null && cgroup.pid.current !== null) {
        return cgroup.pid.max - cgroup.pid.current;
      }
      return null;
    default:
      return null;
  }
}

function evaluateThresholdSignal(threshold, cgroup) {
  const { meta } = threshold;
  const thresholdBase = threshold.base;
  const currentBase = currentFor(meta, cgroup);

  const signal = {
    key: threshold.key,
    label: meta.label ?? threshold.key,
    resource: meta.resource,
    kind: threshold.kind,
    operator: threshold.operator,
    rawThreshold: threshold.raw,
    threshold: thresholdBase === null ? null : quantityView(thresholdBase, threshold.kind, threshold.raw),
    current: currentBase === null ? null : quantityView(currentBase, threshold.kind),
    status: 'unknown',
    deficit: null,
    parseError: threshold.parseError,
  };

  if (thresholdBase === null || currentBase === null) {
    return signal;
  }
  if (currentBase < thresholdBase) {
    signal.status = 'breached';
    signal.deficit = quantityView(thresholdBase - currentBase, threshold.kind);
  } else if (currentBase * 4n < thresholdBase * 5n) {
    // 可用量不到阈值的 1.25 倍视为临近
    signal.status = 'near';
    signal.deficit = quantityView(0n, threshold.kind);
  } else {
    signal.status = 'ok';
    signal.deficit = quantityView(0n, threshold.kind);
  }
  return signal;
}

function syntheticPressureSignals(cgroup) {
  const signals = [];
  if (cgroup.pressure.memory) {
    signals.push({
      key: 'cgroup.pressure.memory',
      label: 'cgroup 上报内存压力 MemoryPressure',
      resource: 'memory',
      kind: 'bytes',
      threshold: null,
      current: null,
      status: 'breached',
      deficit: null,
      synthetic: true,
    });
  }
  if (cgroup.pressure.disk) {
    signals.push({
      key: 'cgroup.pressure.disk',
      label: 'cgroup 上报磁盘压力 DiskPressure',
      resource: 'ephemeral-storage',
      kind: 'bytes',
      threshold: null,
      current: null,
      status: 'breached',
      deficit: null,
      synthetic: true,
    });
  }
  if (cgroup.pressure.pid) {
    signals.push({
      key: 'cgroup.pressure.pid',
      label: 'cgroup 上报 PID 压力 PIDPressure',
      resource: 'pid',
      kind: 'count',
      threshold: null,
      current: null,
      status: 'breached',
      deficit: null,
      synthetic: true,
    });
  }
  return signals;
}

export function evaluatePressure(thresholds, cgroup) {
  const thresholdSignals = thresholds
    .filter((threshold) => !threshold.parseError)
    .map((threshold) => evaluateThresholdSignal(threshold, cgroup));
  const synthetic = syntheticPressureSignals(cgroup);
  const signals = [...thresholdSignals, ...synthetic];
  return {
    signals,
    active: signals.filter((signal) => signal.status === 'breached'),
    near: signals.filter((signal) => signal.status === 'near'),
  };
}
