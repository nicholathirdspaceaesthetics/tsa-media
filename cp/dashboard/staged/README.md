# Staged: Member retention (not live yet)

Built 5 Dec 2026, waiting to deploy (Claude in Chrome was offline, and deploys go through the logged-in Cloudflare tab).

Deploy: pull the live worker from Cloudflare, apply each [old, new] pair in retention-edits.json in order (each old string must appear exactly once), syntax-check, PUT, then back up the live version to ../worker.js as usual and post a Notice board update.

Adds: Retention app (class counts from ClubReady rosters, milestones 10/20/30/40/60/66/80/100 then every 20, rewards with Mark given, coming up, ready to level up, upgrade conversations, gone quiet, class-count bands) and a 12-month workshop calendar in Grassroots.
