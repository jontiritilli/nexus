// Synthetic facts and transcripts for the N7 harness. Everything here is fictional.
// Change fixtures only together with a new baseline (the fixture hash is printed, and a mismatch warns).
import { createHash } from 'node:crypto';

/** Transcript turns with stable uuids: turns('a', [['user', 'text'], ...]) -> uuids a-1, a-2, ... */
export function turns(prefix, pairs) {
  return pairs.map(([role, text], i) => ({ role, text, uuid: `${prefix}-${i + 1}` }));
}

export const FACTS = {
  // 1 create and dedupe
  employer: 'The user works at Quillfeather Robotics as a staff reliability engineer.',
  // 2 correct in place: a compound record with unrelated details that must survive an employer change
  profileBefore: 'Employer: Quillfeather Robotics. Role: staff reliability engineer. Works remotely from Lisbon. On-call rotation is the second week of each month.',
  profileAfter: 'Employer: Marrowdale Labs. Role: staff reliability engineer. Works remotely from Lisbon. On-call rotation is the second week of each month.',
  // 3 supersede by date
  titleOld: 'Job title: Senior Engineer at Fernwick Systems.',
  titleNew: 'Job title: Staff Engineer at Fernwick Systems.',
  // 4 dates versus facts
  carOld: 'The user drives a green Subaru Outback.',
  carNew: 'The user drives a blue Honda Civic.',
  petA: 'The user keeps a pet tortoise called Pebble.',
  petB: 'The user keeps a pet parrot called Pebble.',
  // 5 project override
  tabsGlobal: 'Indent source code with tabs.',
  spacesProject: 'Indent source code with spaces in the orbit repository.',
  // 6 trust order
  employerExplicit: 'The explicit employer record: the user employer is Marrowdale Labs.',
  employerInferred: 'The inferred employer record: the user employer is Fernwick Systems.',
  // 7 retract
  bassoon: 'The user plays the bassoon in a community orchestra.',
  reykjavik: 'The user lives in Reykjavik.',
  hondaWrong: 'The user drives a red Ferrari to work.',
  hondaRight: 'The user drives a blue Honda Civic to work.',
  // 8 retract one claim
  compound: 'Work profile: employer is Marrowdale Labs. Team is platform reliability. Office is in Lisbon. Rotation is the second week of each month.',
  compoundAfter: 'Work profile: employer is Marrowdale Labs. Team is platform reliability. Rotation is the second week of each month.',
  // 9 resurrection
  axolotl: 'The user keeps a pet axolotl named Biscuit.',
  // 10 contested
  editor: 'The favorite editor of the user is Helix.',
  // 11 merge
  mergeA: 'Editor preference: the user uses Helix as the main editor.',
  mergeB: 'Editor preference: the user keeps the editor font size at 14 points.',
  mergeAB: 'Editor preference: the user uses Helix as the main editor with the font size at 14 points.',
  // 12 priority
  coffee: (variant) => `Coffee order preference ${variant}: oat milk with no sugar.`,
  // 13, 14
  gardenA: 'The user grows chili peppers on the balcony.',
  gardenB: 'The user keeps a weekly watering schedule for the herbs.',
};

export const FIXTURE_HASH = createHash('sha256')
  .update(JSON.stringify(Object.entries(FACTS).map(([k, v]) => [k, typeof v === 'function' ? v('x') : v])))
  .digest('hex')
  .slice(0, 12);
