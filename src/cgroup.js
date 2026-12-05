// cgroup / 文件系统 / PID 快照归一化。
// 输入是离线采集的快照（例如从 node 状态、cgroupfs 或监控导出的 JSON），
// 本模块不访问节点、不读取 /sys/fs/cgroup。

import { tryParseQuantity } from './quantity.js';

function parseField(value, kind, errors, label) {
  if (value === undefined || value === null) {
    return null;
  }
  const result = tryParseQuantity(value, kind);
  if (!result.ok) {
    errors.push({ label, raw: value, message: result.error });
    return null;
  }
  return result.base;
}

function normalizeFs(fs, errors, label) {
  if (!fs || typeof fs !== 'object') {
    return null;
  }
  return {
    capacity: parseField(fs.capacity, 'bytes', errors, `${label}.capacity`),
    available: parseField(fs.available, 'bytes', errors, `${label}.available`),
    used: parseField(fs.used, 'bytes', errors, `${label}.used`),
    inodesTotal: parseField(fs.inodesTotal, 'count', errors, `${label}.inodesTotal`),
    inodesFree: parseField(fs.inodesFree, 'count', errors, `${label}.inodesFree`),
  };
}

/**
 * 归一化 cgroup 快照。所有数值字段都接受 Kubernetes Quantity 字符串或数字。
 * 返回的 BigInt 字段在缺失/非法时为 null，解析错误收集到 errors。
 */
export function normalizeCgroup(cgroup = {}) {
  const errors = [];
  const cpu = cgroup.cpu
    ? { usage: parseField(cgroup.cpu.usage ?? cgroup.cpu.usageCores, 'cpu', errors, 'cgroup.cpu.usage') }
    : { usage: null };

  const memory = cgroup.memory
    ? {
        capacity: parseField(cgroup.memory.capacity, 'bytes', errors, 'cgroup.memory.capacity'),
        usage: parseField(cgroup.memory.usage ?? cgroup.memory.usageBytes, 'bytes', errors, 'cgroup.memory.usage'),
        workingSet: parseField(cgroup.memory.workingSet ?? cgroup.memory.workingSetBytes, 'bytes', errors, 'cgroup.memory.workingSet'),
        available: parseField(cgroup.memory.available ?? cgroup.memory.availableBytes, 'bytes', errors, 'cgroup.memory.available'),
      }
    : { capacity: null, usage: null, workingSet: null, available: null };

  const nodefs = normalizeFs(cgroup.nodefs, errors, 'cgroup.nodefs');
  const imagefs = normalizeFs(cgroup.imagefs, errors, 'cgroup.imagefs');

  const pid = cgroup.pid
    ? {
        max: parseField(cgroup.pid.max ?? cgroup.pid.limit, 'count', errors, 'cgroup.pid.max'),
        current: parseField(cgroup.pid.current ?? cgroup.pid.usage, 'count', errors, 'cgroup.pid.current'),
        available: parseField(cgroup.pid.available, 'count', errors, 'cgroup.pid.available'),
      }
    : { max: null, current: null, available: null };

  const hugepages = new Map();
  if (cgroup.hugepages && typeof cgroup.hugepages === 'object') {
    for (const [resource, stats] of Object.entries(cgroup.hugepages)) {
      if (!stats || typeof stats !== 'object') {
        continue;
      }
      hugepages.set(resource, {
        capacity: parseField(stats.capacity, 'bytes', errors, `cgroup.hugepages.${resource}.capacity`),
        usage: parseField(stats.usage, 'bytes', errors, `cgroup.hugepages.${resource}.usage`),
        available: parseField(stats.available, 'bytes', errors, `cgroup.hugepages.${resource}.available`),
      });
    }
  }

  return {
    cpu,
    memory,
    nodefs,
    imagefs,
    pid,
    hugepages,
    pressure: {
      memory: Boolean(cgroup.pressure?.memory),
      disk: Boolean(cgroup.pressure?.disk ?? cgroup.pressure?.diskPressure),
      pid: Boolean(cgroup.pressure?.pid ?? cgroup.pressure?.pidPressure),
    },
    parseErrors: errors,
  };
}

/** 为 eviction 百分比阈值提供分母（优先 cgroup 文件系统总量，回退节点 capacity）。 */
export function denominatorFor(meta, cgroup, capacity) {
  const capGet = (resource) => capacity.get(resource) ?? 0n;
  switch (meta.scope) {
    case 'memory':
      return cgroup.memory.capacity ?? capGet('memory');
    case 'nodefs':
      if (meta.metric === 'inodesFree') {
        return cgroup.nodefs?.inodesTotal ?? 0n;
      }
      return cgroup.nodefs?.capacity ?? capGet('ephemeral-storage');
    case 'imagefs':
      if (meta.metric === 'inodesFree') {
        return cgroup.imagefs?.inodesTotal ?? 0n;
      }
      return cgroup.imagefs?.capacity ?? capGet('ephemeral-storage');
    case 'pid':
      return cgroup.pid.max ?? 0n;
    default:
      return capGet(meta.resource);
  }
}

/** 把 cgroup 状态映射到调度资源账本的 usage/available/capacity 视图。 */
export function cgroupForResource(resource, cgroup) {
  if (resource === 'cpu') {
    return { usage: cgroup.cpu.usage, workingSet: null, available: null, capacity: null };
  }
  if (resource === 'memory') {
    return {
      usage: cgroup.memory.usage,
      workingSet: cgroup.memory.workingSet,
      available: cgroup.memory.available,
      capacity: cgroup.memory.capacity,
    };
  }
  if (resource === 'ephemeral-storage') {
    const fs = cgroup.nodefs;
    return fs
      ? { usage: fs.used, workingSet: null, available: fs.available, capacity: fs.capacity }
      : { usage: null, workingSet: null, available: null, capacity: null };
  }
  if (resource.startsWith('hugepages-')) {
    return cgroup.hugepages.get(resource) ?? { usage: null, workingSet: null, available: null, capacity: null };
  }
  return { usage: null, workingSet: null, available: null, capacity: null };
}
