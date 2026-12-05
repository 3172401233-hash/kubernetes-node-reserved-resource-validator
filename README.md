# kubernetes-node-reserved-resource-validator

离线校验 Kubernetes 节点的真实 Allocatable：把 `capacity`、`kube-reserved`、
`system-reserved` 与 `eviction-hard` 阈值放到同一本资源账本里，结合当前
Pod 的 requests/limits/用量和 cgroup 快照，输出**超额分配**、**错误/重叠阈值**
与**恢复驱逐顺序**。

> 本工具是纯本地快照分析器：**不连接节点、不访问 kubelet/API Server、不读取
> `/sys/fs/cgroup`**。所有数据来自输入 JSON，适合在提交变更前做离线推演与 CI 校验。

## 为什么需要它

节点 `capacity` 与 kubelet 上报的 `status.allocatable`（`capacity - kube-reserved
- system-reserved`）往往“看似一致”，但这套口径**不扣除 eviction-hard 底线**。
当三类保护带重叠、调度器又按 Allocatable 把 requests 填满时，守护进程实际占用
加上 Pod 用量会迅速把 `memory.available` / `nodefs.available` 压到驱逐阈值以下，
节点进入 `MemoryPressure` / `DiskPressure` 并开始驱逐。

本工具给出的真实调度上限是：

```
reservedTotal   = kubeReserved + systemReserved        # 两类消费者不同，相加
kubeletAlloc    = capacity - reservedTotal             # 与 kubelet Allocatable 同口径
realAllocatable = capacity - reservedTotal - evictionFloor
```

`evictionFloor` 按信号映射到资源并取最严格值（如 `ephemeral-storage` 同时受
`nodefs.available` 与 `imagefs.available` 约束时取较大底线）；阈值与预留之和
超过容量、阈值本身越界/单位错误等都会作为错误或警告输出。

## 环境与测试

- Node.js **24.16.0**（`package.json` 声明 `engines.node >= 24.16.0`）
- 零运行时依赖，测试使用内置 `node:test`

```bash
npm test                 # 等价于 node --test，运行 test/ 下全部用例
node src/cli.js examples/node-overlap.json            # 文本报告，发现 critical 时退出码 1
node src/cli.js examples/node-overlap.json --json     # 完整 JSON 报告
node src/cli.js examples/node-bad-thresholds.json     # 错误阈值样例
node src/cli.js examples/node-healthy.json            # 自洽对照节点（退出码 0）
```

CLI 退出码：`0` 无 critical 结论；`1` 报告存在 critical（错误阈值/超额/活跃压力）；
`2` 用法或输入文件错误。

## 输入格式

单个节点快照是一个 JSON 对象（也支持 `{ "nodes": [ ... ] }` 多节点包装）：

