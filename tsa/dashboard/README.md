# Third Space Aesthetics team dashboard

`worker.js` is the backup copy of the live Cloudflare Worker `third-space`
(https://third-space.nichola-b57.workers.dev/).

Rules:
- Every change starts from the live code in Cloudflare, never from an old copy or code pasted into a chat.
- Straight after every deploy, the live code is pulled back from Cloudflare and saved here, in the same session, so this copy always matches what the team sees (Nichola's standing instruction, Dec 2026).
- Secrets live in Cloudflare only, never in this file.
- Deploying: direct API uploads from the dash are blocked by Cloudflare's security check (Dec 2026); paste the full code into the dashboard's own code editor and press Deploy, then confirm the live content matches.
- How to pull it: write the live script (Cloudflare API content/v2) to KV key `src_backup` with a fresh one-time `src_tok`, then GET `/internal/src-backup?t=<token>`. The token is deleted on use.

Last synced with live: 7 Dec 2026, Cloudflare version 115 (home screen "Links to send clients"; daily client form check task for new skin and LED clients).
SHA-256 of worker.js at that sync: ddb2cf51b473e68697bd85915e75295caf36b6f733cba04ca8da8850d631b946
