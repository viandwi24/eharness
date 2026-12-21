# Spec 15 — Approval guard plugin (`eharness/guard`)

Status: **Removed in 0.15.0** ([ADR-0077](../decisions/0077-remove-deprecated-modules.md)).

`eharness/guard` (an LLM approval judge that could only tighten) was deprecated in ADR-0062 and is gone. Nothing replaces it inside the library:
write the same behaviour as an application plugin on the public API (`definePlugin`, `wrapPlugin`,
`createJudge` where a model judge is needed). The module's last published version is 0.14.x.

The shared judge engine it was built on stays in core (`createJudge`, ADR-0060) and powers permissions auto mode (spec 18 §12).
