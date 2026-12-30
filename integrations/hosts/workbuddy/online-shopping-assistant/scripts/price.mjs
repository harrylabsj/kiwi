// Offline arithmetic for one verified offer. All monetary inputs are integer fen.
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function amount(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid nonnegative integer');
  return value;
}

export function quote(input) {
  const { goods, fees, threshold, reduction, quantity, basis } = input;
  const eligible = threshold !== undefined && amount(goods) >= amount(threshold);
  if ((threshold === undefined) !== (reduction === undefined)) throw new Error('Incomplete promotion');
  if (reduction !== undefined && amount(reduction) > threshold) throw new Error('Invalid reduction');
  const discount = eligible ? reduction : 0;
  const subtotal = amount(goods) - discount;
  const total = fees == null ? null : amount(subtotal + amount(fees));
  let unitCost = null;
  if (quantity !== undefined || basis !== undefined) {
    if (!amount(quantity) || !amount(basis)) throw new Error('Invalid quantity or basis');
    if (total !== null) {
      // Round only once, after scaling the full cost to the requested unit.
      const numerator = BigInt(total) * BigInt(basis);
      const denominator = BigInt(quantity);
      unitCost = amount(Number((2n * numerator + denominator) / (2n * denominator)));
    }
  }
  return { discount, subtotal, total, unitCost };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  console.log(JSON.stringify(quote(JSON.parse(readFileSync(0, 'utf8')))));
}
