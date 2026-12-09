# Club Pilates Sippy Downs studio dashboard

`worker.js` is the backup copy of the live Cloudflare Worker `icy-pine-4f18`
(https://icy-pine-4f18.nichola-b57.workers.dev/ and /instructors).

Rules:
- Every change starts from the live code in Cloudflare, never from an old copy or code pasted into a chat.
- Straight after every deploy, the live code is pulled back from Cloudflare and saved here, in the same session, so this copy always matches what the team sees (Nichola's standing instruction, 3 Dec 2026).
- Secrets (CR_API_KEY, DASH_PASSCODE, CHAT_SECRET, INTAKE_KEY) live in Cloudflare only, never in this file.

Last synced with live: 9 Dec 2026 (Newsletter app: monthly draft built from the Month overview and newsletter ideas with live preview, KV 'newsletter', route /api/newsletter; every new or approved workshop posts a newsletter reminder on the Notice board).
SHA-256 of worker.js at that sync: 1a46d6ba94aa7592cc9c475feec233fe88f73794e54b2224a26199e01d5dcf59
