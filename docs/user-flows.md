# Core user flows

The four flows DisasterPaws must do well before anything else is built. The people are
described in [users.md](users.md); terms are defined in [CONTEXT.md](../CONTEXT.md).

```mermaid
flowchart LR
    Maya([Owner]) -->|lost report| L[Lost reports]
    Derik([Finder]) -->|found report| F[Found reports]
    Rosa([Shelter]) -->|found reports| F
    L --> M{{Matcher}}
    F --> M
    M -->|match suggestion| Q[Coordinator's queue]
    Q -->|approved| I[Introduction]
    Q -->|rejected| X[Nothing is sent]
    I --> Maya
    I --> H([Holder])
    Maya -->|confirms| R((Reunion))
```

## 1. An owner reports a lost pet

1. Maya opens the site on her phone and picks the disaster she is in.
2. She adds one photo, the kind of animal, a short description, and where and when it was last
   seen.
3. She leaves one way to reach her. It is stored, never shown.
4. She gets a link to her report. No account is needed to file or to come back to it. The page
   tells her it is the only way back and cannot be sent again yet, so she keeps it.

Done when: a lost report exists and Maya has a link to it, in under two minutes on a weak
connection.

## 2. A finder or a shelter reports a found animal

1. Derik opens the site and picks the disaster.
2. He adds a photo, the kind of animal, a description, where he found it, and whether he is
   keeping it or has taken it to a shelter.
3. He leaves one way to reach him. It is stored, never shown.
4. He lands on his report's own page, which has its link. He keeps the link: it is the only way
   back, and it cannot be sent again yet.

Rosa does the same for animals in her shelter's care, several at a time. Each animal gets its own
link; her page lists them all and copies them in one go, one line per animal with its
description.

Done when: a found report exists, names its holder, and its holder has a link to it.

### Coming back by the link

Maya, Derik and Rosa open their reports by their links. A link opens its own report and its
status, and nothing else: no contact details, not even their own, and nothing about a match. A
link that opens nothing (mistyped, cut short, or a link to the other kind of report) shows one
page that says nothing is here, asks them to check the link, and offers to file a new report.

## 3. A match is suggested, decided, and introduced

1. The matcher compares each new report against the open reports of the other kind in the same
   disaster: kind of animal, place, time, description, photo.
2. When two reports are close enough it creates a match suggestion with its reasons. Neither
   Maya nor the holder sees it.
3. Abby opens the queue, sees both reports side by side with the reasons, and decides: approve,
   reject, or ask for more.
4. On approval only, an introduction goes to Maya and to the holder. Each side chooses whether
   to share contact details; nothing is exchanged automatically.

### Asking for more

1. Abby cannot tell yet. She chooses "Ask for more", picks who to ask (the owner, or the finder or
   shelter) and one set question; each choice shows the exact words that person will read. She can
   add a note that only coordinators see.
2. The next time that person opens their report's link, the question is above their report: "A
   coordinator has a question about your report". The page says a question does not mean the
   animal (or an owner) has been found, and asks them not to put a phone number, an email or an
   address in the answer. The other side's page shows nothing.
3. They type an answer and press "Send answer". The page says it was sent, and when, and never
   shows the text again. A second answer is refused.
4. Abby sees the answer on the suggestion in the queue, marked as new, and approves, rejects or
   asks again.

Done when: an ask-for-more decision is recorded and its question reaches one side only.

Done when: a decision is recorded in the audit trail, and an introduction was sent if and only
if the decision was "approved".

## 4. An owner closes her report

1. Maya opens her report by its link and presses "Close this report". The button is always
   there and says nothing about a match.
2. She is asked one question, "What happened?", with nothing chosen for her: my pet is home, my
   pet has passed, or I've stopped looking.
3. Her report closes with that reason. Its open match suggestions are withdrawn, so nobody is
   asked to contact her.
4. If her pet is home, a reunion is counted for that disaster, whether or not the app matched
   them. If a coordinator had approved exactly one match, that found report closes with hers
   and is linked to the reunion, and the open suggestions for that animal from other owners'
   reports are withdrawn too. Those owners' reports stay open and their pages show nothing new.
5. Abby sees the withdrawn suggestions under "Withdrawn" in the queue, each with its reasons and
   one line saying why, and nothing to press. A decision she was making on one of them is refused
   and the queue reloads.
6. If her pet has passed or she has stopped looking, nothing is counted.

Done when: the lost report is closed with its reason; a pet that is home has one reunion; and
where a match was approved, the found report is closed and linked to it.

Done when (day 10): no open suggestion points at a closed report.

## Open questions

- How does a coordinator become vetted, and who vets them?
- What does an owner have to show before an introduction when two people claim the same animal?
- How long does a report stay open after a disaster ends?
- Does a shelter enter reports by hand, or import them from its intake system?
