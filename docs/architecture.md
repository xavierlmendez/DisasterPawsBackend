# Architecture

How DisasterPaws is put together, at the level needed to start building. The flows it serves
are in [user-flows.md](user-flows.md); terms are defined in [CONTEXT.md](../CONTEXT.md). This is
the plan on day 1, not a description of finished software.

```mermaid
flowchart TB
    subgraph Phone["On the phone"]
        Web[Web app]
    end
    subgraph Server["On the server"]
        API[API]
        Matcher[Matcher]
        Queue[Coordinator's queue]
        Notifier[Notifier]
    end
    DB[(Database)]
    Audit[(Audit trail)]

    Web -->|reports| API
    API --> DB
    DB -->|new reports| Matcher
    Matcher -->|match suggestions| Queue
    Queue -->|approved only| Notifier
    Queue -->|every decision| Audit
    Notifier -->|introductions| Web
    Notifier --> Audit
```

## Parts

| Part | Job | Built with |
|---|---|---|
| Web app | Reporting forms for owners, finders and shelters; the coordinator's queue | Next.js, TypeScript |
| API | Accepts reports, serves the queue, records decisions | Fastify, TypeScript |
| Database | Nine tables: disasters, lost reports, found reports, contact details, match suggestions, decisions, introductions, reunions and the audit trail; see [data-model.md](data-model.md) | PostgreSQL through Prisma |
| Matcher | Compares new reports with open ones and writes match suggestions with reasons | Starts as rules (kind, distance, time); a model for descriptions and photos comes later |
| Coordinator's queue | Holds every match suggestion until a coordinator decides | Part of the API and the web app |
| Notifier | Sends introductions | Reads approved decisions only |
| Audit trail | Ordered record of decisions and introductions | Append-only table |

## Rules the design must keep

1. **A person approves every match.** The notifier can read approved decisions and nothing
   else, so there is no path from the matcher to a message. See
   [ADR 0001](adr/0001-a-person-approves-every-match.md).
2. **Contact details are private until both sides choose.** They are stored apart from the
   report text and are never returned by any report or queue endpoint.
3. **Reporting works on a bad connection.** Forms are one screen, one photo, and can be
   submitted without an account.
4. **Suggestions carry their reasons.** A match suggestion without reasons a coordinator can
   read is not shown.
5. **Only invented data in development and demos.**

## Closing a lost report

Added on day 7. An owner closes her lost report from her return link with one button, "Close
this report", which asks one question, "What happened?". The button is there whether or not a
match exists, so its presence says nothing about a match. The answer is sent to
`POST /lost-reports/by-token/:token/close`; the work is done in
`src/reports/close-lost-report.ts`, in one transaction:

- The lost report is closed only if it is still open (a conditional update, as for decisions),
  so two requests at once write once. The same answer again changes nothing; a different answer
  is refused with `409`.
- "My pet is home" closes it as `REUNITED` and makes a reunion. If exactly one approved match
  with an introduction exists for the report, and that found report is still open with no
  reunion, the found report is closed as `REUNITED` too and linked (`how` is `THROUGH_MATCH`).
  Otherwise no found report is touched and `how` is `ANOTHER_WAY`. Either way it counts.
- "My pet has died" closes it as `DECEASED`. "I've stopped looking" closes it as
  `WITHDRAWN_BY_OWNER`. Neither makes a reunion.
- Every answer withdraws the report's `PENDING` and `NEEDS_INFO` match suggestions, so nothing
  in the queue invites a coordinator to contact that owner. A withdrawn suggestion cannot be
  decided. Suggestions on the found side are left for day 10.
- Audit entries, actor `owner`: `lost_report.closed`, `reunion.confirmed`,
  `found_report.closed` and one `suggestion.withdrawn` per suggestion. They hold ids, reasons and
  counts, never report text or contact details.

Rule 1 holds for the owner: the answer has the same keys and the same kinds of value whether or
not a match was approved. `how`, the found report and the introduction never appear in anything
the owner reads. The matcher already skips closed reports.

Any future notifier must not deliver an introduction for a lost report or a found report that
is closed.

Known gaps, not solved yet:

- **A pet that came home another way while an approved introduction exists.** The found report
  from that match is linked and closed as `REUNITED`, which is wrong. The app cannot tell,
  because introductions are created but not delivered yet, so the owner cannot be asked "was it
  the person we put you in touch with?" without revealing that a match was approved. It can be
  solved when introductions are delivered, by asking her then. Until then a coordinator can see
  it in the audit trail.
- **Two or more approved introductions for one lost report.** Nothing is linked: the reunion has
  no found report, `how` is `ANOTHER_WAY`, and every found report stays open.
- **The count gives only the total.** `GET /disasters/:id/reunions/count` has no sign-in, so it
  does not say how each pet got home: someone who read a split just before and just after
  closing her own report could tell whether a match had been approved. The split is kept in
  `Reunion.how` and can be shown to coordinators once there is sign-in.

## Not decided yet

- Where it runs. Three options are costed in [hosting-costs.md](hosting-costs.md).
- How introductions are delivered: text message, email, or both.
- How photos are stored and compared.
- Sign-in for coordinators and shelters.
