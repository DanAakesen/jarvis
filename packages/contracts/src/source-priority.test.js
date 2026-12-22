import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultTiboResetWatch, normalizePrioritizedXWatches, normalizeXWatches, isSourcePriority } from './index.js';

test('the legacy and opted-in watch shapes are disjoint for nonempty lists', () => {
  const legacy = { ...defaultTiboResetWatch, interest: 'Codex usage resets and other updates' };
  assert.deepEqual(normalizeXWatches([legacy]), [legacy]);
  assert.equal(normalizePrioritizedXWatches([legacy]), null);
  for (const priority of ['critical', 'high', 'normal']) {
    const watch = { ...legacy, priority };
    assert.equal(isSourcePriority(priority), true);
    assert.equal(normalizeXWatches([watch]), null);
    assert.deepEqual(normalizePrioritizedXWatches([{ ...watch, handle: '@ThSottiaux' }]), [watch]);
    assert.equal(normalizePrioritizedXWatches([watch, legacy]), null);
    assert.equal(normalizePrioritizedXWatches([{ ...watch, extra: 1 }]), null);
  }
  for (const priority of ['High', 'urgent', 0, null]) {
    assert.equal(isSourcePriority(priority), false);
    assert.equal(normalizePrioritizedXWatches([{ ...legacy, priority }]), null);
  }
});
