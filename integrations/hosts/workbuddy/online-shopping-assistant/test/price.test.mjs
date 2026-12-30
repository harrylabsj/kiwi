import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { quote } from '../scripts/price.mjs';

test('compare basket totals including fillers, not just the advertised saving', () => {
  const promo = { threshold: 30000, reduction: 2000, fees: 0 };
  const base = quote({ ...promo, goods: 28900 });
  assert.equal(base.discount, 0);
  assert.equal(base.total - quote({ ...promo, goods: 30400 }).total, 500);
  assert.equal(base.total - quote({ ...promo, goods: 30400, fees: 800 }).total, -300);
  assert.equal(quote({ ...promo, goods: 30000 }).total, 28000);
  assert.equal(quote({ goods: 28000, fees: 0 }).total, 28000);
});

test('unknown fees prevent ranking even when the threshold was met', () => {
  const input = { goods: 32000, threshold: 30000, reduction: 2000, quantity: 2000, basis: 500 };
  assert.deepEqual(quote(input), { discount: 2000, subtotal: 30000, total: null, unitCost: null });
  assert.equal(quote({ ...input, fees: null }).total, null);
  assert.deepEqual(quote({ ...input, fees: 800 }), { discount: 2000, subtotal: 30000, total: 30800, unitCost: 7700 });
});

test('unit cost and basket price can favor different packs; round half up', () => {
  const perLitre = (goods, quantity) => quote({ goods, fees: 0, quantity, basis: 1000 });
  assert.equal(perLitre(1800, 2000).unitCost, 900);
  assert.equal(perLitre(2400, 3000).unitCost, 800);
  assert.equal(perLitre(5990, 6000).unitCost, 998);
  assert.equal(perLitre(1999, 2000).unitCost, 1000);
});

test('reject invalid fen, impossible promotions and ambiguous units', () => {
  for (const fields of [{ goods: 3.5 }, { fees: -1 }, { fees: '0' }, { threshold: 10 },
    { reduction: 1 }, { threshold: 5, reduction: 6 }, { quantity: 0, basis: 1 }, { basis: 500 }]) {
    assert.throws(() => quote({ goods: 100, ...fields }));
  }
});

test('CLI returns JSON through a symlinked directory', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'kiwi-price-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const dir = join(tmp, 'scripts');
  symlinkSync(new URL('../scripts/', import.meta.url), dir, 'dir');
  const output = execFileSync(process.execPath, [join(dir, 'price.mjs')], {
    input: JSON.stringify({ goods: 48900, fees: 900 }), encoding: 'utf8',
  });
  assert.equal(JSON.parse(output).total, 49800);
});
