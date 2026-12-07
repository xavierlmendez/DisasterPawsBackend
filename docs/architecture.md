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

## Not decided yet

- Where it runs. Three options are costed in [hosting-costs.md](hosting-costs.md).
- How introductions are delivered: text message, email, or both.
- How photos are stored and compared.
- Sign-in for coordinators and shelters.
