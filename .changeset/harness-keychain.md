---
"eharness": patch
---

harness: a Claude Code host login under the OS sandbox may write the macOS keychain folder, so a token refresh no longer makes macOS show a "Keychain Not Found" dialog; `homeWritable` folders whose parent does not exist are left out of the sandbox.
