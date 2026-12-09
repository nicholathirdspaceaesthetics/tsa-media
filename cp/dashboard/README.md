# Club Pilates Sippy Downs studio dashboard

`worker.js` is the backup copy of the live Cloudflare Worker `icy-pine-4f18`
(https://icy-pine-4f18.nichola-b57.workers.dev/ and /instructors).

Rules:
- Every change starts from the live code in Cloudflare, never from an old copy or code pasted into a chat.
- Straight after every deploy, the live code is pulled back from Cloudflare and saved here, in the same session, so this copy always matches what the team sees (Nichola's standing instruction, 3 Dec 2026).
- Secrets (CR_API_KEY, DASH_PASSCODE, CHAT_SECRET, INTAKE_KEY) live in Cloudflare only, never in this file.

Last synced with live: 9 Dec 2026 (workshop email audience defaults to Everyone; Month overview with drag to move, time and length editing, workshop approvals and email preview loop).
SHA-256 of worker.js at that sync: e18c2c358236a1fd6475a70e86449ef3c0f3ddad47470a0f6efef843394f47c1
