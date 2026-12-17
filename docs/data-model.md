# Data model

The tables DisasterPaws stores, and why each one exists. The schema itself is
[prisma/schema.prisma](../prisma/schema.prisma); the words are defined in
[CONTEXT.md](../CONTEXT.md); the flows these tables serve are in [user-flows.md](user-flows.md).

Status: drafted on day 2 and in use since day 3. The migrations are in `prisma/migrations/`; the
latest is day 9's, which adds `InfoRequest`: a coordinator's question to one side of a suggestion.

```mermaid
erDiagram
    Disaster ||--o{ LostReport : has
    Disaster ||--o{ FoundReport : has
    LostReport ||--|| ContactDetails : "reached through"
    FoundReport ||--|| ContactDetails : "reached through"
    LostReport ||--o{ MatchSuggestion : "may match"
    FoundReport ||--o{ MatchSuggestion : "may match"
    MatchSuggestion ||--o{ Decision : "ruled on by"
    Decision ||--o| Introduction : "approves"
    MatchSuggestion ||--o| Introduction : "leads to"
    Decision ||--o| InfoRequest : "asks"
    MatchSuggestion ||--o{ InfoRequest : "asks one side"
    LostReport ||--o| Reunion : "ends in"
    FoundReport |o--o| Reunion : "may end in"
    Disaster ||--o{ Reunion : counts
```

## How it grew

The project started with one table, `Incident`: a free-text report, a place and a status, plus
a priority and a confidence score left over from an earlier idea, both now dropped. Each change
below is there because one person in [users.md](users.md) needed it. The steps are the order of
the reasoning, not of the commits: the schema went from one table to nine in a single change.

| Step | Change | Who needed it |
|---|---|---|
| 1 | `Incident`: a report, a place, a status | The starting point |
| 2 | A report says where and when: `lastSeenPlace`, `lastSeenAt` | Maya has to say where her dog was last seen |
| 3 | One table becomes two: `LostReport` and `FoundReport` | Derik's report is about an animal he has, not one he is missing; it needs a holder |
| 4 | `Disaster`: every report belongs to one | Two disasters at once must never be matched against each other |
| 5 | `MatchSuggestion`: one lost report, one found report, a score and reasons | Something has to pair them, and neither side is told |
| 6 | `Decision`: approve, reject or ask for more, with a name on it | Abby approves every match |
| 7 | `ContactDetails`: how to reach someone is kept in its own table, never in a report | A phone number must never travel with a report |
| 8 | `Introduction`, `Reunion`, `AuditEntry` | The match is acted on, the pet gets home, and all of it is on record |

One table became nine.

## Rules the tables enforce

- **No introduction without a decision.** `Introduction.decisionId` is required and unique. The
  database cannot check that the decision's outcome was "approved"; the code that creates an
  introduction must, and a test must cover it.
- **Contact details are separate.** Reports hold only a reference to `ContactDetails`. Queries
  for reports and for the coordinator's queue never join it.
- **One suggestion per pair.** A lost report and a found report can be suggested to each other
  once (`@@unique([lostReportId, foundReportId])`).
- **One reunion per report.** `Reunion` is unique on each side.
- **A closed report says why.** A report is `OPEN` exactly when `closedReason` and `closedAt`
  are both empty. A check constraint on `LostReport` and on `FoundReport` refuses anything else.
- **A return token has one shape.** `returnToken` on `LostReport` and on `FoundReport` is
  required, unique and has no default; a check constraint on each table refuses anything but 32
  base64url characters.
- **No info request without a decision.** `InfoRequest.decisionId` is required and unique: a
  question exists only because a coordinator recorded a "more information needed" decision, in the
  same transaction.
- **An answer has a time.** `answer` and `answeredAt` are both empty or both set; a check
  constraint on `InfoRequest` refuses anything else.
- **One open question per side.** A partial unique index allows one unanswered `InfoRequest` per
  side per suggestion.
- **A reunion's found report and its `how` agree.** `how` is `THROUGH_MATCH` exactly when
  `foundReportId` is set. A check constraint on `Reunion` refuses anything else.

## Closing a report (day 7)

An owner closes her lost report from her return link by answering "What happened?". The code is
`src/reports/close-lost-report.ts`; what it does is in [architecture.md](architecture.md).

