import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function integer(value, field, min) {
  if (!Number.isSafeInteger(value) || value < min) throw new Error(field + ' 数量不合规');
  return value;
}

function cents(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,13})(\.\d{1,2})?$/.test(value)) {
    throw new Error('请用最多两位小数的非负金额字符串');
  }
  const [major, minor = ''] = value.split('.');
  return BigInt(major) * 100n + BigInt(minor.padEnd(2, '0'));
}

function amount(value) {
  return String(value / 100n) + '.' + String(value % 100n).padStart(2, '0');
}

function day(value) {
  const date = new Date(value + 'T00:00:00Z');
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)
      || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error('日期须为有效的 YYYY-MM-DD');
  }
  return value;
}

export function check(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('需要一件商品的核价参数');
  const {qty, price, tiers = [], ship, stock, moq, asOf, validThrough, manual = false} = input;
  integer(qty, '采购', 1);
  if (!Array.isArray(tiers) || typeof manual !== 'boolean') throw new Error('核对阶梯和人工复核标记');
  let unit = cents(price);
  let matched = null;
  const seen = new Set();
  for (const tier of tiers) {
    const min = integer(tier?.min, '阶梯', 1);
    if (seen.has(min)) throw new Error('同一阶梯门槛有多条价格');
    seen.add(min);
    const offer = cents(tier.price);
    if (min <= qty && (matched === null || min > matched)) {
      matched = min;
      unit = offer;
    }
  }
  const goods = BigInt(qty) * unit;
  const checks = [];
  if (unit === 0n) checks.push('零价请确认');
  if (moq != null && qty < integer(moq, '起订', 1)) checks.push('未达起订量');
  if (stock == null) checks.push('库存待核实');
  else if (integer(stock, '库存', 0) < qty) checks.push('库存不足');
  if (asOf != null) day(asOf);
  if (validThrough != null) day(validThrough);
  if (asOf == null || validThrough == null) checks.push('有效期待核实');
  else if (asOf > validThrough) checks.push('已过有效期');
  if (ship == null) checks.push('运费待核实');
  if (manual) checks.push('店主要求人工复核');
  const total = ship == null ? null : amount(goods + cents(ship));
  return {draft: true, matched, unitPrice: amount(unit), goods: amount(goods), total, checks};
}

function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    console.log(JSON.stringify(check(input)));
  } catch (error) {
    console.error(error instanceof SyntaxError ? '输入不是有效 JSON' : error.message);
    process.exitCode = 1;
  }
}
