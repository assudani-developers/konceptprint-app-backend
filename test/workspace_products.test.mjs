import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNewProduct, buildProductBatch } from '../routes/workspace.js';

const categories = [{ id: 'cat-gifts', active: true }];

test('builds a product with sorted quantity tiers and catalogue defaults', () => {
  const result = buildNewProduct(
    {
      name: 'Executive Gift Box',
      categoryId: 'cat-gifts',
      tiers: [
        { min: 100, price: 250 },
        { min: 25, price: 320 },
      ],
    },
    categories,
    [],
  );

  assert.equal(result.error, undefined);
  assert.equal(result.product.slug, 'executive-gift-box');
  assert.deepEqual(result.product.tiers, [
    { min: 25, price: 320 },
    { min: 100, price: 250 },
  ]);
  assert.deepEqual(result.product.quantities, [25, 100]);
  assert.equal(result.product.active, true);
  assert.equal(result.product.trackStock, false);
});

test('rejects inactive or unknown categories and invalid quantity tiers', () => {
  assert.match(
    buildNewProduct({ name: 'Gift Box', categoryId: 'missing', tiers: [{ min: 1, price: 10 }] }, categories, []).error,
    /active category/,
  );
  assert.match(
    buildNewProduct({ name: 'Gift Box', categoryId: 'cat-gifts', tiers: [{ min: 0, price: 10 }] }, categories, []).error,
    /quantity of 1 or more/,
  );
  assert.match(
    buildNewProduct({ name: 'Gift Box', categoryId: 'cat-gifts', tiers: [{ min: 1, price: 10 }, { min: 1, price: 8 }] }, categories, []).error,
    /different minimum quantities/,
  );
});

test('rejects blank prices and invalid stock quantities', () => {
  const base = { name: 'Gift Box', categoryId: 'cat-gifts' };

  assert.match(
    buildNewProduct({ ...base, tiers: [{ min: 1, price: '' }] }, categories, []).error,
    /non-negative price/,
  );
  assert.match(
    buildNewProduct({ ...base, tiers: [{ min: 1, price: 10 }], stock: -1 }, categories, []).error,
    /whole numbers/,
  );
});

test('rejects duplicate slugs and SKUs', () => {
  const existing = [{ slug: 'executive-gift-box', sku: 'KP-001' }];

  assert.match(
    buildNewProduct({ name: 'Executive Gift Box', categoryId: 'cat-gifts', tiers: [{ min: 1, price: 10 }] }, categories, existing).error,
    /URL slug/,
  );
  assert.match(
    buildNewProduct({ name: 'New Product', categoryId: 'cat-gifts', sku: 'kp-001', tiers: [{ min: 1, price: 10 }] }, categories, existing).error,
    /SKU/,
  );
});

test('validates every batch row before accepting an import', () => {
  const rows = [
    { name: 'First Box', categoryId: 'cat-gifts', tiers: [{ min: 1, price: 10 }] },
    { name: 'First Box', categoryId: 'cat-gifts', tiers: [{ min: 1, price: 9 }] },
  ];
  const result = buildProductBatch(rows, categories, []);

  assert.equal(result.products, undefined);
  assert.match(result.error, /Row 3: Another product already uses this URL slug/);
});
