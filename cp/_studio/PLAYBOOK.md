# Club Pilates Sippy Downs social playbook (for scheduled runs)

Club Pilates Sippy Downs, 123 Sippy Downs Drive, Sippy Downs QLD (a single franchise studio owned by Nichola Stevenson). Timezone Australia/Brisbane (UTC+10, no daylight saving). British English. Nichola is the sole approver. Read STYLE.md in this folder too: it is the design kit and its rules apply to every piece.

This is a separate brand from Third Space. Never mix the two: different page, channels, folder, photos and voice details.

## Systems

- **Approvals page**: https://claude.ai/artifact/BhzZ3Rfof5rx6yb5s6Xuxu
  - Page source has `POSTS` between `/*POSTS-START*/` and `/*POSTS-END*/` (id, rev, week, date, time, mode, format, kind "image" or "story", ready, headline, files, caption, checks, optional `scheduled`, `revision`). Images are published files on the page (`media/<file>.jpg`); fetch one with Artifact `read` + `path`.
  - Decisions: ArtifactData collection `decisions`, doc id = post id, `{status: approved|changes|rejected, rev, note, at}`. A decision counts only if its `rev` equals the post's `rev` (missing = 1).
  - Photo library: published files `lib/<n>.jpg` on the same page (1600px, from the 2025 studio photoshoot). Download with Artifact `read` + `paths` into `cp/_studio/ph/`. Notes on each photo are in `library.json`.
- **Media host**: GitHub repo `nicholathirdspaceaesthetics/tsa-media`, folder `cp/`. Cloudflare publishes it at `https://tsa-media.pages.dev/cp/<path>` about a minute after a push. Only approved post media and stories go here.
- **Buffer**, organisation "My organization" `6aed18fa9c0c916c702252e4`.
  - Instagram @clubpilatessippy `6af1553662b70b94b0ca57ac`
  - Facebook Page: Club Pilates Sippy Downs, Buffer channel `6af58fe262b70b94b005cccf` (connected 12 Nov 2026). Every approved **feed post** goes here too, at the same time as Instagram, with `metadata.facebook {type: "post"}`. Same images and caption, except: the line containing "link in our bio" ends with the intro class booking link below instead; on Teacher Training posts the CTA line becomes "Starts January 2027. Send us a message to find out more." **Stories stay Instagram only** (Nichola, 12 Nov 2026).
- **Free intro class booking link** (supplied by Nichola; use exactly this, with no tracking parameters added): https://lp.clubpilates.com.au/try?location=sippy-downs&offer_id=free-intro-first_timer&clubready_referraltypeid=133922
  - This is the link for the Instagram bio, the Facebook caption swap and any other place a booking link appears. Never use the tracking parameters (`amp_device_id`, `_gl`) from a copied browser link.
- **Studio page**: https://www.clubpilates.com.au/location/sippy-downs
- **Governance log**: Notion "My AI Activity" inside "My Control Room", one row per run (Title, Type, Date, Made by "Claude (scheduled)", Details two lines, Review "Logged").

## Studio prices (from ClubReady, confirmed by Nichola 17 Nov 2026)

Use these exactly; never round, estimate or invent a price.

Always break an offer price down to its lowest unit as well (Nichola, 17 Nov 2026): per class for class packs ($95 for 5 is $19 a class), per session for private training ($304 for 4 is $76 a session), per week for memberships paid up front, and lead with the lowest ("from $68 a session").

Group texts (SMS) cost money: send them to all ex-members and to leads added this year only, never to current members. ClubReady handles opt-outs and missing numbers, so texts don't need opt-out wording.

**Sale limits (Nichola, 17 Nov 2026):** one sale purchase per person, members and non-members alike. Say it in the email and caption.

**Text list over 250 (Nichola, 17 Nov 2026):** Anna checks with Nichola before sending any group text to more than 250 people.

