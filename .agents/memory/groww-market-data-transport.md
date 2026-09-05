---
name: Groww market-data transport
description: Why the paper-testing system uses REST polling rather than an assumed Groww streaming protocol.
---

Use bounded-concurrency Groww REST polling with retry/backoff and expose streaming as unavailable until an official, account-compatible Groww Feed contract is verified.

**Why:** The repository has verified REST quote and candle endpoints but no authoritative streaming or batch-LTP protocol details. Inventing subscription or authentication behavior would make real-market testing less reliable.

**How to apply:** Keep REST polling as the safe production path. Add streaming or batch LTP only after validating the official endpoint, payloads, authentication, limits, reconnect behavior, and subscription semantics with the user's Groww account.