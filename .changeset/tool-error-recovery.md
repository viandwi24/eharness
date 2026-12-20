---
"eharness": minor
---

Loop: `loop.toolErrorRecovery` (default `true`). After a step with failed tool results the next step gets a short reminder naming the tool and the first line of its error, asking the model to find the cause and change the input instead of repeating an identical call; after the same call failed twice it asks for another approach or an explanation of the blocker.
