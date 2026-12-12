# HEOS Web App Constitution

## Core Principles

### I. Forms Accept Only Valid Input

- Every form MUST define what a valid entry is for each field: required or optional, format, length
  and uniqueness, as applicable.
- A submit control MUST be disabled until every field is valid. Submitting MUST NOT silently do
  nothing.
- When the reason is not obvious, the form MUST say what is missing or wrong, in a way assistive
  technology can read.
- A refused submission MUST keep the form open with the user's entries intact. Passwords may be
  cleared.
- The server MUST enforce the same rules and answer `400` with a readable message. Browser checks
  never replace server checks.
- Each form MUST have tests for blank, invalid and valid input.

**Rationale**: a form that accepts a click and does nothing looks broken, and bad values that get
through fail later, where the cause is harder to see.

## Governance

- This constitution takes precedence over other practices in this repository. Plans and reviews MUST
  check changes against it, and any exception MUST be justified in the plan or pull request.
- Amend it by pull request, with the reason for the change in the description.
- Versions follow semantic versioning: MAJOR for removing or redefining a principle, MINOR for adding
  or materially expanding one, PATCH for wording.

**Version**: 1.0.0 | **Ratified**: 2026-12-12 | **Last Amended**: 2026-12-12
