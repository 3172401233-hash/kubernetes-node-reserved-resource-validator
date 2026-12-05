// 终端文本报告渲染（JSON 报告由 analyze() 直接产出，CLI --json 输出）。

import { formatQuantity } from './quantity.js';

const VERDICT_LABEL = {
  critical: '严重 CRITICAL',
  warning: '警告 WARNING',
  healthy: '正常 HEALTHY',
};

const SEVERITY_LABEL = { error: '错误', warning: '警告', info: '提示' };

function line(label, value) {
  return `  ${label}: ${value ?? '-'}`;
}

function renderResource(entry) {
  const out = [];
  const flag = BigInt(entry.podRequests.base) > BigInt(entry.realAllocatable.base) ? ' ! 超额' : '';
  out.push(`● ${entry.resource}（${entry.kind}）${flag}`);
  out.push(
    line(
      '容量/上报Alloc',
      `${entry.capacity.display} / ${entry.reportedAllocatable?.display ?? '未提供'}`,
    ),
  );
  out.push(
    line(
      'kube/system 预留',
      `${entry.kubeReserved.display} + ${entry.systemReserved.display} = ${entry.reservedTotal.display}`,
    ),
  );
  out.push(line('eviction 底线', entry.evictionFloor?.display ?? '无'));
  out.push(
    line(
      'Allocatable',
      `kubelet 口径 ${entry.kubeletAllocatable.display}  →  真实口径 ${entry.realAllocatable.display}`,
    ),
  );
  const remainingBase = BigInt(entry.realAllocatable.base) - BigInt(entry.podRequests.base);
  out.push(
    line(
      'Pod requests / limits / 实测',
      `${entry.podRequests.display} / ${entry.podLimits.display} / ${entry.podUsage.display}` +
        (entry.ratios.requestsToRealPercent !== null ? `（requests/真实上限 ${entry.ratios.requestsToRealPercent}%）` : ''),
    ),
  );
  out.push(line('对真实上限剩余', remainingBase >= 0n ? `${formatQuantity(remainingBase, entry.kind)}（可调度余量）` : `超额 ${formatQuantity(-remainingBase, entry.kind)}`));
  const cg = entry.cgroup;
  if (cg.usage || cg.available || cg.workingSet) {
    out.push(
      line(
        'cgroup',
        `usage ${cg.usage?.display ?? '-'}，workingSet ${cg.workingSet?.display ?? '-'}，available ${cg.available?.display ?? '-'}` +
          (cg.nonPodUsageEstimate ? `，非 Pod 估算用量 ${cg.nonPodUsageEstimate.display}` : ''),
      ),
    );
  }
  return out.join('\n');
}

