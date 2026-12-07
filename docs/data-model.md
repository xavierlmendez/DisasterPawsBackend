# Data model

The tables DisasterPaws stores, and why each one exists. The schema itself is
[prisma/schema.prisma](../prisma/schema.prisma); the words are defined in
[CONTEXT.md](../CONTEXT.md); the flows these tables serve are in [user-flows.md](user-flows.md).

Status: drafted on day 2. The schema passes `prisma validate`. No migration has been run yet.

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
    LostReport ||--o| Reunion : "ends in"
    FoundReport ||--o| Reunion : "ends in"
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
- **The audit trail only grows.** `AuditEntry` rows are added, never changed. The application
  has no update or delete for it.

## Not in the model yet

- Shelters and coordinators as accounts. For now a found report carries `holderKind` and a
  shelter's name, and a decision carries the coordinator's name as text.
- Photos. `photoUrl` points at a file stored elsewhere; where is decided with hosting.
- Sightings ("I saw a dog but do not have it").

## Open questions

- Should place be free text plus optional coordinates, as drafted, or coordinates always?
- Does a report need more than one photo?
- When a disaster ends, how long do its open reports stay open?
