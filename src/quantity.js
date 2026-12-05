// Kubernetes 风格资源量解析与格式化。
// 内部统一使用 BigInt 精确整数：
//   cpu   -> 纳核（1 核 = 1_000_000_000 纳核）
//   bytes -> 字节（memory / ephemeral-storage / hugepages-*）
//   count -> 个（pods / inodes / pid）

export class QuantityParseError extends Error {
  constructor(raw, reason) {
    super(`无法解析资源量 ${JSON.stringify(raw)}：${reason}`);
    this.name = 'QuantityParseError';
    this.raw = raw;
  }
}

const DECIMAL_SUFFIX_POWER = {
  n: -9,
  u: -6,
  m: -3,
  '': 0,
  k: 3,
  K: 3,
  M: 6,
  G: 9,
  T: 12,
  P: 15,
  E: 18,
};

const BINARY_SUFFIX_POWER = {
  Ki: 10,
  Mi: 20,
  Gi: 30,
  Ti: 40,
  Pi: 50,
  Ei: 60,
};

const QUANTITY_RE = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([A-Za-z]+)?\s*$/;

const NANOCORES_PER_CORE = 1_000_000_000n;
const MILLINANOCORES = 1_000_000n;

// 把十进制字面量（含小数与指数）拆成精确分数 num/den。
function parseDecimalLiteral(text) {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) {
    throw new QuantityParseError(text, '不是合法数字');
  }
  const negative = match[1].startsWith('-');
  const body = match[1].replace(/^[+-]/, '');
  const [integerPart = '0', fractionPart = ''] = body.split('.');
  const digits = BigInt(integerPart + fractionPart);
  const exponent = match[2] === undefined ? 0 : Number(match[2]);
  const power = exponent - fractionPart.length;
  let num = digits;
  let den = 1n;
  if (power >= 0) {
    num *= 10n ** BigInt(power);
  } else {
    den = 10n ** BigInt(-power);
  }
  return { num: negative ? -num : num, den };
}

function roundRational(num, den) {
  if (den <= 0n) {
    throw new Error('分母必须为正');
  }
  const negative = num < 0n;
  const absolute = negative ? -num : num;
  const quotient = absolute / den;
  const remainder = absolute % den;
  const rounded = 2n * remainder >= den ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

/**
 * 解析 Kubernetes Quantity 字符串/数字为规范单位 BigInt。
 * @param {string|number|bigint} raw
 * @param {'cpu'|'bytes'|'count'} kind
 * @returns {bigint}
 */
export function parseQuantity(raw, kind = 'bytes') {
  if (typeof raw === 'bigint') {
    return raw;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      throw new QuantityParseError(raw, '数字必须有限');
    }
    raw = String(raw);
  }
  if (typeof raw !== 'string') {
    throw new QuantityParseError(raw, '只支持字符串或数字');
  }

  const match = QUANTITY_RE.exec(raw);
  if (!match) {
    throw new QuantityParseError(raw, '格式不符合 Kubernetes Quantity（如 100m、16Gi、5% 需走百分比解析）');
  }

  const mantissa = parseDecimalLiteral(match[1]);
  const suffix = match[2] ?? '';

  let base = 10n;
  let power;
  if (Object.prototype.hasOwnProperty.call(BINARY_SUFFIX_POWER, suffix)) {
    base = 2n;
    power = BINARY_SUFFIX_POWER[suffix];
  } else if (Object.prototype.hasOwnProperty.call(DECIMAL_SUFFIX_POWER, suffix)) {
    power = DECIMAL_SUFFIX_POWER[suffix];
  } else {
    throw new QuantityParseError(raw, `未知单位后缀 ${JSON.stringify(suffix)}（内存请用 Ki/Mi/Gi 或 K/M/G，CPU 用 m）`);
  }

  let suffixNum = 1n;
  let suffixDen = 1n;
  if (power >= 0) {
    suffixNum = base ** BigInt(power);
  } else {
    suffixDen = base ** BigInt(-power);
  }

  const scaleNum = kind === 'cpu' ? NANOCORES_PER_CORE : 1n;

  const numerator = mantissa.num * suffixNum * scaleNum;
  const denominator = mantissa.den * suffixDen;
  return roundRational(numerator, denominator);
}

export function parseCpu(raw) {
  return parseQuantity(raw, 'cpu');
}

export function parseBytes(raw) {
  return parseQuantity(raw, 'bytes');
}

export function parseCount(raw) {
  return parseQuantity(raw, 'count');
}

