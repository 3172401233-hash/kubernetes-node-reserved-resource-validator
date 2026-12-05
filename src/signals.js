// eviction-hard 信号 -> 调度资源/量纲 的映射，以及阈值输入解析。
// kubelet 标准硬驱逐信号见 Kubernetes eviction 管理器；本工具把它们统一
// 换算到容量账本中的规范单位，百分比按对应文件系统/内存/PID 总量解析。

import {
  applyPercent,
  parsePercent,
  parseQuantity,
  kindOfResource,
} from './quantity.js';

export const EVICTION_SIGNAL_META = {
  'memory.available': {
    resource: 'memory',
    kind: 'bytes',
    scope: 'memory',
    label: '内存可用量 memory.available',
  },
  'nodefs.available': {
    resource: 'ephemeral-storage',
    kind: 'bytes',
    scope: 'nodefs',
    metric: 'available',
    label: '节点文件系统可用 nodefs.available',
  },
  'nodefs.inodesFree': {
    resource: 'ephemeral-storage',
    kind: 'count',
    scope: 'nodefs',
    metric: 'inodesFree',
    label: '节点文件系统空闲 inode nodefs.inodesFree',
  },
  'imagefs.available': {
    resource: 'ephemeral-storage',
    kind: 'bytes',
    scope: 'imagefs',
    metric: 'available',
    label: '镜像文件系统可用 imagefs.available',
  },
  'imagefs.inodesFree': {
    resource: 'ephemeral-storage',
    kind: 'count',
    scope: 'imagefs',
    metric: 'inodesFree',
    label: '镜像文件系统空闲 inode imagefs.inodesFree',
  },
  'pid.available': {
    resource: 'pid',
    kind: 'count',
    scope: 'pid',
    metric: 'available',
    label: '可用 PID pid.available',
  },
};

const THRESHOLD_TOKEN_RE = /^\s*([A-Za-z0-9_.-]+)\s*(<=?|>=?|=)\s*(.+?)\s*$/;

export function parseThresholdToken(token) {
  const match = THRESHOLD_TOKEN_RE.exec(token);
  if (!match) {
    throw new Error(`无法解析 eviction-hard 阈值片段: ${JSON.stringify(token)}`);
  }
  return { key: match[1], operator: match[2], rawValue: match[3].trim() };
}

/**
 * 接受三种 evictionHard 输入：
 * 1. 对象：{ 'memory.available': '1Gi' }
 * 2. 字符串：'memory.available<1Gi,nodefs.available<10%'（kubelet 参数风格）
 * 3. 数组：['memory.available<1Gi', { key/value 或对象 }]
 */
export function parseEvictionHardInput(input) {
  if (input === undefined || input === null) {
    return [];
  }
  if (typeof input === 'string') {
    return input
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map(parseThresholdToken);
  }
  if (Array.isArray(input)) {
    return input.flatMap((item) => {
      if (typeof item === 'string') {
        return [parseThresholdToken(item)];
      }
      if (item && typeof item === 'object' && item.key) {
        return [{ key: item.key, operator: item.operator ?? '<', rawValue: item.value ?? item.rawValue }];
      }
      return Object.entries(item ?? {}).map(([key, rawValue]) => ({ key, operator: '<', rawValue }));
    });
  }
  if (typeof input === 'object') {
    return Object.entries(input).map(([key, rawValue]) => ({ key, operator: '<', rawValue }));
  }
  throw new Error(`evictionHard 必须是对象、字符串或数组，收到: ${typeof input}`);
}

function resolveMeta(key) {
  if (EVICTION_SIGNAL_META[key]) {
    return { ...EVICTION_SIGNAL_META[key], known: true };
  }
  // 允许直接按资源名声明底线，例如 { 'hugepages-2Mi': '512Mi' }
  if (key.includes('.')) {
    const [resource] = key.split('.');
    if (resource) {
      return { resource, kind: kindOfResource(resource), scope: resource, label: key, known: false, direct: true };
    }
  }
  return { resource: key, kind: kindOfResource(key), scope: key, label: key, known: false, direct: true };
}

/**
 * 把原始阈值归一化为绝对规范单位。
 * @param {Array} entries parseEvictionHardInput 的结果
 * @param {(meta: object) => bigint} denominator 百分比换算所需总量（未知返回 0n）
 */
export function normalizeEvictionThresholds(entries, denominator) {
  return entries.map((entry) => {
    const meta = resolveMeta(entry.key);
    const raw = entry.rawValue;
    const normalized = {
      key: entry.key,
      operator: entry.operator ?? '<',
      raw,
      meta,
      kind: meta.kind,
      percent: null,
      base: null,
      denominator: 0n,
      parseError: null,
    };

    try {
      if (typeof raw === 'string' && raw.trim().endsWith('%')) {
        const percent = parsePercent(raw);
        const percentNumber = Number((percent.numerator * 100n) / percent.denominator);
        normalized.percent = percentNumber;
        const total = denominator(meta) ?? 0n;
        normalized.denominator = total;
        if (total > 0n) {
          normalized.base = applyPercent(percent, total);
        }
      } else {
        normalized.base = parseQuantity(raw, meta.kind);
      }
    } catch (error) {
      normalized.parseError = error instanceof Error ? error.message : String(error);
    }

    return normalized;
  });
}

/**
 * 资源账本使用的 eviction 底线：按 (resource, kind) 取最严格（最大）值。
 * 注意 inode/pid 是计数维度，不会混入字节资源的扣减。
 */
export function evictionFloorMap(thresholds) {
  const floors = new Map();
  for (const threshold of thresholds) {
    if (threshold.parseError || threshold.base === null) {
      continue;
    }
    const mapKey = `${threshold.meta.resource}\u0000${threshold.kind}`;
    const current = floors.get(mapKey) ?? 0n;
    if (threshold.base > current) {
      floors.set(mapKey, threshold.base);
    }
  }
  return floors;
}
