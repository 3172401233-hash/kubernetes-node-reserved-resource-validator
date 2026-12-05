// 离线分析入口：输入节点快照 JSON，输出完整校验报告。
// 本模块不发起任何网络请求，也不连接 kubelet / API Server / 节点 cgroup。

import { kindOfResource, tryParseQuantity } from './quantity.js';
import { parseEvictionHardInput, normalizeEvictionThresholds, evictionFloorMap } from './signals.js';
import { normalizeCgroup, denominatorFor } from './cgroup.js';
import { aggregatePods } from './pods.js';
import { buildResourceLedger } from './ledger.js';
import { collectConfigIssues } from './validate.js';
import { buildOvercommitments } from './overcommit.js';
import { evaluatePressure } from './pressure.js';
import { buildRecoveryPlan, buildRemediation } from './recovery.js';

function parseResourceMap(input, issues, label) {
  const bases = new Map();
  const raw = new Map();
  if (input === undefined || input === null) {
    return { bases, raw };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error(`${label} 必须是资源名到 Quantity 的对象`);
  }
  for (const [resource, value] of Object.entries(input)) {
    raw.set(resource, value);
    const result = tryParseQuantity(value, kindOfResource(resource));
    if (!result.ok) {
      issues.push({
        code: 'INVALID_QUANTITY',
        severity: 'error',
        category: 'quantity',
        message: `${label}.${resource}=${JSON.stringify(value)} 无法解析：${result.error}`,
        resource,
        raw: value,
      });
      continue;
    }
    bases.set(resource, result.base);
  }
  return { bases, raw };
}

function pressureIssues(pressure) {
  const issues = [];
  for (const signal of pressure.active) {
    if (signal.synthetic) {
      issues.push({
        code: 'CGROUP_PRESSURE_REPORTED',
        severity: 'error',
        category: 'pressure',
        message: `${signal.label}：节点快照已上报压力状态`,
        signal: signal.key,
        resource: signal.resource,
      });
    } else {
      const current = signal.current?.display ?? '未知';
      const threshold = signal.threshold?.display ?? '未知';
      issues.push({
        code: 'EVICTION_THRESHOLD_BREACHED',
        severity: 'error',
        category: 'pressure',
        message: `${signal.label}：当前 ${current} 已低于硬驱逐阈值 ${threshold}${signal.deficit ? `，缺口 ${signal.deficit.display}` : ''}`,
        signal: signal.key,
        resource: signal.resource,
        deficit: signal.deficit,
      });
    }
  }
  return issues;
}