**Links (Nichola, 17 Nov 2026):** every link in an email, post or text goes to an Australian site (clubpilates.com.au, lp.clubpilates.com.au or the studio email). DigitalStack templates default their buttons and social icons to the US clubpilates.com: replace every one before scheduling, and check the preview.

**Ex-member emails (Nichola, 17 Nov 2026):** DigitalStack can't separate ex-members from prospects (ex-members mostly sit in "Cooled off Prospects"). Nichola supplies an ex-member list; ex-member-only emails go to it via "Custom email list". Emails meant for everyone still tick all four lists.

- Memberships (Tier 2): CP1 $34 a week · CP2 $62 a week · Unlimited $74 a week · Annual paid in full $3,224
- Classes: single class $40 · 5 Class Pack $190 (30 day expiry) · 10 Class Pack $360 (60 day expiry)
- Private Training (T1): single $100 · 4 pack $380 · 8 pack $720 · 16 pack $1,360 · Intro Pack (3 sessions) $240
- Semi-Private Training (T2): single $90 · 4 pack $330 · 8 pack $600 · 16 pack $1,080

## Renderer setup (fresh session)

`cd cp/_studio && npm i @fontsource/jost@5`, then link `node_modules` where render.py expects it (it is in this folder). Download the photo library to `cp/_studio/ph/`. Playwright and ffmpeg are preinstalled. `python3 render.py <spec.json> <outdir> [ids...]` writes `<id>-<n>.jpg`. LOOK at every render before using it.

## Feed posts

- Weekly drafting: if the approvals page already has feed posts dated in next week, don't draft another set for that week; draft only what's missing to reach five.

- Instagram: caption exactly as approved. `metadata.instagram {type: "post", shouldShareToFeed: true}`; `type: "reel"` for video.
- Media in the repo at `cp/<post id>/slide-N.jpg`.
- Alt text on every image: the slide's words.
- If Buffer answers "Image could not be read from its URL", wait about a minute and retry, up to 5 times, then report.
- Before creating anything, list Buffer posts for that day on that channel; if one with the same opening line exists, skip it.
- Times: weekdays 6:30pm, Fridays 12:00pm, weekends 8:00am or 9:00am, unless the post says otherwise.

## Daily stories (three a day, automatic)

Nichola approved the three story formats on the approvals page; after that, routine stories go out without review, the same as Third Space. If the three sample stories (ids `cps-am-intro`, `cps-mid-note`, `cps-pm-spotlight`) are not all approved, make the stories, add them to the page, but do NOT schedule them.

| Slot | Time | Format | Layout |
|---|---|---|---|
| Morning | 7:00am | Intro class invitation: a new hook each day, pill "Free intro class" | `photo`, text at the bottom |
| Midday | 12:00pm | Studio note: grip socks, what to wear, arriving early for a first class, how levels work, how to book, meet the equipment (reformer, Wunda chair, springboard) | `text-light` / `text-ltan` / `text-blue`, rotating |
| Evening | 5:30pm | Class spotlight: one format or level, a line on who it suits, "Find it on the schedule, link in bio." | `split`, photo at the bottom |

- `metadata.instagram {type: "story", shouldShareToFeed: false}`, no link field. Automatically published stories can't carry a link sticker, so the words always say "link in bio", never "tap".
- Never reuse a hook in `stories-log.json`. Least recently used photo first; never the same photo twice in one day or on consecutive days in the same slot.
- Only class formats named on the studio's own pages or by Nichola (Reformer Flow, Restore (myofascial release), and the four levels so far). Add to `formats.json` when Nichola confirms more. Never invent a class, time, instructor or price.

## Intro class stories ("Spots available") (Nichola, 5 Dec 2026)

