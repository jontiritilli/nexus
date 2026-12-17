// Fixtures for the paraphrase harness. Everything is fictional.
// M and Q come from dataset.mjs (50 memories, 30 queries). Distractors pad the vault
// so rescue slots can be measured as it grows. Generation is deterministic.
import { M, Q } from './dataset.mjs';

export { M, Q };

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NAMES = ['Tamsin', 'Bram', 'Odalys', 'Piers', 'Linnea', 'Cato', 'Verity', 'Joaquin', 'Marit', 'Dov'];
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const PETS = ['beagle', 'tabby cat', 'parrot', 'greyhound', 'rabbit', 'tortoise'];
const BOOKS = ['a naval history of the Baltic', 'a field guide to lichens', 'a thriller set in Reykjavik', 'a biography of a clockmaker'];
const DISHES = ['lentil soup', 'shakshuka', 'braised leeks', 'miso eggplant', 'plum cake', 'barley risotto'];
const PLANTS = ['tomatoes', 'dahlias', 'rosemary', 'sweet peas', 'figs', 'sunflowers'];
const GAMES = ['Carcassonne', 'Azul', 'Dominion', 'Wingspan', 'Ticket to Ride'];
const CARS = ['hatchback', 'station wagon', 'pickup', 'electric sedan'];
const HOBBIES = ['cello', 'pottery', 'film photography', 'birdwatching', 'chess', 'bookbinding'];

// Some templates sit near the gold topics on purpose: fitness, allergies, money, work, family.
const TEMPLATES = [
  (r, p) => `${p(NAMES)} walks a ${p(PETS)} every ${p(DAYS)} before breakfast.`,
  (r, p) => `The user is reading ${p(BOOKS)} and plans to finish it by the end of the month.`,
  (r, p) => `Favorite weeknight dinner is ${p(DISHES)}, usually cooked on ${p(DAYS)}.`,
  (r, p) => `The user planted ${p(PLANTS)} in the raised bed and waters them every ${p(DAYS)}.`,
  (r, p) => `Board game night is ${p(DAYS)} with ${p(NAMES)}; the current favorite is ${p(GAMES)}.`,
  (r, p) => `The ${p(CARS)} is due for an oil change in ${1 + Math.floor(r() * 9)} weeks.`,
  (r, p) => `The user practices ${p(HOBBIES)} for ${20 + Math.floor(r() * 4) * 10} minutes after dinner.`,
  (r, p) => `The neighbor ${p(NAMES)} borrows the ladder most ${p(DAYS)}s and returns it clean.`,
  (r, p) => `The user swims laps at the community pool on ${p(DAYS)} mornings.`,
  (r, p) => `${p(NAMES)} is allergic to cats, so visits happen at the user's place.`,
  (r, _p) => `The user donates ${2 + Math.floor(r() * 8)} percent of income to a local food bank each quarter.`,
  (r, p) => `The dentist appointment is on ${p(DAYS)} at ${8 + Math.floor(r() * 8)}am.`,
  (r, p) => `The user's cousin ${p(NAMES)} runs a bakery and ships a box every holiday.`,
  (r, _p) => `The standing desk is set to ${70 + Math.floor(r() * 20)} centimeters and the monitor sits on an arm.`,
  (r, p) => `The user keeps a paper planner and reviews it every ${p(DAYS)} evening.`,
  (r, _p) => `The user's lunch break at the office is ${11 + Math.floor(r() * 3)}:30, usually a walk around the block.`,
];

/** Deterministic extra memories. Keys start at d001. */
export function distractors(count, seed = 1337) {
  const r = rng(seed);
  const p = (list) => list[Math.floor(r() * list.length)];
  const out = [];
  const seen = new Set();
  let guard = 0;
  while (out.length < count && guard++ < count * 40) {
    const text = TEMPLATES[Math.floor(r() * TEMPLATES.length)](r, p);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push([`d${String(out.length + 1).padStart(3, '0')}`, 'context', 'normal', text]);
  }
  return out;
}

export const SCALES = [50, 200, 500];
