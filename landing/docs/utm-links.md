# Links for articles and videos

Use the same beginner destination for every channel:

`https://orbitdev.app/start?utm_source=x&utm_medium=article&utm_campaign=a10-chat-vs-code`

| Channel | utm_source | utm_medium |
| --- | --- | --- |
| X | x | article |
| LinkedIn | linkedin | article |
| YouTube | youtube | video |
| Blog | blog | article |
| TikTok | tiktok | video |
| Instagram | instagram | video |

Use a stable lowercase slug for `utm_campaign` identifying the article or video.
Optionally add `utm_content` for placements such as `description`, `pinned-comment`,
or `closing-link`. URL-encode values. Keep campaign names free of personal data.

The first landing in a tab's session wins, including direct arrivals. The page
keeps the query string for Vercel Analytics and records four hidden signup fields:
`utm_source`, `utm_medium`, `utm_campaign`, `utm_content`. Absent optional values
are sent as null; absent source uses the referrer hostname or `direct`. The same
fields accompany the existing `installer_downloaded` event. Blocked sessionStorage
falls back to the current page's attribution without blocking signup.

## Signup service boundary

The existing `https://api.sivants.com/api/orbit/waitlist/join` endpoint receives
the four fields in its JSON body alongside email. Existing raw query parameters
are also preserved. This repository does not own that service or its database.
No schema change is made here. The backend must accept and persist these as
nullable, backward-compatible fields on the signup record, retaining first-touch
values on repeat signups. Persistence remains unverified until its owner exposes
a stored test record; an HTTP success response alone does not prove storage.