- Only advertise an intro class at a day and time that appears in the ClubReady schedule as class type **"Intro"** (app.clubready.com > Bookings > Classes, list view, filter "Intro"). Never assume a weekly pattern and never re-use an old date or time.
- Check ClubReady again on the day before each story goes out; if the class has moved or gone, fix or pull the story.
- The story goes out at 7:00pm the evening before, worded "Intro class tomorrow, <time>." Never "today".
- Images: cp/stories/intro/intro-tmrw-<time>.jpg (spec-intro-2026-12.json). Instagram stories only.
- ClubReady intro times as at 5 Dec 2026: Sun 10:30am, Mon 11:30am, Wed 11:30am, Thu 6:30pm (10 Dec only), Fri 1:00pm. Recheck each week.

## One feed post a day (Nichola, 17 Nov 2026)

- Never more than one feed post or Reel per day across the Club Pilates channels (stories don't count). Before scheduling, list that day's Buffer posts on both channels.
- Never the same kind of post two days in a row. Kinds: education (movement, myths, equipment, levels), Teacher Training, instructors and team, community and awards, promotions and giveaways, quote cards.
- Space education out: at least one day between education posts.
- This replaces the fixed Tuesday and Thursday 12:00pm Teacher Training slots: Teacher Training posts go on a free day that fits these rules.

## Never repeat a subject (Nichola, 17 Nov 2026)

- Every feed post and Reel has one main subject, recorded in `topics-log.json` (id, date, subject). Add the entry when the post goes on the approvals page.
- Before drafting anything, read `topics-log.json`. Never draft a post whose subject is already there, even with a new angle, hook or photo. A Reel cut from an approved carousel counts as the same post, not a new subject.
- Closely related subjects (for example two lower-back posts) need at least two weeks between them; flag any closer pairing to Nichola rather than scheduling it.
- If a request from Nichola would repeat a subject, say which earlier post it repeats and ask before drafting.

## Positioning (Nichola's instruction, use it often)

We are not just another reformer studio. Club Pilates Sippy Downs is a **fully equipped Pilates studio**: reformers, **Wunda chairs** and **springboards**, used in our classes. Make that point at least once a week across feed posts and stories (a caption line, a carousel, an equipment story), always with a real studio photo of that equipment in use. Call the chair the "Wunda chair". Never knock other studios by name.

**Restore is myofascial release**, not "just stretching". Describe it as myofascial release on the equipment that works into tight, tired muscles. No pain-relief, injury or medical claims.

## Facts we can use

- Free intro class for first-timers (studio page and national offer).
- Four levels: 1 Foundations, 1.5 Progression, 2 Evolution (needs 1.5 experience and instructor approval), 2.5 Mastery (needs level 2 experience and instructor approval).
- Instructors complete 500+ hours of training.
- Grip socks are required in every class.
- Toe alignment (Nichola): your toes tell a story; Restore helps release tight feet, and toe grip socks give each toe space to spread and align. The studio sells socks at the front desk.
- Equipment in our studio: reformers, Wunda chairs, springboards (confirmed by Nichola), plus the brand book's list of small equipment (Pilates ball, sitting box, mat, foam roller). Don't mention a piece of equipment the photos don't show unless Nichola confirms we have it.
- Club Pilates Sippy Downs: joint winner, 2025 AUSactive Pilates Business of the Year (shared with Inna Essence). Always "joint winner"; never "Studio of the Year" or a sole win.

## Teacher Training, January 2027 (added 11 Nov 2026, runs until the course starts)

Nichola wants, every week from the week of 16 Nov 2026 to the week of 11 Jan 2027:
- **Two extra feed posts** about Teacher Training, on top of the usual five: **Tuesday 12:00pm** and **Thursday 12:00pm**. Educational first (explain the training), with the call to action on every one: the January 2027 start.
- **One Teacher Training story** a week: **Wednesday 8:00pm**, as a fourth story that day (format: `split`, photo at the bottom, eyebrow "Teacher Training", pill "Starts January 2027"). Log it in stories-log.json like the others. It follows the same approval rule as the daily stories.

Facts we can use (from the studio's own announcement email of 15 Sep 2026, the Education Marketing Timeline & Guide, and lp.clubpilates.com.au/teacher-training, checked 11 Nov 2026):
- January 2027 Pilates Teacher Training at Club Pilates Sippy Downs, three pathways:
  - Mat + Anatomy, $1,500: 15 to 16 January 2027.
  - Reformer + Special Populations, $3,000: 17, 29, 30 and 31 January 2027 (the guide and the national page also list 1 February: say "17 January to 1 February" only once Nichola confirms; until then use "starts January 2027" and the Mat dates).
  - Combined (both), $4,500.
- In-studio hours at Club Pilates Sippy Downs: observe, practise and teach in a working studio. Blended learning: online study plus in-person training days and practice.
- Part of the Club Pilates comprehensive teacher training pathway (national page: 500-hour full program, globally recognised qualification). Only the Mat, Reformer, Anatomy and Special Populations modules run locally in January: never imply the full program runs here in January.
- Master Trainer: Simone (team guide: Diploma-qualified since 2016, years of Sunshine Coast teaching, joined Club Pilates in 2025 and became a Master Trainer). First name only.
- Scholarships: two Teacher Training scholarships, 50% off the course cost. Eligibility, how people are chosen, deadline and other terms are NOT confirmed: say "two scholarships, 50% off your course cost, ask us how to be considered". Never "first two", never a deadline.
- Taster and information sessions (free/paid not confirmed, so don't say free): Sunday 6 December 10:30am, and Wednesday 6 January 7:30pm, at the studio.
- CTA (every Teacher Training post and story): "Starts January 2027. Send us a DM or find Teacher Training in our link in bio." (The bio link goes to Linktree, which has the Teacher Training link.)

Topic rotation (never the same topic twice in one week, and don't repeat a topic within three weeks): who Teacher Training suits ("Could this be you?"); what actually happens in training (blended learning, studio days); the three pathways compared, with prices; Mat or Reformer first?; meet the Master Trainer; a day in the studio as a trainee; the scholarship; the taster session (only in the two weeks before a session date); common questions (balancing training with work, experience needed: answer only with confirmed facts, otherwise invite a DM).

Rules: no income, job or employment promises ("career" is fine only as "teaching Pilates could become part of your work"); no "guaranteed job"; no urgency or "spots filling" unless Nichola supplies real numbers; prices exactly as above. Photos: instructor and teaching shots from the library (1, 14, 26, 28, 97, 161), no member faces as "trainees". Simone also posts Teacher Training content on her own Instagram with Club Pilates Sippy as collaborator: keep ours educational and studio-voiced, and avoid a topic she posted in the same week if the approvals page notes it.

## Compliance and voice

- No body-shape, weight-loss or "transform" promises; no injury, pain-relief or medical claims; no before/afters; no testimonials invented or paraphrased; no urgency or countdowns unless Nichola supplies a real offer and end date.
- No member names or faces in captions without their OK; instructors by first name only if Nichola names them.
- Never the franchisor's trademarked tagline typeset; logo only as supplied.
- British spelling, no em dashes, no emojis, no exclamation marks.

## Guardrails

- Schedule only content approved for its current revision, exactly as approved.
- Never delete Buffer posts. Never post to any Third Space, founder or Gymtechs channel from these runs.
- Never message anyone but Nichola. Never invent prices, dates, offers, class times or claims.

## Google review posts (Nichola, 20 Nov 2026)

- Nichola or the team paste new Google reviews into the "Google reviews" section of the approvals page (ArtifactData collection `reviews`: `{name, stars, text, at, status}`; status `new`, `drafted` or `skipped`).
- The "Club Pilates review posts" scheduled task (6:47am and 12:47pm) turns each new **5-star** review into a feed post on the approvals page for Nichola to approve; the usual publisher run schedules it once approved. Reviews under 5 stars are marked `skipped` ("Under 5 stars"), never posted.
- Design: `render.py` kind `quote`, 1080x1350, like `spec-review-<slug>.json` (first done: `spec-review-nicky.json`). Slide 1 blue: the strongest short line from the review, eyebrow "From our members". Slide 2 Light Tan, eyebrow "Google review": more of the review (use "&hellip;" for any cut). Source line: first name only, plus how long they've been a member only if the review says so. No photos of people (nobody is shown as the reviewer). One slide is fine for a short review.
- Words: the reviewer's own words only, verbatim (fix only stray spaces). Never paraphrase, shorten inside a quote without "…", add or invent anything. Health lines in a member's own words may stay (Nichola, 20 Nov 2026) but are never restated as our claim. Caption: one plain intro line, the full review in quotation marks, one thank-you line to the first name, the intro class line ("Curious? Your first intro class is free. Book through the link in our bio."), hashtags. Review posts count as the "community" kind for the one-a-day rules and need their own entry in topics-log.json.
- Never post a review whose text names another member, an instructor other than by first name, or contains anything offensive, private or untrue-looking: mark it `skipped` with the reason and tell Nichola.

## Members' Facebook group (Nichola, 30 Nov 2026)

Club Pilates Sippy Downs has a private, members-only Facebook group. Goal: community and conversation among existing members, not selling.

- **Three posts a week, in Nichola's own voice** (first person, "I"), text only: Monday 7:30am tip, Wednesday 7:30am shorter tip or conversation starter linked to Monday, Friday 12:00pm rotating slot (studio news, new class, milestone, instructor intro, and about once a month a referral ask). Week 1 (1 to 5 Dec 2026) ran Tue/Thu/Sat as a one-off.
- Voice: the roll-up post Nichola approved on 30 Nov is the benchmark. Warm, plain, short paragraphs, practical cues she'd say in class, ends with one easy real question (no engagement bait). British spelling, Reformer with a capital R, no emojis, no em dashes, no exclamation marks. Educational, never diagnosing: no injury, pain-relief or medical claims; anything about pain points to a GP or physio. Posture is never framed as a flaw.
- Referral posts use only the confirmed offer (free intro class for first-timers) and the Australian booking link. Never invent a referral reward.
- Topic bank, in order after the first two weeks: footwork; why your back feels tight; desk-day tips; shoulder shrugging when you breathe; somatic work; tips for relaxing; then Wunda chair, why Level 1 is never beneath you, Restore (myofascial release), springboard basics. Members' answers to the 1 Dec post ("what's one exercise you'd love a tip on?") go to the front of the queue once Nichola passes them on.
- **Where it lives**: the approvals page "Members' Facebook group" section. Data is `GROUP` between `/*GROUP-START*/` and `/*GROUP-END*/` (id `grp-YYYY-MM-DD-slug`, rev, week label, date, time, slot, topic, text, notes). Decisions go in the same `decisions` collection under the grp- id. Group posts are NOT in `POSTS`, so the Social publisher never sends them to Buffer. Never put a group post in Buffer.
- Record every group post in `group-posts.json` (this folder). Never repeat a topic.
- **Posting**: Meta removed third-party posting to groups in 2024, so posts go in through Facebook's own group scheduler, in Nichola's Chrome, only when she asks in chat ("schedule the group posts"). Approved posts only, exactly as approved. If a slot has passed, reschedule to the next sensible slot rather than skip. After scheduling, merge `scheduled: "Scheduled in the group, <Ddd D Mon>, <time>"` into that post's decision.


## Photos: never reuse (Nichola, 8 Dec 2026)
- Never use a photo that has already been used in any post, reel, story or email. The studio photo shoot has been used to death.
- Before choosing a photo, check `_studio/used-photos.json`. After using one, add it there straight away.
- Source fresh images from the Club Pilates Instagram/Facebook or the Digital Stack asset library, and match them to the topic (a real foam roller for Restore, not a stand-in).
