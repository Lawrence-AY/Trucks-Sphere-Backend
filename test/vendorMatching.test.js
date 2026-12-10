const test = require('node:test');
const assert = require('node:assert');
const { matchVendor, normalizeName } = require('../src/utils/vendorMatching');

const VENDORS = [
  { id: 'V001', name: 'Spades Atlas Company Limited', companyName: 'Spades Atlas Company Limited' },
  { id: 'V002', name: 'Basuba Limited', companyName: 'Basuba Limited' },
  { id: 'V003', name: 'Hindi General Agencies Limited', companyName: 'Hindi General Agencies Limited' },
  { id: 'V004', name: 'Wellselect Enterprises Limited', companyName: 'Wellselect Enterprises Limited' },
  { id: 'V005', name: 'Tononoka Rolling Mills Limited', companyName: 'Tononoka Rolling Mills Limited' },
];

function topVendorId(result) {
  if (result.match) return result.match.id;
  return result.candidates.length ? result.candidates[0].vendor.id : null;
}

test('exact match resolves to the vendor', () => {
  const r = matchVendor('Spades Atlas Company Limited', VENDORS);
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.match.id, 'V001');
});

test('case and whitespace differences resolve', () => {
  const r = matchVendor('  spades atlas company LIMITED  ', VENDORS);
  assert.strictEqual(topVendorId(r), 'V001');
});

test('LTD abbreviation resolves to Limited', () => {
  const r = matchVendor('Spades Atlas Company Ltd', VENDORS);
  assert.strictEqual(topVendorId(r), 'V001');
});

test('missing S typo (SPADE) resolves to SPADES', () => {
  const r = matchVendor('Spade Atlas Company Ltd', VENDORS);
  assert.strictEqual(topVendorId(r), 'V001');
});

test('ATALAS typo resolves to ATLAS', () => {
  const r = matchVendor('Spade Atalas Company', VENDORS);
  assert.strictEqual(topVendorId(r), 'V001');
});

test('all six production Spades Atlas variants rank V001 first', () => {
  const variants = [
    'SPADES ATLAS LIMITED',
    'SPADES ATLAS',
    'SPADES ATLAS COMPANY LTD',
    'SPADE ATLAS COMPANY LTD',
    'SPADES ATLAS COMPANY',
    'SPADE ATALAS COMPANY',
  ];
  for (const v of variants) {
    const r = matchVendor(v, VENDORS);
    assert.strictEqual(topVendorId(r), 'V001', 'variant "' + v + '" should resolve to V001 (status=' + r.status + ', score=' + r.score + ')');
  }
});

test('unknown name does not match', () => {
  const r = matchVendor('Totally Unknown Vendor XYZ', VENDORS);
  assert.strictEqual(r.match, null);
  assert.strictEqual(r.status, 'no_match');
});

test('two near-identical vendors are ambiguous, not auto-matched', () => {
  const vendors = [
    { id: 'V001', name: 'Atlas Cement Limited', companyName: 'Atlas Cement Limited' },
    { id: 'V002', name: 'Atlas Cement Company', companyName: 'Atlas Cement Company' },
  ];
  const r = matchVendor('Atlas Cement', vendors);
  assert.strictEqual(r.status, 'ambiguous');
  assert.strictEqual(r.match, null);
});

test('shared vendor tokens do not auto-match distinct full names', () => {
  const vendors = [
    { id: 'V010', name: 'UNITED ENGINEERING LIMITED' },
    { id: 'V011', name: 'UNITED TOOLS LIMITED' },
  ];
  const r = matchVendor('UNITED ENGINEERING LIMITED', vendors);
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.match.id, 'V010');
  const different = matchVendor('UNITED TOOLS LIMITED', [{ id: 'V010', name: 'UNITED ENGINEERING LIMITED' }]);
  assert.notStrictEqual(different.status, 'auto');
  assert.strictEqual(different.match, null);
});

test('normalizeName strips punctuation and normalises suffixes', () => {
  assert.strictEqual(normalizeName('ABC Construction Ltd.'), 'abc construction limited');
  assert.strictEqual(normalizeName('ABC & Co'), 'abc company');
});

test('approved alias resolves to the vendor', () => {
  const vendors = [
    { id: 'V100', name: 'Nairobi Cement Suppliers', companyName: 'Nairobi Cement Suppliers' },
    { id: 'V101', name: 'Other Vendor Ltd', companyName: 'Other Vendor Ltd' },
  ];
  const aliases = [{ vendorId: 'V100', alias: 'NBI CEM SUP' }];
  const r = matchVendor('NBI CEM SUP', vendors, { aliases });
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.match.id, 'V100');
});

test('vendor registry aliases resolve to the exact vendor identity', () => {
  const r = matchVendor('NBI CEM SUP', [{ id: 'V100', companyName: 'Nairobi Cement Suppliers', aliases: ['NBI CEM SUP'] }]);
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.match.id, 'V100');
});

test('HINDI agency aliases resolve to General Agencies and do not affect HINDI WATER', () => {
  const vendors = [
    { id: 'V003', name: 'HINDI GENERAL AGENCIES LIMITED' },
    { id: 'V006', name: 'HINDI WATER' },
  ];
  for (const name of ['HINDI GEN AGENCY LTD', 'HINDI GEN AGENCY LIMITED']) {
    const result = matchVendor(name, vendors);
    assert.strictEqual(result.status, 'exact');
    assert.strictEqual(result.match.id, 'V003');
  }
  const water = matchVendor('HINDI WATER', vendors);
  assert.strictEqual(water.status, 'exact');
  assert.strictEqual(water.match.id, 'V006');
});

test('SPADES ATLAS resolves to SPADES ATLAS COMPANY LIMITED', () => {
  const vendors = [
    { id: 'V007', name: 'SPADES ATLAS COMPANY LIMITED' },
    { id: 'V008', name: 'HINDI WATER' },
    { id: 'V009', name: 'HINDI GENERAL AGENCIES LIMITED' },
  ];
  const result = matchVendor('SPADES ATLAS', vendors);
  assert.strictEqual(result.status, 'exact');
  assert.strictEqual(result.match.id, 'V007');
  const water = matchVendor('HINDI WATER', vendors);
  assert.strictEqual(water.status, 'exact');
  assert.strictEqual(water.match.id, 'V008');
});

