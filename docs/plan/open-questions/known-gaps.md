# Open questions — Known gaps

Product gaps against the written specifications that no other group or backlog card holds. Shipped entries were removed on 2026-12-25; their history is in the tag `planning-file-final`.

- **Dashboard trend badges** show "—" until prior-year data exists.
- **Natural Gas outside Türkiye** still offers Sm³, which no release converts, so such a record is refused with `no_conversion` *(QA round 1, 2026-11-06; the pilot prices Türkiye only)*.
- **Context number fields** set no `aria-invalid`: a refusal shows in the note, but the field does not turn red (`apps/web/components/data-entry/context-number-field.tsx`; QA round 1).
