import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEvictionHardInput,
  normalizeEvictionThresholds,
  evictionFloorMap,
  parseThresholdToken,
} from '../src/signals.js';

const GI = 2n ** 30n;

test('evictionHard 支持对象、kubelet 参数字符串与数组三种输入', () => {
  const fromObject = parseEvictionHardInput({ 'memory.available': '1Gi' });
  assert.deepEqual(fromObject, [{ key: 'memory.available', operator: '<', rawValue: '1Gi' }]);

  const fromFlags = parseEvictionHardInput('memory.available<1Gi,nodefs.available<10%');
  assert.equal(fromFlags.length, 2);
  assert.equal(fromFlags[1].key, 'nodefs.available');
  assert.equal(fromFlags[1].rawValue, '10%');

  const fromArray = parseEvictionHardInput([
    'pid.available<2000',
    { key: 'memory.available', value: '512Mi' },
  ]);
  assert.equal(fromArray.length, 2);
  assert.equal(fromArray[0].rawValue, '2000');
  assert.equal(fromArray[1].rawValue, '512Mi');

  assert.equal(parseEvictionHardInput(null).length, 0);
  assert.throws(() => parseThresholdToken('not-a-threshold'), /无法解析/);
});

test('标准信号映射到资源与量纲，百分比按分母换算', () => {
  const entries = parseEvictionHardInput({
    'memory.available': '2Gi',
    'nodefs.inodesFree': '5%',
    'nodefs.available': '10Gi',
    'imagefs.available': '15Gi',
    'pid.available': '2000',
  });
  const denominators = new Map([
    ['memory', 32n * GI],
    ['nodefs', 100n * GI],
    ['inodesNodefs', 1_000_000n],
    ['imagefs', 80n * GI],
    ['inodesImagefs', 500_000n],
    ['pid', 32768n],
  ]);
  const byScope = new Map();
  const thresholds = normalizeEvictionThresholds(entries, (meta) => {
    if (meta.scope === 'nodefs' && meta.metric === 'inodesFree') return denominators.get('inodesNodefs');
    if (meta.scope === 'imagefs' && meta.metric === 'inodesFree') return denominators.get('inodesImagefs');
    return denominators.get(meta.scope) ?? 0n;
  });
  for (const threshold of thresholds) {
    byScope.set(threshold.key, threshold);
  }

  assert.equal(byScope.get('memory.available').base, 2n * GI);
  assert.equal(byScope.get('nodefs.available').base, 10n * GI);
  assert.equal(byScope.get('imagefs.available').base, 15n * GI);
  assert.equal(byScope.get('nodefs.inodesFree').base, 50_000n);
  assert.equal(byScope.get('pid.available').base, 2000n);
  assert.equal(byScope.get('nodefs.inodesFree').kind, 'count');
});

test('floor map 按 resource+kind 取最严格值，inode 计数不混入存储字节', () => {
  const entries = parseEvictionHardInput({
    'nodefs.available': '10Gi',
    'imagefs.available': '15Gi',
    'nodefs.inodesFree': '50000',
  });
  const thresholds = normalizeEvictionThresholds(entries, () => 0n);
  const floors = evictionFloorMap(thresholds);
  assert.equal(floors.get('ephemeral-storage\u0000bytes'), 15n * GI);
  assert.equal(floors.get('ephemeral-storage\u0000count'), 50_000n);
});

test('无法解析的阈值保留 parseError 而不是中断归一化', () => {
  const thresholds = normalizeEvictionThresholds(
    parseEvictionHardInput({ 'memory.available': '16GB' }),
    () => 0n,
  );
  assert.match(thresholds[0].parseError ?? '', /未知单位后缀/);
  assert.equal(thresholds[0].base, null);
  assert.equal(evictionFloorMap(thresholds).size, 0);
});
