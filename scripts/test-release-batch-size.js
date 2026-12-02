'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveExpectedBatchSize } = require('./validate-trial-release');

test('legacy release batches default to 30 when no batch size is declared', () => {
  assert.equal(resolveExpectedBatchSize({}, '2026-11-17', ''), 30);
});

test('an explicitly declared 10-trial slot is validated as 10', () => {
  assert.equal(resolveExpectedBatchSize({
    active_batch: { date: '2026-12-02', expected_new_unique_pages: 10, staged_new_page_count: 10 }
  }, '2026-12-02', ''), 10);
});

test('a historical 30-trial slot remains validated as 30', () => {
  assert.equal(resolveExpectedBatchSize({
    active_batch: { date: '2026-11-17', expected_new_unique_pages: 30, staged_new_page_count: 30 }
  }, '2026-11-17', ''), 30);
});

test('legacy roster can use an explicit environment override', () => {
  assert.equal(resolveExpectedBatchSize({}, '2026-12-02', '10'), 10);
});

test('stale active-batch dates are rejected rather than silently validated', () => {
  assert.throws(
    () => resolveExpectedBatchSize({ active_batch: { date: '2026-11-17', expected_new_unique_pages: 30 } }, '2026-12-02', ''),
    /does not match latest roster batch/
  );
});

test('invalid configured batch sizes are rejected', () => {
  assert.throws(
    () => resolveExpectedBatchSize({ active_batch: { date: '2026-12-02', expected_new_unique_pages: 'ten' } }, '2026-12-02', ''),
    /positive integer/
  );
});
