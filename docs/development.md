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

Every test file that writes to the database runs a check after every test
(`test/helpers/invariant.ts`): no `PENDING` or `NEEDS_INFO` suggestion in that file's disasters
points at a report that is not `OPEN`. It looks only at the file's own disasters because the files
run at the same time. A new test file calls `checkAfterEveryTest(prisma, createdDisasterIds)` the
same way. `test/pet-goes-home.test.ts` races a close against decisions (40 rounds) and against the
matcher (20 rounds); run it alone with
`DATABASE_URL=<test url> npx tsx --test test/pet-goes-home.test.ts`.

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

File a found report (`201 { id, returnToken, status, createdAt }`). `holderKind` is `FINDER` or
`SHELTER`; a shelter must also send `shelterName`:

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

A shelter lists several animals at once (`201 { reports: [{ row, id, returnToken, status, createdAt }] }`,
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

`?status=` picks other suggestions: `PENDING` (the default), `NEEDS_INFO`, `APPROVED`, `REJECTED`,
`WITHDRAWN` or `all`. Pending ones are best first; the others are most recently decided or
withdrawn first. Each suggestion carries `latestDecision` and `introduction` (both `null` until
there is one) and `withdrawal`: `null`, or for a withdrawn suggestion
`{ at, closedReport, closedReason }`, where `closedReport` is `LOST` or `FOUND` (which of its
reports closed) and `closedReason` is that report's reason:

```sh
curl 'localhost:4000/match-suggestions?disasterId=<id>&status=APPROVED'
```

Read one suggestion with every decision on it and its audit entries, oldest first
(`200 { suggestion: { ..., decisions, audit } }`, or `404 { error: 'unknown_suggestion' }`):

```sh
curl localhost:4000/match-suggestions/<suggestionId>
```

Record a coordinator's decision. `outcome` is `APPROVED`, `REJECTED` or `NEEDS_INFO`;
`coordinator` is the name of the person deciding; `note` is required to reject and optional
otherwise. `NEEDS_INFO` must also carry `askSide` (`OWNER` or `HOLDER`) and `question` (a key from
`GET /info-request-questions`); `APPROVED` and `REJECTED` must not. Answers
`201 { decision, suggestion, introduction, infoRequest }` (`infoRequest` is `{ id, side, question }`
for an ask, `null` otherwise), `400 invalid_decision`, `404 unknown_suggestion`,
`409 already_decided` with the current status when the suggestion is already approved, rejected or
withdrawn, `409 { error: "request_open" }` when the side asked has not answered its last
question on this suggestion, or `409 { error: "report_closed", report: "LOST" | "FOUND" }` when the
suggestion is still open but one of its reports is closed (only rows written before day 10 can be;
nothing is written). A suggestion marked `NEEDS_INFO` can still be decided again.

```sh
curl -X POST localhost:4000/match-suggestions/<suggestionId>/decisions \
  -H 'content-type: application/json' \
  -d '{ "outcome": "APPROVED", "coordinator": "Abby", "note": "Same red collar, same street." }'
```

**Warning: the match-suggestion endpoints have no sign-in.** Anyone who can reach the API can
read the queue, which holds the text of owners' and finders' reports, and can record a decision
under any name. Do not expose them outside your own machine until coordinator sign-in exists.
They never return contact details.

Ask the holder whether the animal wears a collar (the note is optional and seen by coordinators
only):

```sh
curl -X POST localhost:4000/match-suggestions/<suggestionId>/decisions \
  -H 'content-type: application/json' \
  -d '{ "outcome": "NEEDS_INFO", "coordinator": "Abby", "askSide": "HOLDER", "question": "COLLAR" }'
```

The set questions, with a label for the coordinator and the exact sentence each side reads
(`200 { questions: [{ key, label, ownerReads, holderReads }] }`):

```sh
curl localhost:4000/info-request-questions
```

Each suggestion in the queue carries `infoRequests`, oldest first:
`{ id, createdAt, side, question, answer, answeredAt }`. The status stays `NEEDS_INFO` when an
answer arrives.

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
`HOME` (my pet is home), `DIED` (my pet has passed) or `STOPPED_LOOKING` (I've stopped looking).
The value stays `DIED` and the stored reason stays `DECEASED`; the page says "My pet has passed":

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
`400 { error: "invalid_close", issues }`; a link that opens nothing is `404 { error: "not_found" }`
(see [Return links](#return-links)).
`GET /lost-reports/by-token/<returnToken>` also returns `closedReason` and `closedAt` (both
`null` while the report is open).

Closing withdraws the report's pending and needs-information match suggestions, so they leave
the queue. "My pet is home" makes a reunion. When exactly one approved introduction exists for
the report, its found report is closed too and linked to the reunion, and the open suggestions
pointing at that found report from other owners' lost reports are withdrawn as well; otherwise the
reunion has no found report. See [architecture.md](architecture.md#closing-a-lost-report) and
[A pet goes home](architecture.md#a-pet-goes-home).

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

### Answering a question

`GET /lost-reports/by-token/<returnToken>` and `GET /found-reports/by-token/<returnToken>` carry
`infoRequests`: this side's questions on this report, `{ id, askedAt, question, answeredAt }`, where
`question` is the sentence for this side. An unanswered one is listed only while its suggestion is
`NEEDS_INFO`. The answer is never returned here. The person answers with:

```sh
curl -X POST localhost:4000/lost-reports/by-token/<returnToken>/info-requests/<infoRequestId>/answer \
  -H 'content-type: application/json' -d '{ "answer": "A red collar with a small bell, no tag." }'
```

(or the same under `/found-reports`). Answers `200 { id, answeredAt }`;
`400 { error: "invalid_answer", issues }` for an empty answer or one over 1000 characters;
`404 {"error":"not_found"}` for a link that opens nothing or a request that is not this report's
and this side's; `409 { error: "already_answered" }`; or `409 { error: "no_longer_needed" }` when
the suggestion was decided or withdrawn. The checks run in this order: the token's shape, the body,
the database.

### Return links

Every lost and found report has a return token: 32 base64url characters from `newReturnToken()`
(`src/reports/return-token.ts`). It comes back once, when the report is filed, and is the key to
the report's page. Treat it like a password: do not paste a real one into a doc, a commit, a test
fixture, an issue or a screen recording. The examples below write `<returnToken>`.

Read a found report as its holder filed it, and its status:

```sh
curl localhost:4000/found-reports/by-token/<returnToken>
```

Answers `200 { id, createdAt, status, kind, description, foundAt, foundPlace, holderKind,
shelterName, closedReason, closedAt, disaster: { id, name, region } }`. `closedReason` and
`closedAt` are `null` while it is open; today only `REUNITED` closes a found report. No contact
details, no suggestion, no lost report, no `how`.

On every by-token route (`GET /lost-reports/by-token/:token`,
`GET /found-reports/by-token/:token`, `POST /lost-reports/by-token/:token/close` and the two answer
routes), a link that opens
nothing is answered `404 {"error":"not_found"}`, byte for byte the same whether the token is
unknown, malformed (not 32 base64url characters; refused before the database is asked), or a
token of the other kind of report. Every answer on these routes carries `Cache-Control: no-store`.
The request log writes these paths as `/…/by-token/[redacted]`.

On the web app the pages are `/report/lost/<returnToken>` and `/report/found/<returnToken>`. A
finder lands on the found page after filing. A shelter's batch page lists each animal's link and
has "Copy all links", which copies one line per animal: its description, a tab, its link.

### Day 8 story

Build the demo state on a fresh database (after `npm run db:seed`), with the API running:

1. File Maya's lost report for Biscuit and Derik's found report, as in the day 7 story above,
   and keep both `returnToken`s. Leave both open.
2. Load Rosa's sixty animals from `prisma/demo/shelter-intake-sixty.json` (above). Each row comes
   back with its own `returnToken`.
3. File a lost report for the black Labrador from Cypress Court (row 2 of the demo file), with a
   description and place that share its words. Find the suggestion between the two in the queue,
   approve it as Abby, and close the lost report with `HOME`. The Labrador's found report is now
   closed as `REUNITED`; its page says the animal is back with its owner.

Write the links down only in a file outside the repository, never in a tracked file.

### Day 9 story

Build the demo state on a fresh database (after `npm run db:seed`), with the API running:

1. File Maya's lost report for Biscuit, as in the day 7 story.
2. Rosa's shelter lists three animals in one batch, one of them a brown and white beagle mix found
   near Alder Street a few hours after Biscuit was last seen. The matcher suggests it for Maya.
3. Derik files a found report for a different animal (a cat), which matches nothing.
4. Abby asks the shelter about a collar:
   `{ "outcome": "NEEDS_INFO", "coordinator": "Abby", "askSide": "HOLDER", "question": "COLLAR" }`.

The shelter beagle's page now shows "Is the animal wearing a collar, a tag or a harness? Describe
it."; Maya's and Derik's pages show nothing about it. Keep the links in a file outside the
repository.

### Day 10 story

Build the demo state on a fresh database (after `npm run db:seed`), with the API running:

1. File Maya's lost report for Biscuit, as in the day 7 story. Keep its `returnToken`.
2. File three found reports for brown and white beagles near Alder Street (as Derik's in the day 7
   story, with small changes to the description). The matcher suggests each for Maya.
3. File a second lost report for a beagle from the same street. The matcher suggests the found
   reports for it too.
4. Approve one of Maya's suggestions as Abby, then close Maya's report with `HOME`.

The approved suggestion stays approved and its found report is closed. Maya's other suggestions,
and the second owner's suggestion for the animal that went home, are listed by
`curl 'localhost:4000/match-suggestions?status=WITHDRAWN'` with their `withdrawal`. The second
owner's report stays open and her page shows nothing new.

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
whether a match was found, and if the matcher fails the report is still saved. The suggestions
are written in a transaction that locks the reports first and skips any that closed after they
were read (see [A pet goes home](architecture.md#a-pet-goes-home)).

## Data

Use invented data only: no real people, places or phone numbers. Phone numbers in tests use
`555-01xx` and email addresses use `example.com`.