export function tryParseQuantity(raw, kind = 'bytes') {
  try {
    return { ok: true, base: parseQuantity(raw, kind) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 根据资源名推断量纲：cpu 为核，hugepages-* / 存储为字节，pods/inodes/pid 为计数。 */
export function kindOfResource(resourceName) {
  if (resourceName === 'cpu') {
    return 'cpu';
  }
  if (resourceName === 'pods' || resourceName === 'pid' || resourceName.endsWith('.inodes')) {
    return 'count';
  }
  return 'bytes';
}

export function parseResourceValue(raw, resourceName) {
  return parseQuantity(raw, kindOfResource(resourceName));
}

export function parsePercent(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new QuantityParseError(value, '百分比必须有限');
    }
    const text = String(value);
    const literal = parseDecimalLiteral(text);
    return { numerator: literal.num, denominator: literal.den * 100n };
  }
  if (typeof value !== 'string' || !value.trim().endsWith('%')) {
    throw new QuantityParseError(value, '百分比必须是如 "5%" 的字符串');
  }
  const literal = parseDecimalLiteral(value.trim().slice(0, -1));
  return { numerator: literal.num, denominator: literal.den * 100n };
}

/** 按百分比把总量换算为绝对量，向上取整（阈值保护方向取更保守值）。 */
export function applyPercent(percent, totalBase) {
  if (totalBase <= 0n) {
    return null;
  }
  const { numerator, denominator } = percent;
  return roundRationalCeil(totalBase * numerator, denominator);
}

function roundRationalCeil(num, den) {
  if (den <= 0n) {
    throw new Error('分母必须为正');
  }
  const negative = num < 0n;
  const absolute = negative ? -num : num;
  const quotient = absolute / den;
  const remainder = absolute % den;
  const rounded = remainder === 0n ? quotient : quotient + 1n;
  return negative ? -rounded : rounded;
}

export function formatCpu(nanocores) {
  if (nanocores === 0n) {
    return '0';
  }
  const cores = nanocores / NANOCORES_PER_CORE;
  const remainder = nanocores % NANOCORES_PER_CORE;
  if (remainder === 0n) {
    return cores.toString();
  }
  if (remainder % MILLINANOCORES === 0n) {
    return `${cores * 1000n + remainder / MILLINANOCORES}m`;
  }
  const scaled = nanocores * 1_000_000_000n / NANOCORES_PER_CORE;
  const whole = scaled / 1_000_000_000n;
  const fraction = (scaled % 1_000_000_000n).toString().padStart(9, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

const BYTE_UNITS = [
  ['Ei', 2n ** 60n],
  ['Pi', 2n ** 50n],
  ['Ti', 2n ** 40n],
  ['Gi', 2n ** 30n],
  ['Mi', 2n ** 20n],
  ['Ki', 2n ** 10n],
  ['B', 1n],
];

export function formatBytes(bytes) {
  if (bytes === 0n) {
    return '0B';
  }
  const negative = bytes < 0n;
  const value = negative ? -bytes : bytes;
  for (const [label, factor] of BYTE_UNITS) {
    if (value >= factor) {
      const quotient = value / factor;
      const remainder = value % factor;
      let text;
      if (remainder === 0n) {
        text = `${quotient}${label}`;
      } else {
        let tenths = (remainder * 10n + factor / 2n) / factor;
        let whole = quotient;
        if (tenths >= 10n) {
          whole += 1n;
          tenths -= 10n;
        }
        text = `${whole}.${tenths}${label}`;
      }
      return negative ? `-${text}` : text;
    }
  }
  return `${bytes}B`;
}

export function formatCount(value) {
  return value.toString();
}

export function formatQuantity(base, kind) {
  if (kind === 'cpu') {
    return formatCpu(base);
  }
  if (kind === 'bytes') {
    return formatBytes(base);
  }
  return formatCount(base);
}

/** 生成可 JSON 序列化的量视图（BigInt 以十进制字符串保留精度）。 */
export function quantityView(base, kind, raw = null) {
  return {
    raw: raw ?? null,
    kind,
    base: (base ?? 0n).toString(),
    display: formatQuantity(base ?? 0n, kind),
  };
}

/** 计算 part/whole 的百分比（保留两位小数的数字，仅用于展示）。 */
export function percentOf(part, whole) {
  if (whole <= 0n) {
    return null;
  }
  const hundredths = (part * 10_000n) / whole;
  return Number(hundredths) / 100;
}
