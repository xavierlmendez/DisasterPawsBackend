// Unit tests of the matcher's rules. No database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { SUGGESTION_THRESHOLD, scoreMatch, type FoundSide, type LostSide } from '../src/matcher/rules.js';

const HOUR_MS = 60 * 60 * 1000;
const LAST_SEEN = new Date('2026-11-20T18:00:00Z');

// The reference pair. Invented.
function lost(overrides: Partial<LostSide> = {}): LostSide {
  return {
    disasterId: 'disaster-a',
    kind: 'DOG',
    description: 'Beagle, three years old, brown and white, red collar with no tag. Answers to Biscuit.',
    lastSeenAt: LAST_SEEN,
    lastSeenPlace: 'Front porch on Alder Street, near the canal (invented)',
    ...overrides
  };
}

function found(overrides: Partial<FoundSide> = {}): FoundSide {
  return {
    disasterId: 'disaster-a',
    kind: 'DOG',
    description: 'Beagle, brown and white, red collar, no tag. Was hiding under my truck.',
    foundAt: new Date(LAST_SEEN.getTime() + 5 * HOUR_MS),
    foundPlace: 'Alder Street by the canal bridge (invented)',
    ...overrides
  };
}

describe('scoreMatch', () => {
  test('the reference pair is suggested with readable reasons', () => {
    const result = scoreMatch(lost(), found());
    assert.ok(result);
    assert.ok(result.score >= SUGGESTION_THRESHOLD && result.score <= 1, String(result.score));
    assert.deepEqual(result.reasons, [
      'Both reports are about a dog.',
      'Found 5 hours after the pet was last seen.',
      'Both places mention: alder, canal.',
      'Both descriptions mention: beagle, brown, white, red, collar, tag.'
    ]);
  });

  test('a different kind is not a match', () => {
    assert.equal(scoreMatch(lost(), found({ kind: 'CAT' })), null);
  });

  test('a different disaster is not a match', () => {
    assert.equal(scoreMatch(lost(), found({ disasterId: 'disaster-b' })), null);
  });

  test('found long before the pet was last seen is not a match', () => {
    assert.equal(scoreMatch(lost(), found({ foundAt: new Date(LAST_SEEN.getTime() - 7 * HOUR_MS) })), null);
  });

  test('found a little before the last-seen time is still a match (times are guesses)', () => {
    const result = scoreMatch(lost(), found({ foundAt: new Date(LAST_SEEN.getTime() - 3 * HOUR_MS) }));
    assert.ok(result);
    assert.ok(result.reasons[1].startsWith('Found 3 hours before'), result.reasons[1]);
  });

  test('found 40 days later is not a match', () => {
    assert.equal(scoreMatch(lost(), found({ foundAt: new Date(LAST_SEEN.getTime() + 40 * 24 * HOUR_MS) })), null);
  });

  test('found 3 days later says days', () => {
    const result = scoreMatch(lost(), found({ foundAt: new Date(LAST_SEEN.getTime() + 72 * HOUR_MS) }));
    assert.ok(result);
    assert.equal(result.reasons[1], 'Found 3 days after the pet was last seen.');
  });

  test('same kind and time with nothing shared in place or description is not a match', () => {
    const result = scoreMatch(
      lost(),
      found({
        foundAt: LAST_SEEN,
        description: 'Small black one with a blue harness, very shy.',
        foundPlace: 'Pine Hollow trailhead (invented)'
      })
    );
    assert.equal(result, null);
  });

  test('coordinates on both reports give a distance reason', () => {
    const result = scoreMatch(
      lost({ lastSeenLat: 29.95, lastSeenLng: -90.07 }),
      found({ foundLat: 29.9536, foundLng: -90.07, foundAt: new Date(LAST_SEEN.getTime() + 20 * 60 * 1000) })
    );
    assert.ok(result);
    assert.ok(result.reasons.includes('Found about 0.4 km from where the pet was last seen.'), result.reasons.join(' | '));
    assert.ok(result.reasons.includes('Found at about the same time the pet was last seen.'));
    assert.ok(!result.reasons.some((r) => r.startsWith('Both places mention')));
  });
});
