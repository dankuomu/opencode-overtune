---
name: overtune-forks
description: Use when branching an Overtune conversation, choosing a fork point, finding the original chat or reporting a fork's result to its parent.
---

# Conversation forks

A fork copies settled history into an independent session. It does not create a Git branch, isolate files, synchronize future messages or automatically report back like a subagent.

- To keep the whole conversation, choose **Fork → Full session**.
- To retry a prompt, select that user message. The fork contains history strictly before it. The selected prompt returns to the composer for editing; it has not been sent.
- To branch after a completed answer in Overtune, hover over the answer and choose Fork next to Copy. The fork includes that answer and opens with an empty composer.

Use only capabilities actually available. If there is no fork tool, guide the user through the UI. A blank session with a summary is not a fork.

Verify the original from fork metadata, not a similar title or sidebar nesting. Check the directory and any concurrent edits before working. Copied messages are context, not fresh approval.

Keep results in this fork by default. Only if the user in this fork explicitly requests sharing, use `fork_complete` once to request confirmation of the verified parent ID and exact summary. Do not send through another tool if approval is missing. Pass a short English `summary` of the verified result, checks and limitations. Omit secrets. The tool queues the result for the original session without waking it.

Skip progress updates, questions, blocked tasks, inherited work and results already reported. If delivery fails, tell the user. Do not duplicate the report with `peer_send`; use overtune-sessions for explicit follow-up requests.
