---
"eharness": patch
---

`eharness/harness/node`: a profile with `sandbox: 'os'` now checks once that the OS sandbox really works on the host (bubblewrap inside most containers cannot create user namespaces) and fails the run with a readable message that says to set the profile's sandbox to none, instead of the sandbox tool's own error.
