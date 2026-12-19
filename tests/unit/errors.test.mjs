// The state machines match Retry/Catch rules on error names. This test makes
// sure every error name used in the ASL files exists in src/shared/errors.mjs
// with exactly that name, independent of class names (which bundlers may rename).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import * as errors from '../../src/shared/errors.mjs';

const asl = readFileSync(new URL('../../statemachines/order-processing.asl.json', import.meta.url), 'utf8');

describe('error names (contract with the state machines)', () => {
  it('each exported error carries its own explicit name', () => {
    for (const [exportName, ErrorClass] of Object.entries(errors)) {
      assert.equal(new ErrorClass('x').name, exportName);
      assert.ok(new ErrorClass('x') instanceof Error);
    }
  });

  it('every custom error referenced in the order workflow is defined', () => {
    const referenced = [...asl.matchAll(/"([A-Za-z]+Error)"/g)].map((m) => m[1]);
    assert.ok(referenced.length > 0);
    for (const name of new Set(referenced)) assert.ok(errors[name], `${name} is defined in errors.mjs`);
  });

  it('keeps details for logging', () => {
    assert.deepEqual(new errors.OutOfStockError('x', { productId: 'P1' }).details, { productId: 'P1' });
  });
});
