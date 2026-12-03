# Third Space Aesthetics team dashboard

`worker.js` is the backup copy of the live Cloudflare Worker `third-space`
(https://third-space.nichola-b57.workers.dev/).

Rules:
- Every change starts from the live code in Cloudflare, never from an old copy or code pasted into a chat.
- Straight after every deploy, the live code is pulled back from Cloudflare and saved here, in the same session, so this copy always matches what the team sees (Nichola's standing instruction, Dec 2026).
- Secrets live in Cloudflare only, never in this file.
- How to pull it: write the live script (Cloudflare API content/v2) to KV key `src_backup` with a fresh one-time `src_tok`, then GET `/internal/src-backup?t=<token>`. The token is deleted on use.

Last synced with live: 3 Dec 2026, Cloudflare version 107 (Social approvals app icon, Synergie stock app, Momence stock sync, restyled updates).
SHA-256 of worker.js at that sync: e24aa9a19f7a54544a04177952373fb4c209b3c5135e9a9f5d3817758e9cc983
