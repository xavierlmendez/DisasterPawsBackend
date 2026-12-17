// WARNING: these endpoints are UNAUTHENTICATED. There is no coordinator sign-in yet, so anyone
// who can reach the API can read the queue, which holds owners' and finders' report text, and
// anyone can record a decision on a match suggestion under any name they type, which approves
// the match and creates its introduction. They must not be exposed outside a developer's
// machine before coordinator sign-in exists.
//
// The coordinator's queue: match suggestions (PENDING by default, highest score first, then
// oldest first), one suggestion with its decisions, info requests and audit trail (a withdrawn one
// also says why it was withdrawn), the endpoint
// that records a decision, and the set questions an ask can use. Contact details are never selected (architecture rule 2), and a
// suggestion without reasons is not shown (rule 4).
import type { FastifyInstance } from 'fastify';
import type { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { optionalText, toIssues } from './report-fields.js';
import { decide } from '../decisions/decide.js';
import { INFO_QUESTION_KEYS, REPORT_SIDES, SET_QUESTIONS } from '../info-requests/questions.js';

const STATUS_FILTERS = ['PENDING', 'NEEDS_INFO', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'all'] as const;

const queueQuery = z.object({
  disasterId: z.string({ error: 'Give one disaster id.' }).min(1, { error: 'Give one disaster id.' }).optional(),
  status: z
    .enum(STATUS_FILTERS, { error: 'Choose a status: PENDING, NEEDS_INFO, APPROVED, REJECTED, WITHDRAWN or all.' })
    .default('PENDING')
});

const NO_NAME = 'Put your name on the decision.';

// A rejection must say why; an ask for more information must say who to ask and what. `when`
// makes each check run even if other fields have problems, so the coordinator sees every problem
// at once.
function outcomeIs(...outcomes: ('APPROVED' | 'REJECTED' | 'NEEDS_INFO')[]) {
  return (payload: { value: unknown }) => {
    const v = payload.value as { outcome?: unknown } | null | undefined;
    return typeof v === 'object' && v !== null && outcomes.includes(v.outcome as never);
  };
}

const NO_SIDE = 'Choose who to ask: the owner or the holder.';
const NO_QUESTION = 'Choose what to ask.';
const ONLY_FOR_ASK = 'Only a request for more information names who to ask and what.';

const decisionBody = z
  .object(
    {
      outcome: z.enum(['APPROVED', 'REJECTED', 'NEEDS_INFO'], {
        error: 'Choose approve, reject or needs more information.'
      }),
      coordinator: z
        .string({ error: NO_NAME })
        .trim()
        .min(1, { error: NO_NAME })
        .max(120, { error: 'Keep your name under 120 characters.' }),
      note: optionalText(1000, 'Keep the note under 1000 characters.'),
      // NEEDS_INFO only. The question is a key from src/info-requests/questions.ts: the person
      // asked reads its fixed sentence, never the coordinator's own words.
      askSide: z.enum(REPORT_SIDES, { error: NO_SIDE }).optional(),
      question: z.enum(INFO_QUESTION_KEYS, { error: 'Choose one of the set questions.' }).optional()
    },
    { error: 'The decision could not be read. Try sending it again.' }
  )
  .refine((d) => d.outcome !== 'REJECTED' || d.note !== undefined, {
    path: ['note'],
    error: 'Say why you are rejecting this match.',
    when: outcomeIs('REJECTED')
  })
  .refine((d) => d.outcome !== 'NEEDS_INFO' || d.askSide !== undefined, {
    path: ['askSide'],
    error: NO_SIDE,
    when: outcomeIs('NEEDS_INFO')
  })
  .refine((d) => d.outcome !== 'NEEDS_INFO' || d.question !== undefined, {
    path: ['question'],
    error: NO_QUESTION,
    when: outcomeIs('NEEDS_INFO')
  })
  .refine((d) => d.outcome === 'NEEDS_INFO' || (d.askSide === undefined && d.question === undefined), {
    path: ['askSide'],
    error: ONLY_FOR_ASK,
    when: outcomeIs('APPROVED', 'REJECTED')
  });

const decisionFields = {
  id: true, createdAt: true, outcome: true, coordinator: true, note: true
} satisfies Prisma.DecisionSelect;

// Everything a coordinator sees about a suggestion. No contact details, ever.
const suggestionFields = {
  id: true,
  createdAt: true,
  status: true,
  score: true,
  reasons: true,
  lostReport: {
    select: {
      id: true,
      createdAt: true,
      kind: true,
      description: true,
      lastSeenAt: true,
      lastSeenPlace: true,
      disaster: { select: { id: true, name: true, region: true } }
    }
  },
  foundReport: {
    select: {
      id: true,
      createdAt: true,
      kind: true,
      description: true,
      foundAt: true,
      foundPlace: true,
      holderKind: true,
      shelterName: true
    }
  },
  decisions: { select: decisionFields, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 },
  // The coordinator reads the answers here. The question is the key; the sentence each side read
  // is in GET /info-request-questions.
  infoRequests: {
    select: { id: true, createdAt: true, side: true, question: true, answer: true, answeredAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  },
  introduction: { select: { id: true, createdAt: true, ownerNotifiedAt: true, holderNotifiedAt: true } }
} satisfies Prisma.MatchSuggestionSelect;

type SuggestionRow = Prisma.MatchSuggestionGetPayload<{ select: typeof suggestionFields }>;

/**
 * Why a suggestion left the queue without a decision: when, which of its reports closed, and why
 * that report closed. A coordinator is told this, a pet that has passed included; no owner or
 * holder ever is.
 */
type Withdrawal = { at: Date; closedReport: 'LOST' | 'FOUND'; closedReason: string | null };

/**
 * The withdrawal of each withdrawn suggestion, read from its `suggestion.withdrawn` audit entry
 * (there is no column for it). Day 7's entries have no `closedReport`: only a lost report's close
 * withdrew anything then, so they read as LOST.
 */
async function withdrawalsFor(prisma: PrismaClient, rows: { id: string; status: string }[]) {
  const ids = rows.filter((r) => r.status === 'WITHDRAWN').map((r) => r.id);
  const found = new Map<string, Withdrawal>();
  if (ids.length === 0) return found;
  const entries = await prisma.auditEntry.findMany({
    where: { subjectType: 'MatchSuggestion', action: 'suggestion.withdrawn', subjectId: { in: ids } },
    orderBy: [{ at: 'asc' }, { id: 'asc' }],
    select: { subjectId: true, at: true, detail: true }
  });
  for (const e of entries) {
    if (found.has(e.subjectId)) continue; // A suggestion is withdrawn once; the first entry is it.
    const d = (e.detail ?? {}) as { closedReport?: unknown; closedReason?: unknown };
    found.set(e.subjectId, {
      at: e.at,
      closedReport: d.closedReport === 'FOUND' ? 'FOUND' : 'LOST',
      closedReason: typeof d.closedReason === 'string' ? d.closedReason : null
    });
  }
  return found;
}

// Both reports of a suggestion are in the same disaster; it is shown once, at the top. The
// newest decision is the only one the list shows. `withdrawal` is null unless it was withdrawn.
function shape(
  { lostReport: { disaster, ...lostReport }, foundReport, decisions, ...s }: SuggestionRow,
  withdrawal: Withdrawal | null
) {
  return { ...s, disaster, lostReport, foundReport, latestDecision: decisions[0] ?? null, withdrawal };
}

export async function matchSuggestionRoutes(app: FastifyInstance, { prisma }: { prisma: PrismaClient }) {
  // The set questions, so the coordinator's panel shows exactly what the person will read.
  app.get('/info-request-questions', async () => ({ questions: SET_QUESTIONS }));

  app.get('/match-suggestions', async (req, reply) => {
    const parsed = queueQuery.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_query', issues: toIssues(parsed.error) });
    }
    const { disasterId, status } = parsed.data;

    const rows = await prisma.matchSuggestion.findMany({
      where: {
        ...(status === 'all' ? {} : { status }),
        reasons: { isEmpty: false },
        ...(disasterId ? { lostReport: { disasterId } } : {})
      },
      orderBy: [{ score: 'desc' }, { createdAt: 'asc' }],
      select: suggestionFields
    });

    const withdrawals = await withdrawalsFor(prisma, rows);
    const suggestions = rows.map((r) => shape(r, withdrawals.get(r.id) ?? null));
    // The pending queue keeps its order: best first. Every other view shows the most recently
    // decided or withdrawn first; suggestions never decided (pending) come after, newest first.
    if (status !== 'PENDING') {
      const decidedAt = (s: (typeof suggestions)[number]) =>
        (s.withdrawal?.at ?? s.latestDecision?.createdAt)?.getTime() ?? -Infinity;
      suggestions.sort(
        (a, b) => decidedAt(b) - decidedAt(a) || b.createdAt.getTime() - a.createdAt.getTime()
      );
    }
    return { suggestions };
  });

  app.get('/match-suggestions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await prisma.matchSuggestion.findFirst({
      where: { id, reasons: { isEmpty: false } },
      select: suggestionFields
    });
    if (!row) return reply.code(404).send({ error: 'unknown_suggestion' });

    const decisions = await prisma.decision.findMany({
      where: { suggestionId: id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: decisionFields
    });
    // AuditEntry has no sequence number; `at` then id (a cuid, which grows with time) orders
    // entries written in the same millisecond.
    const audit = await prisma.auditEntry.findMany({
      where: { subjectType: 'MatchSuggestion', subjectId: id },
      orderBy: [{ at: 'asc' }, { id: 'asc' }],
      select: { id: true, at: true, actor: true, action: true, detail: true }
    });
    const withdrawal = (await withdrawalsFor(prisma, [row])).get(row.id) ?? null;
    return { suggestion: { ...shape(row, withdrawal), decisions, audit } };
  });

  app.post('/match-suggestions/:id/decisions', async (req, reply) => {
    const parsed = decisionBody.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_decision', issues: toIssues(parsed.error) });
    }
    const { id } = req.params as { id: string };
    const result = await decide(prisma, { suggestionId: id, ...parsed.data });

    if (result.kind === 'unknown_suggestion') return reply.code(404).send({ error: 'unknown_suggestion' });
    if (result.kind === 'already_decided') {
      return reply.code(409).send({ error: 'already_decided', status: result.status });
    }
    if (result.kind === 'request_open') return reply.code(409).send({ error: 'request_open' });
    if (result.kind === 'report_closed') {
      return reply.code(409).send({ error: 'report_closed', report: result.report });
    }
    const { decision, suggestion, introduction, infoRequest } = result;
    return reply.code(201).send({ decision, suggestion, introduction, infoRequest });
  });
}
