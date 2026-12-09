# Club Pilates Sippy Downs studio dashboard

`worker.js` is the backup copy of the live Cloudflare Worker `icy-pine-4f18`
(https://icy-pine-4f18.nichola-b57.workers.dev/ and /instructors).

Rules:
- Every change starts from the live code in Cloudflare, never from an old copy or code pasted into a chat.
- Straight after every deploy, the live code is pulled back from Cloudflare and saved here, in the same session, so this copy always matches what the team sees (Nichola's standing instruction, 3 Dec 2026).
- Secrets (CR_API_KEY, DASH_PASSCODE, CHAT_SECRET, INTAKE_KEY) live in Cloudflare only, never in this file.

Last synced with live: 9 Dec 2026 (bright colour per app tile; each section takes its app's colour on the header bar and card tops; brighter Month overview colours; workshop emails default to Everyone).
SHA-256 of worker.js at that sync: 15c12ae00d37577020963023bc83bea01f21caf6f09ec05c54eb2e8eb48f9050
