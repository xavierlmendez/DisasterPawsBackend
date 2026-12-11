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
| Database | Ten tables: disasters, lost reports, found reports, contact details, match suggestions, decisions, info requests, introductions, reunions and the audit trail; see [data-model.md](data-model.md) | PostgreSQL through Prisma |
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
- "My pet has passed" closes it as `DECEASED`. "I've stopped looking" closes it as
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

## Return links

Added on day 8; the decision is [ADR 0004](adr/0004-a-return-link-is-the-key.md). Owners and
holders have no account, so each report has a return link, `/report/lost/<token>` or
`/report/found/<token>`, given to the person who filed it. Until the notifier exists it is the only
way back to a report, and the only place a message could reach either side.

- **One maker.** `newReturnToken()` in `src/reports/return-token.ts` draws 24 bytes from the
  secure random generator and writes them as 32 base64url characters. The lost route, the found
  route and the shelter's batch all call it; the column has no default, and a check constraint
  refuses any other shape.
- **What a link opens.** `GET /lost-reports/by-token/:token` and
  `GET /found-reports/by-token/:token` return the report as it was filed and its status, and
  `POST /lost-reports/by-token/:token/close` lets an owner close hers. Never contact details, a
  suggestion, the other side's report or `how` (rules 1 and 2).
- **One answer for a link that opens nothing.** Every by-token route first runs
  `guardByTokenRoute`: it marks the answer `Cache-Control: no-store` and refuses a token of the
  wrong shape with `404 { "error": "not_found" }` before the body is read or the database is asked.
  An unknown token and a token of the other kind get the same answer from the route. A by-token
  path the router cannot match (no token, a token too long, an extra segment) gets it from the
  app's not-found handler. The web app shows one page for every such link.
- **No token in a log.** The API's request log writes the method and the path with any token cut
  out (`/found-reports/by-token/[redacted]`), and never a body. Fastify's own not-found message is
  not used on by-token paths, because it would write the path. The web app's dev server does not
  log the two link pages (`logging.incomingRequests.ignore` in `next.config.ts`).
- **Pages.** The two link pages send `Referrer-Policy: no-referrer` and
  `X-Robots-Tag: noindex, nofollow` (`headers()` in `next.config.ts`) and the matching
  `<meta name="referrer">` and `<meta name="robots">` tags. Each says the link is the only way back
  and cannot be sent again yet. A finder lands on the found page after filing, as an owner lands
  on hers. A shelter's batch page lists every animal's link and copies them all as plain text.

Known gaps, written down in the ADR: a lost link cannot be sent again yet; a forwarded or
screenshotted link gives the same access; the production web server's access log and the browser
history still hold the address; links do not expire.

A closed found report says the animal is back with its owner. Today only `REUNITED` can close a
found report, and only through an approved match (day 7), so a holder who opens a closed report
can infer that a match was approved. The day 8 plan chose to show it and to thank the holder. It
is noted here because it is the one thing a holder's page says about the other side, and with the
day 7 gap above (a pet that came home another way) it can even be wrong.

## Asking for more

Added on day 9. A coordinator who cannot decide yet asks one side of a suggestion one question.
The ask is a `NEEDS_INFO` decision that names a side (`OWNER` or `HOLDER`) and a set question; the
decision, the `InfoRequest` and two audit entries (`decision.recorded`, `info_request.created`) are
written in one transaction in `src/decisions/decide.ts`.

- **The return-link page is the channel.** No notifier exists yet, so a question reaches a person
  only when they open their own report's link. It shows there, above "What you reported", and
  nowhere else. The other side's page does not change. There is no "seen" marker: recording when
  a page was first opened would need a GET that writes, and a link preview would trip it.
- **Set questions only.** The person reads one of four sentences fixed in
  `src/info-requests/questions.ts`, written for their side and about their own report, and never
  saying why it is asked. No free text from the coordinator reaches a person (rule 1): "a beagle
  was found by the canal" would tell Maya about Derik. The coordinator's own words stay in the
  decision's note. A free-text line can come with day 13, when text is checked.
- **The answer goes one way.** `POST /lost-reports/by-token/:token/info-requests/:id/answer` (and
  the same under `/found-reports`) stores it once, with a conditional update so two at once store
  one, and the coordinator reads it in the queue beside the suggestion. The page never shows the
  answer back, not even to its writer (rule 2: it could hold a phone number); it says it was sent,
  and when. Day 13 checks answers.
- **What a page gets.** Only this side's requests on this report: the request's id, when it was
  asked, the sentence and when it was answered. Never the answer, a suggestion or decision id, the
  coordinator's name, the note or the question's key. An unanswered question is listed only while
  its suggestion is `NEEDS_INFO`; after a decision or a close it is no longer asked, and an answer
  to it is refused with `409 no_longer_needed`.
- **Day 8's rules cover the new route**: `guardByTokenRoute` first, `Cache-Control: no-store`, the
  one `404 {"error":"not_found"}` for a link that opens nothing or a request that is not this
  report's and this side's, and no token in a log line.
- **One open question per side per suggestion.** A second ask to a side that has not answered is
  `409 request_open`; a partial unique index holds it if two asks race. The other side can be asked,
  and the same side again after it answers.
- Audit entries hold ids and the side: `info_request.created` (actor: the coordinator) and
  `info_request.answered` (actor `owner` or `holder`). Never the sentence, the answer or the note.

**Forward flag to day 56 (ordering problem 2).** Rule 1 says the notifier reads approved decisions
and nothing else. A question is a message to a person with no approved decision behind it, so when
questions start being delivered by the notifier, rule 1 has to be restated first: only an
introduction needs an approved decision, and no other message may say anything about the other
side. ADR 0001 then gets an amendment or a successor. Until then a question is never sent; it waits
on the page. If questions sit unseen because nobody reopens their link, a minimal delivery path,
and the restated rule, move ahead of day 56.

## Not decided yet

- Where it runs. Three options are costed in [hosting-costs.md](hosting-costs.md).
- How introductions are delivered: text message, email, or both.
- How photos are stored and compared.
- Sign-in for coordinators and shelters.
