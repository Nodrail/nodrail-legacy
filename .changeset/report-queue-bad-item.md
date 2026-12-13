---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

A call or step with text the control plane can't store is recorded instead of holding the report queue: a NUL is sent as its visible symbol (U+2400), and half of a character pair as the replacement character (U+FFFD). The connect docs say what is replaced, and that a server fault holds the queue in order.
