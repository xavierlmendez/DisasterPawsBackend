---
status: proposed
---

# A person approves every match

The system can suggest that a lost report and a found report describe the same animal, but it
never contacts an owner or a holder by itself. A coordinator approves each match suggestion
first, and the notifier can only read approved decisions. A wrong match costs more here than a
slow one: it tells a frightened owner their pet is found when it is not, and it can hand a
stranger a route to someone's phone number in the days when false claims on animals are most
likely.

## Considered options

- **Send automatically above a confidence threshold.** Faster, and needs no coordinators. Rejected
  because the cost of a wrong introduction falls on the owner and the holder, not on us, and no
  threshold removes it.
- **Let owners browse found reports themselves.** No matching needed. Rejected as the only route
  because it publishes where found animals are held to anyone who looks.

## Consequences

- The product does not work without coordinators; recruiting and vetting them is part of the
  product, not an afterthought.
- Speed is limited by the queue, so the queue view is the most important screen after the
  reporting form.
- "Approved by" is recorded on every introduction.
