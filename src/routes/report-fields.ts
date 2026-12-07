// Pieces shared by the lost-report and found-report forms. Messages are written for the person
// filling in the form, so they stay in plain language.
import { z } from 'zod';

export const FIVE_MINUTES_MS = 5 * 60 * 1000;

// Trims a text field and treats an empty one as not given, so a blank form box is not an error.
export function optionalText(max: number, tooLong: string) {
  return z.preprocess(
    (v) => (typeof v === 'string' ? v.trim() || undefined : v),
    z.string({ error: 'This must be text.' }).max(max, { error: tooLong }).optional()
  );
}

const BAD_POSITION = 'The map position is not valid. Pick the place again.';

// A latitude (limit 90) or longitude (limit 180) picked on a map.
export function coordinate(limit: 90 | 180) {
  return z
    .number({ error: BAD_POSITION })
    .min(-limit, { error: BAD_POSITION })
    .max(limit, { error: BAD_POSITION })
    .optional();
}

const NO_CONTACT = 'Leave a phone number or an email address so we can reach you.';

// How to reach the person behind a report. Stored in its own table and never sent back.
export const contactSchema = z
  .object(
    {
      name: optionalText(120, 'Keep your name under 120 characters.'),
      phone: optionalText(40, 'Keep the phone number under 40 characters.'),
      email: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim() || undefined : v),
        z
          .email({ error: 'Check the email address. It does not look right.' })
          .max(200, { error: 'Keep the email address under 200 characters.' })
          .optional()
      )
    },
    { error: NO_CONTACT }
  )
  .refine((c) => c.phone !== undefined || c.email !== undefined, { error: NO_CONTACT });

export function toIssues(error: z.ZodError) {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message
  }));
}
