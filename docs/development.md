# Development

How to run the API on your own machine. You need Node, npm and Docker.

## First time

1. Install packages: `npm install`
2. Copy the settings file: `cp .env.example .env`
3. Start the database: `docker compose up -d`
4. Create the tables: `npm run prisma:migrate`
5. Add the invented disaster "Hurricane Marlow": `npm run db:seed`

Running the seed again is safe. It updates the same row.

## Every day

- Start the database if it is not running: `docker compose up -d`
- Run the server and restart it on every change: `npm run dev`
- The server listens on port 4000. Check it with `curl localhost:4000/health`

To run the built version instead: `npm run build`, then `npm start`.

## Tests

The tests use a separate database called `disasterpaws_test` on the same server. Create it once:

```sh
docker exec disasterpaws-db createdb -U postgres disasterpaws_test
```

Then run `npm test`. It brings the test database up to date with the migrations, then runs the
tests. The tests add their own disasters and reports and delete them at the end. They refuse to
run against a database whose name does not end in `_test`.

To use a different test database, set `TEST_DATABASE_URL` before `npm test`.

## Endpoints

The examples use the invented seed disaster. Get its id from `curl localhost:4000/disasters`.

File a lost report (`201 { id, returnToken, status, createdAt }`):

```sh
curl -X POST localhost:4000/lost-reports -H 'content-type: application/json' -d '{
  "disasterId": "<id>", "kind": "DOG",
  "description": "Beagle, brown and white, red collar with no tag.",
  "lastSeenPlace": "Front porch on Alder Street, near the canal (invented)",
  "lastSeenAt": "2026-11-20T18:00:00-06:00",
  "contact": { "name": "Maya", "phone": "555-0163" }
}'
```

File a found report (`201 { id, status, createdAt }`; there is no return token). `holderKind` is
`FINDER` or `SHELTER`; a shelter must also send `shelterName`:

```sh
curl -X POST localhost:4000/found-reports -H 'content-type: application/json' -d '{
  "disasterId": "<id>", "kind": "DOG",
  "description": "Beagle, brown and white, red collar, no tag.",
  "foundPlace": "Alder Street by the canal bridge (invented)",
  "foundAt": "2026-11-20T23:00:00-06:00",
  "holderKind": "FINDER",
  "contact": { "name": "Derik", "email": "finder@example.com" }
}'
```

A shelter lists several animals at once (`201 { reports: [{ row, id, status, createdAt }] }`,
one entry per row in the order sent, `row` counted from 0). The disaster, `shelterName` and
`contact` are given once for the whole batch; each row has `kind`, `description`, `foundPlace`,
`foundAt` and optionally `foundLat`/`foundLng`. Every row becomes an ordinary found report with
`holderKind` `SHELTER`, and each gets its own copy of the contact details. At most 100 rows; the
body may be up to 256 KB (other endpoints allow 16 KB).

```sh
curl -X POST localhost:4000/found-reports/batch -H 'content-type: application/json' -d '{
  "disasterId": "<id>",
  "shelterName": "Marlow County Animal Shelter (invented)",
  "contact": { "name": "Rosa", "phone": "555-0148" },
  "reports": [
    { "kind": "DOG", "description": "Beagle, brown and white, red collar, no tag.",
      "foundPlace": "Alder Street by the canal bridge (invented)", "foundAt": "2026-11-28T07:00:00-06:00" },
    { "kind": "CAT", "description": "Grey tabby, short hair, white paws.",
      "foundPlace": "Harbor Road car park (invented)", "foundAt": "2026-11-28T07:46:00-06:00" }
  ]
}'
```

It is all or nothing. Every row is checked first and the reports are written in one transaction,
so if any row is wrong nothing is saved. The answer is `400 { error: 'invalid_batch', issues }`,
where an issue about a row has its path and its index, for example
`{ "path": "reports.2.foundPlace", "row": 2, "message": "Say where you found the animal." }`.
Over 100 rows, or none, is a `400` with one issue on `reports`. An unknown or ended disaster is
`404 { error: 'unknown_disaster' }`. The matcher runs once per report after the batch is saved;
a matcher failure is logged and never undoes the batch.

Sixty invented animals for the demo are in `prisma/demo/shelter-intake-sixty.json`, a complete
request for the seed disaster. Load them with:

```sh
curl -X POST localhost:4000/found-reports/batch -H 'content-type: application/json' \
  -d @prisma/demo/shelter-intake-sixty.json
```

There is no sign-in: anyone who can reach the API can post as a shelter. That is accepted only
while nothing is deployed.

Read the coordinator's queue of pending match suggestions, best first (`?disasterId=` is
optional):

```sh
curl 'localhost:4000/match-suggestions?disasterId=<id>'
```

`?status=` picks other suggestions: `PENDING` (the default), `NEEDS_INFO`, `APPROVED`, `REJECTED`
or `all`. Pending ones are best first; the others are most recently decided first. Each
suggestion carries `latestDecision` and `introduction` (both `null` until there is one):

```sh
curl 'localhost:4000/match-suggestions?disasterId=<id>&status=APPROVED'
```

Read one suggestion with every decision on it and its audit entries, oldest first
(`200 { suggestion: { ..., decisions, audit } }`, or `404 { error: 'unknown_suggestion' }`):

```sh
curl localhost:4000/match-suggestions/<suggestionId>
```

Record a coordinator's decision. `outcome` is `APPROVED`, `REJECTED` or `NEEDS_INFO`;
`coordinator` is the name of the person deciding; `note` is required to reject or to ask for more
information, and optional to approve. Answers `201 { decision, suggestion, introduction }`,
`400 invalid_decision`, `404 unknown_suggestion`, or `409 already_decided` with the current status
when the suggestion is already approved, rejected or withdrawn. A suggestion marked `NEEDS_INFO`
can still be decided again.

