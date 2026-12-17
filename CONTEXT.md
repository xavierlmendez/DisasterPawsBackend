# DisasterPaws

DisasterPaws reunites lost pets with their owners after a disaster. Owners report pets they have
lost, finders and shelters report animals they have found, the system suggests which reports
describe the same animal, and a person approves every match before anyone is put in touch.

## Language

### People

**Owner**:
A person looking for a pet they have lost in a disaster.
_Avoid_: User, customer, pet parent

**Finder**:
A member of the public who has found, or is looking after, an animal that is not theirs.
_Avoid_: Rescuer, volunteer, reporter

**Shelter**:
An organisation holding animals in care during a disaster: a shelter, a rescue, a vet clinic.
_Avoid_: Partner, nonprofit, vet, resource

**Coordinator**:
A vetted person who decides whether a suggested match is real. The only role that can approve one.
_Avoid_: Reviewer, admin, operator, moderator

### Reports

**Disaster**:
A named emergency in an area with a start date. Every report belongs to exactly one.
_Avoid_: Event, incident, emergency

**Lost report**:
An owner's description of a missing pet: what it looks like, where and when it was last seen.
_Avoid_: Incident, case, ticket, post

**Found report**:
A finder's or shelter's description of an animal: what it looks like, where it was found, where
it is now.
_Avoid_: Incident, sighting, intake

**Holder**:
Whoever currently has the animal in a found report: the finder or a shelter.

**Return link**:
The private address of one report, given to the person who filed it: an owner for a lost report,
a holder for a found report. Whoever has it can open the report, so it works like a key. It is the
only way back to a report without an account, and it cannot be sent again yet. In code the secret
part is the return token.
_Avoid_: Token or URL in anything a person reads (say "link"), magic link, password

### Matching

**Match suggestion**:
The system's proposal that one lost report and one found report describe the same animal, with
its reasons. Not visible to the owner or the holder.
_Avoid_: Match, hit, triage result

**Decision**:
A coordinator's ruling on a match suggestion: approved, rejected, or more information needed.
_Avoid_: Review, approval, triage

**Info request**:
A coordinator's question to one side of a match suggestion, the owner or the holder, made when the
decision is "more information needed". It is one of a few set questions about that person's own
report, shown on their report's page only; the other side is told nothing. The answer goes back to
the coordinator and is never shown on the page again. Asking is not an introduction.
_Avoid_: Message, notification, request for contact

**Withdrawn**:
What happens to a match suggestion still waiting for a decision (pending, or waiting on more
information) when either of its reports is closed: it leaves the queue and can never be decided.
It keeps its reasons and says which report closed and why, for coordinators only. Only closing a
report withdraws; approving another suggestion does not.
_Avoid_: Cancelled, expired, auto-rejected

**Introduction**:
The message that puts an owner and a holder in touch after a match suggestion is approved. The
first moment either side learns anything about the other.
_Avoid_: Notification, alert, contact

**Reunion**:
An owner's confirmation that the pet is back with them. The outcome the product counts, whether
or not the pet came home through a match: a reunion can have no found report.
_Avoid_: Resolution, closure, success

**Audit trail**:
The ordered record of every decision and introduction: who, what, when.
