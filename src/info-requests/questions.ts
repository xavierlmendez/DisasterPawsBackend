// The set questions a coordinator can ask one side of a match suggestion. Only these sentences ever
// reach an owner or a holder: no free text from the coordinator does. Each one speaks only of that
// person's own report and never says why it is asked, so it cannot say anything about the other
// side (architecture rule 1). The coordinator's own words stay in the decision's note, which no
// owner or holder sees. A free-text line can be added once text is checked (day 13).
import type { InfoQuestion, ReportSide } from '@prisma/client';

export type SetQuestion = {
  key: InfoQuestion;
  /** A short label for the coordinator. */
  label: string;
  /** The sentence the owner reads on her lost report's page. */
  ownerReads: string;
  /** The sentence the holder (finder or shelter) reads on the found report's page. */
  holderReads: string;
};

export const SET_QUESTIONS: readonly SetQuestion[] = [
  {
    key: 'MARKINGS',
    label: 'Markings',
    ownerReads: 'Does your pet have any markings, scars or patches of colour that would tell it apart? Describe them.',
    holderReads: 'Does the animal have any markings, scars or patches of colour that would tell it apart? Describe them.'
  },
  {
    key: 'COLLAR',
    label: 'Collar or tag',
    ownerReads: 'Was your pet wearing a collar, a tag or a harness? Describe it.',
    holderReads: 'Is the animal wearing a collar, a tag or a harness? Describe it.'
  },
  {
    key: 'DESCRIPTION',
    label: 'Size and coat',
    ownerReads: 'About how big is your pet, and what is its coat like: colour, length, pattern?',
    holderReads: 'About how big is the animal, and what is its coat like: colour, length, pattern?'
  },
  {
    key: 'WHEN_WHERE',
    label: 'When and where',
    ownerReads: 'Can you say more exactly when and where you last saw your pet?',
    holderReads: 'Can you say more exactly when and where the animal was found?'
  }
];

export const INFO_QUESTION_KEYS = ['MARKINGS', 'COLLAR', 'DESCRIPTION', 'WHEN_WHERE'] as const satisfies readonly InfoQuestion[];

export const REPORT_SIDES = ['OWNER', 'HOLDER'] as const satisfies readonly ReportSide[];

/** The sentence one side reads for a question. */
export function sentenceFor(question: InfoQuestion, side: ReportSide): string {
  const q = SET_QUESTIONS.find((x) => x.key === question);
  if (!q) throw new Error(`Unknown set question: ${question}`);
  return side === 'OWNER' ? q.ownerReads : q.holderReads;
}