```sh
curl -X POST localhost:4000/match-suggestions/<suggestionId>/decisions \
  -H 'content-type: application/json' \
  -d '{ "outcome": "APPROVED", "coordinator": "Abby", "note": "Same red collar, same street." }'
```

**Warning: the match-suggestion endpoints have no sign-in.** Anyone who can reach the API can
read the queue, which holds the text of owners' and finders' reports, and can record a decision
under any name. Do not expose them outside your own machine until coordinator sign-in exists.
They never return contact details.

### What approving does and does not do

Recording a decision moves the suggestion's status, stores the decision with the coordinator's
name and note, and adds an entry to the audit trail, all in one transaction. Approving also
creates the introduction row and a second audit entry; this is the only code that creates an
introduction (`src/decisions/decide.ts`). Approving sends nothing: there is no notifier yet, so
the introduction's `ownerNotifiedAt` and `holderNotifiedAt` stay empty and no owner or finder
hears anything. The coordinator's name is whatever was typed, not checked against anyone,
because there is no sign-in yet. That is one more reason these endpoints must not be exposed.
The audit entries name the decision and its outcome only, never the note or report text.

### Closing a lost report

The owner closes her report from her return link by answering "What happened?". `outcome` is
`HOME` (my pet is home), `DIED` (my pet has died) or `STOPPED_LOOKING` (I've stopped looking):

```sh
curl -X POST localhost:4000/lost-reports/by-token/<returnToken>/close \
  -H 'content-type: application/json' -d '{ "outcome": "HOME" }'
```

Answers `200 { status: "CLOSED", closedReason, closedAt, reunion }`, where `closedReason` is
`REUNITED`, `DECEASED` or `WITHDRAWN_BY_OWNER` and `reunion` is `{ id, confirmedAt }` for
`HOME` and `null` otherwise. The answer looks the same whether or not a match was approved: it
never says how the pet got home or names a found report. Sending the same outcome again gives
the same `200` and writes nothing. A different outcome on a closed report is
`409 { error: "already_closed", closedReason, closedAt }`. A missing or unknown outcome is
`400 { error: "invalid_close", issues }`; an unknown token is `404 { error: "not_found" }`.
`GET /lost-reports/by-token/<returnToken>` also returns `closedReason` and `closedAt` (both
`null` while the report is open).

Closing withdraws the report's pending and needs-information match suggestions, so they leave
the queue. "My pet is home" makes a reunion. When exactly one approved introduction exists for
the report, its found report is closed too and linked to the reunion; otherwise the reunion has
no found report. See [architecture.md](architecture.md#closing-a-lost-report).

Count the pets home in one disaster (`200 { count }`, or `404 { error: "unknown_disaster" }`):

```sh
curl localhost:4000/disasters/<id>/reunions/count
```

It gives only the total. How each pet got home is kept in the database and not returned here:
the endpoint has no sign-in, and a split could tell an owner whether her report had an approved
match.

### Day 7 story

Maya's dog is home. File her lost report and keep the `returnToken` from the answer:

```sh
curl -X POST localhost:4000/lost-reports -H 'content-type: application/json' -d '{
  "disasterId": "<id>", "kind": "DOG",
  "description": "Beagle, brown and white, red collar with no tag.",
  "lastSeenPlace": "Front porch on Alder Street, near the canal (invented)",
  "lastSeenAt": "2026-11-20T18:00:00-06:00",
  "contact": { "name": "Maya", "phone": "555-0163" }
}'
```

Derik files a found report for the same dog. The matcher suggests the pair:

```sh
curl -X POST localhost:4000/found-reports -H 'content-type: application/json' -d '{
  "disasterId": "<id>", "kind": "DOG",
  "description": "Beagle, brown and white, red collar, no tag.",
  "foundPlace": "Alder Street by the canal bridge (invented)",
  "foundAt": "2026-11-20T23:00:00-06:00",
  "holderKind": "FINDER",
  "contact": { "name": "Derik", "email": "finder@example.com" }
}'
```

Abby, the coordinator, finds the suggestion's `id` in the queue and approves it. This creates
the introduction; nothing is sent:

```sh
curl 'localhost:4000/match-suggestions?disasterId=<id>'
curl -X POST localhost:4000/match-suggestions/<suggestionId>/decisions \
  -H 'content-type: application/json' \
  -d '{ "outcome": "APPROVED", "coordinator": "Abby", "note": "Same red collar, same street." }'
```

Maya closes her report as home. Both reports are now closed and linked to one reunion, and the
count is 1:

```sh
curl -X POST localhost:4000/lost-reports/by-token/<returnToken>/close \
  -H 'content-type: application/json' -d '{ "outcome": "HOME" }'
curl localhost:4000/disasters/<id>/reunions/count
```

### The matcher

Filing a lost or found report runs the matcher. It compares the new report with the open reports
of the other type in the same disaster and of the same kind, and writes up to 5 pending match
suggestions, each with reasons in plain sentences. A pair is only considered when the animal was
found no more than 6 hours before the last-seen time and no more than 30 days after it. The
score adds points for the same kind, for how close the times are, for the place (distance when
both reports have a map position, otherwise words both place texts share) and for words both
descriptions share. Same kind at a plausible time is never enough on its own: there must be a
place or description signal and the score must reach the threshold. All the numbers are named
constants at the top of `src/matcher/rules.ts`. The response to the person filing never says
whether a match was found, and if the matcher fails the report is still saved.

## Data

Use invented data only: no real people, places or phone numbers. Phone numbers in tests use
`555-01xx` and email addresses use `example.com`.