```jsonc
{
  "name": "node-overlap-01",
  "capacity": {
    "cpu": "8",                       // 核："8" / "1.5"；毫核："500m" / "1000m"
    "memory": "32Gi",                 // 字节：Ki/Mi/Gi/Ti 二进制；K/M/G 十进制；裸数字为字节
    "hugepages-2Mi": "4Gi",          // hugepage 资源名自带页大小，值按字节解析
    "hugepages-1Gi": "2Gi",
    "ephemeral-storage": "100Gi",    // 临时存储
    "pods": "110"                    // 计数
  },
  "allocatable": { "cpu": "7", "memory": "24Gi" },  // 可选：kubelet 上报值，用于一致性核对
  "kubeReserved":   { "cpu": "500m", "memory": "4Gi", "ephemeral-storage": "1Gi" },
  "systemReserved": { "cpu": "500m", "memory": "4Gi", "ephemeral-storage": "1Gi" },
  "evictionHard": {                  // 也支持 "memory.available<1Gi,nodefs.available<10%" 字符串
    "memory.available": "2Gi",
    "nodefs.available": "10Gi",
    "nodefs.inodesFree": "5%",       // 百分比按 nodefs inodesTotal 换算并向上取整
    "imagefs.available": "15Gi",
    "imagefs.inodesFree": "5%",
    "pid.available": "2000"
  },
  "cgroup": {                        // 可选：离线采集的 cgroup/文件系统快照
    "cpu": { "usage": "7.6" },
    "memory": { "capacity": "32Gi", "usage": "30.1Gi", "workingSet": "29.6Gi", "available": "1.8Gi" },
    "nodefs":  { "capacity": "100Gi", "available": "8Gi", "used": "92Gi", "inodesTotal": "1000000", "inodesFree": "42000" },
    "imagefs": { "capacity": "80Gi", "available": "14Gi", "inodesTotal": "500000", "inodesFree": "23000" },
    "pid": { "max": "32768", "current": "28000", "available": "4768" },
    "hugepages": { "hugepages-2Mi": { "usage": "2Gi", "available": "2Gi" } },
    "pressure": { "memory": true, "disk": true, "pid": false }
  },
  "pods": [
    {
      "name": "etl-job-batch-0", "namespace": "batch",
      "qosClass": "BestEffort",      // 可选；缺省按 requests/limits 推导
      "priority": 100,
      "priorityClassName": null,     // system-* 或 kube-system 视为建议保护
      "annotations": {},             // kubernetes.io/config.mirror 标记静态 Pod
      "requests": { "cpu": "100m", "memory": "1Gi", "hugepages-2Mi": "2Gi", "ephemeral-storage": "20Gi" },
      "limits":   { "cpu": "4", "memory": "16Gi" },
      "usage":    { "cpu": "2.4", "memory": "1500Mi", "ephemeral-storage": "24Gi" }
    }
  ]
}
```

## 单位处理

- **CPU**：内部以纳核 `BigInt` 精确运算。裸值为核（`8` = 8e9 纳核），
  `m` 为毫核（`500m` = 0.5 核，`1000m` = `1`），也接受 `u`/`n` 后缀与小数。
- **内存/存储/hugepage**：内部以字节 `BigInt` 运算。`Ki/Mi/Gi/Ti/Pi/Ei` 为
  2 的幂；`k/K/M/G/T/P/E` 为 10 的幂；裸数字按字节。常见误写 `16GB`、`1000MB`
  不是合法 Kubernetes 后缀，会产生 `EVICTION_THRESHOLD_INVALID` / `INVALID_QUANTITY`。
- **百分比**：`5%` 按对应总量换算，向上取整（保护方向更保守）；缺少分母时
  报 `EVICTION_PERCENT_NO_DENOMINATOR`，越界（如 `120%`）报
  `EVICTION_PERCENT_OUT_OF_RANGE`。
- **hugepage**：`hugepages-2Mi` / `hugepages-1Gi` 作为独立字节资源进入账本，
  容量、预留、Pod requests 与 cgroup usage 各自汇总，不与普通 memory 混算。
- **临时存储**：`ephemeral-storage` 同时合并 `nodefs.available` 与
  `imagefs.available` 两条驱逐底线（取严格者）；inode 与 PID 是计数维度，
  单独做压力判定，不混入字节扣减。

## 输出内容

`analyzeNode(snapshot)` / CLI `--json` 返回的报告包含：

- `resources`：每个资源的 capacity、上报 Allocatable、kube/system reserved、
  eviction floor、`kubeletAllocatable`、`realAllocatable`、Pod requests/limits/usage、
  cgroup 用量/可用量/非 Pod 估算用量与百分比；所有 BigInt 以十进制字符串保留精度。
- `overcommitments`：`OVERCOMMIT_REQUESTS_VS_REAL_ALLOCATABLE`（requests 超过真实
  上限，主结论）、`OVERCOMMIT_REQUESTS_VS_KUBELET_ALLOCATABLE`、
  `LIMITS_OVER_CAPACITY`（CPU limit 超卖为警告，内存/存储为错误）、
  `POD_COUNT_OVER_CAPACITY`。