export function analyzeNode(node) {
  if (!node || typeof node !== 'object') {
    throw new Error('analyzeNode 接收节点快照对象');
  }
  if (!node.capacity || typeof node.capacity !== 'object' || Array.isArray(node.capacity)) {
    throw new Error('节点快照缺少 capacity（资源名 -> Kubernetes Quantity，例如 { "cpu": "8", "memory": "16Gi" }）');
  }

  const issues = [];
  const capacity = parseResourceMap(node.capacity, issues, 'capacity');
  const kubeReserved = parseResourceMap(node.kubeReserved, issues, 'kubeReserved');
  const systemReserved = parseResourceMap(node.systemReserved, issues, 'systemReserved');
  const reportedAllocatable = parseResourceMap(
    node.allocatable ?? node.status?.allocatable ?? {},
    issues,
    'allocatable',
  );

  const cgroup = normalizeCgroup(node.cgroup ?? {});

  let thresholdEntries = [];
  try {
    thresholdEntries = parseEvictionHardInput(node.evictionHard);
  } catch (error) {
    issues.push({
      code: 'EVICTION_HARD_INPUT_INVALID',
      severity: 'error',
      category: 'threshold',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const thresholds = normalizeEvictionThresholds(thresholdEntries, (meta) =>
    denominatorFor(meta, cgroup, capacity.bases),
  );
  const floors = evictionFloorMap(thresholds);

  const podAgg = aggregatePods(node.pods ?? []);
  for (const error of podAgg.parseErrors) {
    issues.push({
      code: 'INVALID_QUANTITY',
      severity: 'error',
      category: 'quantity',
      message: `pod ${error.namespace}/${error.pod} 的资源 ${error.resource}=${JSON.stringify(error.raw)} 无法解析：${error.message}`,
      resource: error.resource,
      raw: error.raw,
      pod: error.pod,
    });
  }
  const resources = buildResourceLedger({
    capacity,
    kubeReserved,
    systemReserved,
    reportedAllocatable,
    floors,
    cgroup,
    podAgg,
  });

  const configIssues = collectConfigIssues({
    parsed: { capacity, kubeReserved, systemReserved, reportedAllocatable },
    thresholds,
    ledger: resources,
    cgroup,
    parseIssues: issues,
  });

  const overcommitments = buildOvercommitments(resources, podAgg);
  const pressure = evaluatePressure(thresholds, cgroup);
  const allIssues = [...configIssues, ...pressureIssues(pressure)];

  const recovery = buildRecoveryPlan({ podAgg, pressure, overcommitments });
  const remediation = buildRemediation({ issues: allIssues, pressure, recovery });

  const errorCount = allIssues.filter((item) => item.severity === 'error').length
    + overcommitments.filter((item) => item.severity === 'error').length;
  const warningCount = allIssues.filter((item) => item.severity === 'warning').length
    + overcommitments.filter((item) => item.severity === 'warning').length;

  const verdict = errorCount > 0 || pressure.active.length > 0 ? 'critical' : warningCount > 0 ? 'warning' : 'healthy';

  return {
    tool: 'kubernetes-node-reserved-resource-validator',
    version: '1.0.0',
    analysisMode: 'offline-snapshot',
    node: { name: node.name ?? node.nodeName ?? 'unnamed-node' },
    verdict,
    summary: {
      resourceCount: Object.keys(resources).length,
      podCount: podAgg.count,
      runningPodCount: podAgg.runningCount,
      errorCount,
      warningCount,
      overcommitmentCount: overcommitments.length,
      activePressureCount: pressure.active.length,
      recoveryStepCount: recovery.plan.steps.length,
      recoveryCovered: recovery.plan.covered,
    },
    resources,
    overcommitments,
    thresholdFindings: allIssues.filter((item) => item.category === 'threshold'),
    pressure,
    recovery: {
      order: recovery.order,
      excluded: recovery.excluded,
      plan: recovery.plan,
      remediation,
    },
    issues: allIssues,
  };
}

function summarizeNodes(reports) {
  return {
    nodeCount: reports.length,
    criticalCount: reports.filter((report) => report.verdict === 'critical').length,
    warningCount: reports.filter((report) => report.verdict === 'warning').length,
    healthyCount: reports.filter((report) => report.verdict === 'healthy').length,
    totalOvercommitments: reports.reduce((sum, report) => sum + report.summary.overcommitmentCount, 0),
    totalActivePressure: reports.reduce((sum, report) => sum + report.summary.activePressureCount, 0),
  };
}

/**
 * 分析快照：
 * - 单个节点对象 -> 节点报告
 * - { nodes: [...] } -> { nodes: [报告...], summary }
 * - 节点数组 -> { nodes: [报告...], summary }
 * - { node: {...} } -> 节点报告
 */
export function analyze(snapshot) {
  if (Array.isArray(snapshot)) {
    const nodes = snapshot.map((node) => analyzeNode(node));
    return { nodes, summary: summarizeNodes(nodes) };
  }
  if (snapshot && Array.isArray(snapshot.nodes)) {
    const nodes = snapshot.nodes.map((node) => analyzeNode(node));
    return { nodes, summary: summarizeNodes(nodes) };
  }
  if (snapshot && snapshot.node && snapshot.node.capacity) {
    return analyzeNode(snapshot.node);
  }
  return analyzeNode(snapshot);
}
