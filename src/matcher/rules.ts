// First rule set for the matcher: compares one lost report with one found report and says how
// alike they look, with a plain sentence for every signal it used. No database here.
// A coordinator reads the reasons and decides; a score never sends anything to anyone.

// --- Tuning. Every number the rules use lives here. ---

/** Points for the same kind of animal. Every suggestion has these. */
export const SAME_KIND_POINTS = 0.2;
/** Most points for time: given when found at the last-seen time, falling to 0 at TIME_FADE_HOURS. */
export const TIME_MAX_POINTS = 0.2;
export const TIME_FADE_HOURS = 7 * 24;
/** Most points for place. With coordinates on both reports: full points up to PLACE_NEAR_KM,
 * falling to 0 at PLACE_FAR_KM. Without: PLACE_POINTS_PER_WORD for each shared word. */
export const PLACE_MAX_POINTS = 0.3;
export const PLACE_NEAR_KM = 0.5;
export const PLACE_FAR_KM = 5;
export const PLACE_POINTS_PER_WORD = 0.1;
/** Most points for the descriptions, PER_WORD for each shared word. */
export const DESCRIPTION_MAX_POINTS = 0.3;
export const DESCRIPTION_POINTS_PER_WORD = 0.06;
/** A pair needs at least this score (and a place or description signal) to be suggested. */
export const SUGGESTION_THRESHOLD = 0.5;
/** A pet can be found up to this long BEFORE the time the owner gave (people guess times)... */
export const MAX_HOURS_FOUND_BEFORE = 6;
/** ...and up to this long after it. */
export const MAX_DAYS_FOUND_AFTER = 30;

/** Words too common to say anything about a particular animal or place. */
const STOP_WORDS = new Set([
  'the', 'and', 'with', 'near', 'for', 'from', 'was', 'were', 'has', 'had', 'have', 'his', 'her',
  'its', 'are', 'not', 'but', 'our', 'very', 'this', 'that', 'there', 'into', 'onto', 'under',
  'over', 'about', 'around', 'some',
  // Street-type words: almost every place has one, so they say nothing.
  'street', 'road', 'avenue', 'lane', 'drive', 'boulevard', 'highway', 'way', 'court',
  // Marks invented data, and words every report would use.
  'invented', 'pet', 'animal',
  // The kind is counted on its own.
  'dog', 'cat', 'bird', 'rabbit'
]);

const KIND_WORDS: Record<string, string> = {
  DOG: 'a dog',
  CAT: 'a cat',
  BIRD: 'a bird',
  RABBIT: 'a rabbit',
  OTHER: 'an animal of the same "other" kind'
};

export type LostSide = {
  disasterId: string;
  kind: string;
  description: string;
  lastSeenAt: Date;
  lastSeenPlace: string;
  lastSeenLat?: number | null;
  lastSeenLng?: number | null;
};

export type FoundSide = {
  disasterId: string;
  kind: string;
  description: string;
  foundAt: Date;
  foundPlace: string;
  foundLat?: number | null;
  foundLng?: number | null;
};

export type MatchScore = { score: number; reasons: string[] };

const HOUR_MS = 60 * 60 * 1000;

/** Lowercased words of at least 3 letters that are not stop words, in order, without repeats. */
export function significantWords(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && /\p{L}/u.test(w) && !STOP_WORDS.has(w));
  return [...new Set(words)];
}

/** Words of `a` that also appear in `b`, in the order they appear in `a`. */
function sharedWords(a: string, b: string): string[] {
  const inB = new Set(significantWords(b));
  return significantWords(a).filter((w) => inB.has(w));
}

/** Great-circle distance in kilometres. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function timeReason(hoursAfter: number): string {
  const size = Math.abs(hoursAfter);
  if (size < 1) return 'Found at about the same time the pet was last seen.';
  const amount = size < 48 ? plural(Math.round(size), 'hour') : plural(Math.round(size / 24), 'day');
  return hoursAfter > 0
    ? `Found ${amount} after the pet was last seen.`
    : `Found ${amount} before the time the pet was last seen (the owner's time may be a guess).`;
}

function distanceReason(km: number): string {
  const shown = km < 10 ? km.toFixed(1) : String(Math.round(km));
  return `Found about ${shown} km from where the pet was last seen.`;
}

export function scoreMatch(lost: LostSide, found: FoundSide): MatchScore | null {
  if (lost.disasterId !== found.disasterId || lost.kind !== found.kind) return null;

  const hoursAfter = (found.foundAt.getTime() - lost.lastSeenAt.getTime()) / HOUR_MS;
  if (Number.isNaN(hoursAfter)) return null;
  if (hoursAfter < -MAX_HOURS_FOUND_BEFORE || hoursAfter > MAX_DAYS_FOUND_AFTER * 24) return null;

  const reasons = [`Both reports are about ${KIND_WORDS[lost.kind] ?? 'the same kind of animal'}.`];
  let score = SAME_KIND_POINTS;

  // Time: closer is more.
  score += TIME_MAX_POINTS * Math.max(0, 1 - Math.abs(hoursAfter) / TIME_FADE_HOURS);
  reasons.push(timeReason(hoursAfter));

  // Place: distance when both reports have a map position, otherwise shared words.
  let placePoints = 0;
  const hasCoordinates =
    lost.lastSeenLat != null && lost.lastSeenLng != null && found.foundLat != null && found.foundLng != null;
  if (hasCoordinates) {
    const km = haversineKm(lost.lastSeenLat!, lost.lastSeenLng!, found.foundLat!, found.foundLng!);
    const closeness = (PLACE_FAR_KM - km) / (PLACE_FAR_KM - PLACE_NEAR_KM);
    placePoints = PLACE_MAX_POINTS * Math.min(1, Math.max(0, closeness));
    // Said even when far: a coordinator should see the distance either way.
    reasons.push(distanceReason(km));
  } else {
    const shared = sharedWords(lost.lastSeenPlace, found.foundPlace);
    if (shared.length > 0) {
      placePoints = Math.min(PLACE_MAX_POINTS, shared.length * PLACE_POINTS_PER_WORD);
      reasons.push(`Both places mention: ${shared.join(', ')}.`);
    }
  }
  score += placePoints;

  // Description: shared words.
  let descriptionPoints = 0;
  const sharedDescription = sharedWords(lost.description, found.description);
  if (sharedDescription.length > 0) {
    descriptionPoints = Math.min(DESCRIPTION_MAX_POINTS, sharedDescription.length * DESCRIPTION_POINTS_PER_WORD);
    reasons.push(`Both descriptions mention: ${sharedDescription.join(', ')}.`);
  }
  score += descriptionPoints;

  // Same kind at a plausible time is not enough on its own.
  if (placePoints === 0 && descriptionPoints === 0) return null;
  if (score < SUGGESTION_THRESHOLD) return null;

  return { score: Math.round(Math.min(1, score) * 1000) / 1000, reasons };
}