| Table | Change | Why |
|---|---|---|
| `LostReport`, `FoundReport` | `closedReason` and `closedAt`, both empty while the report is open | `CLOSED` alone cannot say why, and the reasons must never be confused |
| `Reunion` | `foundReportId` is optional; `how` added; `disasterId` added, with an index | A pet that came home by itself is a reunion with no found report. The count can still be split by how, and it is kept per disaster even if a report is later deleted |

`closedReason` is one of:

| Reason | Set by |
|---|---|
| `REUNITED` | The owner says her pet is home. Also set on the found report linked to the reunion |
| `DECEASED` | The owner says her pet has passed |
| `WITHDRAWN_BY_OWNER` | The owner has stopped looking |
| `EXPIRED` | Not used yet (day 54) |
| `DELETED` | Not used yet (day 53) |

`Reunion.how` is `THROUGH_MATCH` when exactly one approved introduction existed for the lost
report and its found report was linked, and `ANOTHER_WAY` otherwise. It is kept for the count
and the audit trail and is never shown to the owner (architecture rule 1).

Two cases where the link is not what happened are written down in
[architecture.md](architecture.md#closing-a-lost-report).

- **The audit trail only grows.** `AuditEntry` rows are added, never changed. The application
  has no update or delete for it.

## A pet goes home (day 10)

No change to the tables. `SuggestionStatus.WITHDRAWN`, in the schema since day 2, is set by
`closeReport` (`src/reports/close-report.ts`) when either of a suggestion's reports closes while
the suggestion is `PENDING` or `NEEDS_INFO`. Day 7 used it on the lost side; day 10 uses it on the
found side too. Why a suggestion was withdrawn is not a column: it is read from its
`suggestion.withdrawn` audit entry. The rule that no open suggestion points at a closed report has
no constraint or trigger; the code's lock order holds it, see
[architecture.md](architecture.md#a-pet-goes-home).

## Return links (day 8)

Owners and holders come back to their report by its return link. Why, and what is knowingly not
solved, is in [ADR 0004](adr/0004-a-return-link-is-the-key.md).

| Table | Change | Why |
|---|---|---|
| `FoundReport` | `returnToken`, required and unique | Derik and Rosa need a way back to their reports without an account, and later a page where a message can reach them |
| `LostReport` | `returnToken` loses its `cuid()` fallback | A cuid is unique, not secret. One rule now for both reports: 24 random bytes from `newReturnToken()` |
| Both | A check constraint on the token's shape | A token can only be the generator's 32 base64url characters |

The migration gave every existing found report a token from the database's own secure random
source (two `gen_random_uuid()` values, keeping only their random digits; `pgcrypto` is not
needed), never from the row's id, and replaced any lost-report token that was not 32 base64url
characters the same way. The application makes every new token in `newReturnToken()`.

The token is never returned by the by-token routes, never logged and never written into a
fixture: tests make theirs at run time.

## Asking for more (day 9)

A coordinator can ask one side of a suggestion for more. Why the questions are fixed and what the
pages show is in [architecture.md](architecture.md#asking-for-more).

| Table | Change | Why |
|---|---|---|
| `InfoRequest` | Added: `decisionId` (required, unique), `suggestionId`, `side`, `question`, `answer`, `answeredAt`, `createdAt` | Abby needs one more fact from Maya or from the holder, and the question must reach one side only |

- `side` is a new enum `ReportSide`: `OWNER` (the lost report's owner) or `HOLDER` (the found
  report's finder or shelter). No report id is stored: the side and the suggestion give the report.
- `question` is a new enum `InfoQuestion`: `MARKINGS`, `COLLAR`, `DESCRIPTION`, `WHEN_WHERE`. The
  sentence each side reads is in `src/info-requests/questions.ts`, not in the database.
- `answer` is the person's own text, up to 1000 characters, empty until answered. It is shown to
  coordinators only. Day 13 checks answers for contact details.
- The decision's `note` stays where it was. It is now optional on an ask, and no owner or holder
  ever reads it.

Tables after this day: 10.

## Not in the model yet

- Shelters and coordinators as accounts. For now a found report carries `holderKind` and a
  shelter's name, and a decision carries the coordinator's name as text.
- Photos. `photoUrl` points at a file stored elsewhere; where is decided with hosting.
- Sightings ("I saw a dog but do not have it").

## Open questions

- Should place be free text plus optional coordinates, as drafted, or coordinates always?
- Does a report need more than one photo?
- When a disaster ends, how long do its open reports stay open?
