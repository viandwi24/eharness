---
"eharness": minor
---

`eharness/harness`: runtime definitions list the models their CLI documents (`models`, `defaultModel`, also in `describe()`), `HarnessRunInput.model` overrides the profile's model for one run, and `harnessLanguageModel` takes `cliModel` so an agent can pick the CLI model without a separate profile.
