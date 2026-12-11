---
status: proposed
---

# A return link is the key

## Context

Owners, finders and shelters file reports without an account (architecture rule 3), so they need
another way back to their own report. Until the notifier exists, the report's page is also the
only place a message can reach either side. Since day 3 an owner gets a link to her lost report
when she files it. Found reports had none, and the lost-report link was only as strong as
whatever made it: the route drew 24 random bytes, but the schema fell back to a cuid, which is
built to be unique, not secret.

Whoever has the link has the report. There is no password, no sign-in and no second check, so the
link is the whole access model for an owner and for a holder.

## Decision

- Every lost report and every found report has a return token: 24 bytes from the secure random
  generator, written as 32 base64url characters (192 random bits). One function makes it,
  `newReturnToken()` in `src/reports/return-token.ts`, and every place that creates a report calls
  it. The column has no default, so a report cannot be created without one, and a check
  constraint refuses any other shape. Tokens are never derived from ids.
- The links are `/report/lost/<token>` and `/report/found/<token>`. The API reads a report by
  `GET /lost-reports/by-token/:token` and `GET /found-reports/by-token/:token`, and an owner closes
  hers by `POST /lost-reports/by-token/:token/close`.
- A link that opens nothing gets one answer: `404 { "error": "not_found" }`, byte for byte the
  same for an unknown token, a malformed one and a token of the other kind of report. A
  malformed token is refused before the database is asked. The web page for every such link is
  the same and does not say whether the link was ever real.
- What a link opens is the report as its owner or holder filed it, and its status. Never contact
  details (not even the person's own), a suggestion, the other side's report or how a pet got
  home (architecture rules 1 and 2).
- Answers on by-token routes carry `Cache-Control: no-store`. The two link pages send
  `Referrer-Policy: no-referrer` and ask search engines not to index them.
- Tokens are kept out of logs. The API cuts them out of every request line, and a test holds it.
  The web app's dev server does not log the two link pages.
- There is no rate limit on guesses. With 192 random bits, guessing a token is pointless.

## Considered options

- **Keep the cuid.** It is unique, but part of it is a timestamp and a counter, and it was never
  meant to be secret. Rejected: a key must not be guessable.
- **Sign-in for owners and holders.** Rejected for now: it breaks rule 3, and a frightened owner
  on a weak signal should not have to make an account to check on her pet.
- **A short code typed with a phone number.** Easier to read out, but it needs a contact channel
  to be safe and invites guessing. Rejected until messages can be delivered.

## Consequences

- Anyone who has the link can read the report, and an owner's link can close it. Nothing more is
  needed, so the link must be treated as a key everywhere: never in a commit, a doc, a test
  fixture, a log or a screen recording.
- Every page says the link is the only way back and asks the person to keep it. A shelter that
  lists many animals gets every link on one page, with one action to copy them all.

Knowingly not solved yet:

- **A lost link cannot be sent again.** Nothing can be delivered until the notifier exists (days
  56 and 58). Until then, someone who loses the link has lost the way back to the report and has
  to file a new one.
- **A link that is forwarded or screenshotted gives the same access.** There is no way to tell the
  person it was meant for from anyone else holding it.
- **Other places still hold the address.** The web server's own access log in production (not
  only the dev server), any proxy in front of it, and the browser's history and autofill keep the
  full address. `no-referrer` stops it leaking to other sites, not these.
- **No expiry and no way to replace a link.** A token works for as long as its report exists.
