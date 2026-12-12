---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

On Windows, a call is much less likely to be refused when several other hooks read the run limit store at the same time. The tries to replace a file another hook has open could all fall on the moment the others read it, as pauses on Windows end on the same clock tick. They now also run between ticks. A slot whose release finds the store open in another program is tried again, in the same 600 ms in all, so it is much less likely to stay taken until it expires. A store that can't be written still refuses the call.