export function renderTextReport(report) {
  const sections = [];
  sections.push('============================================================');
  sections.push(' Kubernetes 节点真实 Allocatable 离线校验报告');
  sections.push(` 节点: ${report.node.name}    结论: ${VERDICT_LABEL[report.verdict] ?? report.verdict}`);
  sections.push(
    ` 资源 ${report.summary.resourceCount} | Pod ${report.summary.runningPodCount}/${report.summary.podCount} | ` +
      `错误 ${report.summary.errorCount} | 警告 ${report.summary.warningCount} | ` +
      `超额项 ${report.summary.overcommitmentCount} | 活跃压力 ${report.summary.activePressureCount}`,
  );
  sections.push('============================================================');

  sections.push('\n[1] 真实 Allocatable 账本');
  for (const entry of Object.values(report.resources)) {
    sections.push(renderResource(entry));
    sections.push('');
  }

  sections.push('[2] 超额分配');
  if (report.overcommitments.length === 0) {
    sections.push('  未发现 Pod requests/limits 超出真实 Allocatable 或容量。');
  } else {
    for (const finding of report.overcommitments) {
      sections.push(`  [${SEVERITY_LABEL[finding.severity] ?? finding.severity}] ${finding.message}`);
    }
  }

  sections.push('\n[3] 阈值与预留问题（错误 threshold / 重叠）');
  if (report.thresholdFindings.length === 0) {
    sections.push('  阈值与预留配置未发现问题。');
  } else {
    for (const finding of report.thresholdFindings) {
      sections.push(`  [${SEVERITY_LABEL[finding.severity] ?? finding.severity}] ${finding.code}: ${finding.message}`);
    }
  }

  sections.push('\n[4] cgroup / eviction 压力信号');
  if (report.pressure.signals.length === 0) {
    sections.push('  未提供 evictionHard 或 cgroup 状态。');
  } else {
    for (const signal of report.pressure.signals) {
      const current = signal.current?.display ?? '无实测';
      const threshold = signal.threshold?.display ?? '未量化';
      sections.push(
        `  ${signal.status === 'breached' ? '✗' : signal.status === 'near' ? '~' : signal.status === 'ok' ? '✓' : '?'} ` +
          `${signal.label}: 当前 ${current} / 阈值 ${threshold} [${signal.status}]`,
      );
    }
    if (report.pressure.active.length === 0 && report.pressure.near.length === 0) {
      sections.push('  所有已量化信号均在阈值之上。');
    }
  }

  sections.push('\n[5] 恢复顺序（Pod 驱逐排序）');
  if (report.recovery.order.length === 0) {
    sections.push('  没有可驱逐的运行中 Pod。');
  } else {
    for (const pod of report.recovery.order) {
      const protection = pod.protected ? ' [保护/系统]' : '';
      const reclaim = Object.entries(pod.reclaim)
        .map(([resource, view]) => `${resource}=${view.display}`)
        .join(', ');
      sections.push(
        `  #${pod.rank} [${pod.qosClass}] ${pod.namespace}/${pod.name} (priority=${pod.priority}${pod.priorityClassName ? `, ${pod.priorityClassName}` : ''})${protection}`,
      );
      sections.push(`       依据: ${pod.reasons.join('；')}`);
      if (reclaim) {
        sections.push(`       可回收: ${reclaim}`);
      }
    }
    for (const excluded of report.recovery.excluded) {
      sections.push(`  - 跳过 ${excluded.namespace}/${excluded.name}（${excluded.qosClass}）：${excluded.reason}`);
    }
  }

  sections.push('\n[6] 贪心恢复计划');
  const plan = report.recovery.plan;
  sections.push(`  目标: ${Object.entries(plan.targets).map(([resource, item]) => `${resource}=${item.target.display}`).join(', ') || '无'}`);
  if (plan.steps.length === 0) {
    sections.push(`  ${plan.message}`);
  } else {
    for (const step of plan.steps) {
      const reclaims = Object.entries(step.reclaims).map(([resource, view]) => `${resource + '+'}${view.display}`).join(' ');
      sections.push(
        `  步骤${step.order}: 驱逐 ${step.namespace}/${step.pod} [${step.qosClass}]，回收 ${reclaims}` +
          (step.newlyCovered.length ? `；覆盖目标: ${step.newlyCovered.join(', ')}` : ''),
      );
    }
    sections.push(`  结果: ${plan.message}`);
    for (const unresolved of plan.unresolved) {
      sections.push(`  未补齐: ${unresolved.resource} 缺口 ${unresolved.gap.display}（目标 ${unresolved.target.display}，已回收 ${unresolved.reclaimed.display}）`);
    }
  }

  sections.push('\n[7] 处置顺序建议');
  for (const action of report.recovery.remediation) {
    sections.push(`  ${action.order}. [${action.action}] ${action.title} — ${action.detail}`);
  }

  sections.push('\n说明: 本报告为离线快照分析，不连接节点、API Server 或 kubelet；');
  sections.push('      阈值与用量来自输入 JSON，真实驱逐行为以 kubelet 当时状态为准。');
  sections.push('============================================================');
  return sections.join('\n');
}
