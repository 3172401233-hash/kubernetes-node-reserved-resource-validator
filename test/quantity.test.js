import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCpu,
  parseBytes,
  parseCount,
  parseQuantity,
  parsePercent,
  applyPercent,
  formatCpu,
  formatBytes,
  formatQuantity,
  kindOfResource,
  QuantityParseError,
} from '../src/quantity.js';

const GI = 2n ** 30n;
const MI = 2n ** 20n;

test('CPU 单位：核、毫核与小数核精确互通', () => {
  assert.equal(parseCpu('8'), 8_000_000_000n);
  assert.equal(parseCpu(8), 8_000_000_000n);
  assert.equal(parseCpu('500m'), 500_000_000n);
  assert.equal(parseCpu('100m'), 100_000_000n);
  assert.equal(parseCpu('1000m'), parseCpu('1'));
  assert.equal(parseCpu('0.5'), 500_000_000n);
  assert.equal(parseCpu('1.5'), 1_500_000_000n);
  assert.equal(parseCpu('250m'), 250_000_000n);
});

test('内存/存储单位：二进制 Ki/Mi/Gi 与十进制 K/M/G 严格区分', () => {
  assert.equal(parseBytes('32Gi'), 32n * GI);
  assert.equal(parseBytes('1Gi'), GI);
  assert.equal(parseBytes('1Mi'), MI);
  assert.equal(parseBytes('1.5Mi'), 1_572_864n);
  assert.equal(parseBytes('1G'), 1_000_000_000n);
  assert.equal(parseBytes('1K'), 1_000n);
  assert.notEqual(parseBytes('1G'), parseBytes('1Gi'));
  assert.equal(parseBytes('1000K'), 1_000_000n);
  assert.equal(parseBytes(1024), 1024n);
});

test('hugepage 资源名按字节量纲解析，名字自带页大小', () => {
  assert.equal(kindOfResource('hugepages-2Mi'), 'bytes');
  assert.equal(kindOfResource('hugepages-1Gi'), 'bytes');
  assert.equal(parseQuantity('2Gi', kindOfResource('hugepages-2Mi')), 2n * GI);
  assert.equal(parseQuantity('1Gi', kindOfResource('hugepages-1Gi')), GI);
});

test('计数资源与百分比换算（向上取整）', () => {
  assert.equal(parseCount('110'), 110n);
  assert.equal(kindOfResource('pods'), 'count');
  assert.equal(kindOfResource('pid'), 'count');
  assert.equal(applyPercent(parsePercent('5%'), 1_000_000n), 50_000n);
  assert.equal(applyPercent(parsePercent('12.5%'), 80n * GI), 10n * GI);
  assert.equal(applyPercent(parsePercent('30%'), 5n), 2n);
});

test('非法单位与格式抛出 QuantityParseError（如常见的 GB/MB 误写）', () => {
  assert.throws(() => parseBytes('16GB'), QuantityParseError);
  assert.throws(() => parseBytes('1000MB'), QuantityParseError);
  assert.throws(() => parseQuantity('abc', 'cpu'), QuantityParseError);
  assert.throws(() => parsePercent('5'), Error);
});

test('格式化往返可读', () => {
  assert.equal(formatCpu(500_000_000n), '500m');
  assert.equal(formatCpu(1_000_000_000n), '1');
  assert.equal(formatCpu(1_500_000_000n), '1500m');
  assert.equal(formatBytes(32n * GI), '32Gi');
  assert.equal(formatBytes(parseBytes('1.5Gi')), '1.5Gi');
  assert.equal(formatBytes(1536n), '1.5Ki');
  assert.equal(formatQuantity(2n * GI, 'bytes'), '2Gi');
  assert.equal(formatQuantity(250_000_000n, 'cpu'), '250m');
});
