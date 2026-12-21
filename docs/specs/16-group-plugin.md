# Spec 16 — Group plugin (`eharness/group`)

Status: **Removed in 0.15.0** ([ADR-0077](../decisions/0077-remove-deprecated-modules.md)).

`eharness/group` (should-respond gating for group chats) was deprecated in ADR-0062 and is gone. Nothing replaces it inside the library:
write the same behaviour as an application plugin on the public API (`definePlugin`, `wrapPlugin`,
`createJudge` where a model judge is needed). The module's last published version is 0.14.x.