- `thresholdFindings` / `issues`：`EVICTION_THRESHOLD_INVALID`、
  `EVICTION_PERCENT_OUT_OF_RANGE`、`EVICTION_THRESHOLD_EXCEEDS_CAPACITY`、
  `EVICTION_THRESHOLD_NON_POSITIVE`、`EVICTION_FLOOR_ENGULFS_ALLOCATABLE`
  （预留+底线吞噬容量，错误）、`EVICTION_FLOOR_OVERLAPS_ALLOCATABLE`
  （三层叠加口径差异与 overlap 金额，警告）、`RESERVED_EXCEEDS_CAPACITY`、
  `ALLOCATABLE_MISMATCH` 等。
- `pressure`：每个 eviction 信号的当前值/阈值/状态（`breached`/`near`/`ok`/
  `unknown`），以及 cgroup `pressure.*` 上报的合成压力信号。
- `recovery.order`：Pod 驱逐排序（见下）；`recovery.plan`：贪心逐 Pod 回收
  模拟，含每步回收量、累计量、新覆盖目标与未补齐缺口；`recovery.remediation`：
  cordon → 驱逐 → 修阈值 → 消重叠 → 观察 uncordon 的处置顺序。
- `verdict`：`critical` / `warning` / `healthy` 与 `summary` 计数。

## 恢复顺序规则

排序键依次为（确定性、可复现）：

1. QoS 等级：`BestEffort` → `Burstable` → `Guaranteed`（与 kubelet 驱逐偏好一致）；
2. 建议保护标记：`kube-system` 命名空间、`system-*` 优先级类靠后；
3. 受压资源上实测用量超过 request 的超额量降序；
4. 受压资源可回收量（优先 cgroup 实测 usage/workingSet，缺失退回 request）降序；
5. priority 数值升序（低优先级先驱逐）、名字升序。

静态/Mirror Pod 不进入驱逐序列，列入 `excluded`。贪心计划以
「requests 相对真实 Allocatable 的超额」与「cgroup 可用量低于阈值的缺口」
的较大值为目标向量，逐 Pod 累加回收直到覆盖；全部可驱逐 Pod 仍不足时输出
`unresolved` 缺口与扩容/改配置建议。

## 程序化 API

```js
import { analyzeNode, analyze } from 'kubernetes-node-reserved-resource-validator';
import scenario from './examples/node-overlap.json' with { type: 'json' };

const report = analyzeNode(scenario);   // 单节点
const multi = analyze({ nodes: [a, b] }); // 多节点

console.log(report.verdict, report.summary);
for (const item of report.overcommitments) console.log(item.code, item.message);
for (const pod of report.recovery.order) console.log(`#${pod.rank}`, pod.namespace, pod.name);
```

也可单独使用 `parseCpu` / `parseBytes` / `formatBytes` / `computeRealAllocatable`
等纯函数（见 `src/index.js` 导出）。

## 测试与目录

```bash
npm test
```

- `src/quantity.js`：Kubernetes Quantity 精确解析/格式化（CPU/字节/计数/百分比）
- `src/signals.js`：eviction-hard 输入形式与信号映射、底线归一化
- `src/cgroup.js`：cgroup/文件系统/PID 快照归一化与百分比分母
- `src/ledger.js`：分层 Allocatable 账本与排序
- `src/validate.js`：阈值/预留/上报一致性校验
- `src/overcommit.js`、`src/pressure.js`：超额分配与压力判定
- `src/pods.js`：Pod 声明聚合与 QoS 分类
- `src/recovery.js`：驱逐排序与恢复计划
- `src/analyze.js`、`src/report-text.js`、`src/cli.js`：编排、文本报告与 CLI
- `test/`：`node:test` 用例；`test-support/fixtures.js`：测试夹具
- `examples/`：重叠事故、错误阈值、健康对照三个快照

## 限制

本工具只对输入快照负责：它不采集实时状态、不模拟 kubelet 驱逐管理器的全部细节
（如 grace period、QoS 之外的优先级策略、容器运行时镜像回收），也不能替代
`kubectl describe node`、`kubectl top` 或真实的 `kubectl drain --dry-run`。
报告中的“真实 Allocatable”是本工具明确声明的离线规划口径
（`capacity - kube/system reserved - eviction floor`），用于发现配置重叠与
超额分配风险；线上处置请以节点当时的 cgroup 与 kubelet 判定为准。
