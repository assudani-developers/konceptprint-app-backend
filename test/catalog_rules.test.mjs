import test from 'node:test';
import assert from 'node:assert/strict';
import { catIdsOf, inCategory, normCatIds, cleanPriceLists, withPriceList, isUnlimited } from '../lib/productCats.js';
import { lineArea, lineCharge } from '../routes/workspace.js';
import { findClientsInText } from '../lib/waAssistant.js';
import { categoryFromTitle } from '../lib/catalogueOcr.js';

test('a product can be in several categories, main one first', () => {
  const p = { categoryId: 'pens', categoryIds: ['gifts', 'pens', 'gifts'] };
  assert.deepEqual(catIdsOf(p), ['pens', 'gifts']);
  assert.ok(inCategory(p, 'gifts'));
  assert.ok(!inCategory({ categoryId: 'pens' }, 'gifts'));
  const cats = [{ id: 'pens' }, { id: 'gifts' }];
  assert.deepEqual(normCatIds(['gifts', 'nope'], 'pens', cats), ['pens', 'gifts']);
});

test('price lists: Customer (wholesale) slabs replace the normal ones; retired lists ignored', () => {
  const lists = cleanPriceLists({ wholesale: [{ min: 100, price: 40 }, { min: 50, price: 45 }], corporate: [{ min: 10, price: 80 }], other: [{ min: 1, price: 1 }] });
  assert.deepEqual(lists, { wholesale: [{ min: 50, price: 45 }, { min: 100, price: 40 }] });
  const mug = { tiers: [{ min: 1, price: 99 }], priceLists: lists };
  assert.equal(withPriceList(mug, 'wholesale').tiers[0].price, 45);
  assert.equal(withPriceList(mug, 'corporate').tiers[0].price, 99);
  assert.equal(withPriceList(mug, '').tiers[0].price, 99);
  assert.ok(isUnlimited({ unlimitedStock: true }));
});

test('job work by area: sq ft, sq inch and sq metre', () => {
  assert.equal(lineArea({ rateBasis: 'sqft', length: 6, width: 3, sizeUnit: 'ft', qty: 3 }).areaTotal, 54);
  assert.equal(lineCharge({ rateBasis: 'sqft', length: 6, width: 3, sizeUnit: 'ft', qty: 3, value: 12 }), 648);
  assert.equal(lineArea({ rateBasis: 'sqin', length: 4, width: 2, sizeUnit: 'in', qty: 100 }).areaTotal, 800);
  assert.equal(lineArea({ rateBasis: 'sqm', length: 200, width: 100, sizeUnit: 'cm', qty: 1 }).areaTotal, 2);
  assert.equal(lineCharge({ qty: 10, value: 5 }), 50);
});

test('assistant finds the client by name and is unsure when two match', () => {
  const clients = [
    { name: 'Rahul Sharma', company: 'Infosys', phone: '919876543210' },
    { name: 'Rahul Jain', company: 'TCS', phone: '919829012345' },
    { name: 'Priya Mehta', company: 'Wipro', phone: '919811111111' },
  ];
  const two = findClientsInText('Rahul ko pens ka link bhej do', clients);
  assert.equal(two.matches.length, 2);
  assert.equal(two.sure, false);
  const one = findClientsInText('rahul sharma ko bhej do', clients);
  assert.equal(one.sure, true);
  assert.equal(one.matches[0].company, 'Infosys');
  assert.equal(findClientsInText('Priya ko diary bhejo', clients).sure, true);
  assert.equal(findClientsInText('Amit ko bhejo', clients).matches.length, 0);
});

test('category name from a catalogue title', () => {
  assert.equal(categoryFromTitle('PEN COLLECTION CATALOGUE'), 'Pen');
  assert.equal(categoryFromTitle('', 'Bottles Collection_Catalogue_with prices.pdf'), 'Bottles');
});
