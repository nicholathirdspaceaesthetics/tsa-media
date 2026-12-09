# Third Space Aesthetics team dashboard

`worker.js` is the backup copy of the live Cloudflare Worker `third-space`
(https://third-space.nichola-b57.workers.dev/).

Rules:
- Every change starts from the live code in Cloudflare, never from an old copy or code pasted into a chat.
- Straight after every deploy, the live code is pulled back from Cloudflare and saved here, in the same session, so this copy always matches what the team sees (Nichola's standing instruction, Dec 2026).
- Secrets live in Cloudflare only, never in this file.
- Deploying: direct API uploads from the dash are blocked by Cloudflare's security check (Dec 2026); paste the full code into the dashboard's own code editor and press Deploy, then confirm the live content matches.
- How to pull it: write the live script (Cloudflare API content/v2) to KV key `src_backup` with a fresh one-time `src_tok`, then GET `/internal/src-backup?t=<token>`. The token is deleted on use.

Last synced with live: 9 Dec 2026 (Newsletter ideas card at the top of the to-do list; ideas stored in KV key `nlideas`, route /api/nlideas).
SHA-256 of worker.js at that sync: 0ac9c2d7693828e0f221088e996250fcffa6f1f3516e418b955ef81145b2cc7f
