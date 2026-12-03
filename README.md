# LiveVault v1.1.0

Standalone Stremio addon with 4 rows:

1. **Recent Live Events** - everything that aired live in the last 15 days, newest first (fights, award shows, big TV broadcasts, streams). No concerts, no wrestling.
2. **Latest Football Highlights** - official YouTube highlights of the big clubs, last 3 days.
3. **International Football Highlights** - World Cup, Nations League, Euro, AFCON, Europa League, qualifiers, last 3 days.
4. **NBA Full Game Highlights** - full game highlights and game recaps, last 3 days.

## Tunisia check
Every YouTube video is checked with the YouTube API. If it is blocked in Tunisia, limited to other countries, private, or cannot be embedded, it is hidden. If the check cannot be done, it is hidden too. So the highlights rows only show what you can really watch. Some channels (NBA, Premier League) block many videos outside the US/UK, so those rows can be short. `/status` shows how many were hidden.

## MENA and French channels
The football row also reads beIN SPORTS (Champions League, Premier League), Shahid (Bundesliga), STARZPLAY (Serie A), and from France CANAL+ Sport, CANAL+ and DAZN France. The international row also reads CANAL+ Sport and DAZN France. Titles can be in Arabic or French, so the config has Arabic and French highlight words ("ملخص", "résumé") and Arabic club names. They are found by name, so check `/status` > "YouTube channels found" to make sure the right channel was picked. If one is wrong, send me its YouTube link.

## Live events: where they come from
1. **TVmaze** (automatic): award shows and one-off TV specials (parades, tree lightings, ceremonies) that aired on US TV or streaming. TVmaze does not say whether something was live, so regular sports games are left to the list below. `/status` shows which TVmaze show types were seen.
2. **live-events.json** (hand-kept list): fights, YouTube streams, DAZN events. Tell me an event and I add it.

Each entry:

    {
      "title": "Event name",
      "date": "2026-12-05",
      "platform": "Netflix",
      "category": "Boxing",
      "description": "Short text",
      "url": "https://link-to-watch-page",
      "youtube": "VIDEO_ID"
    }

- `youtube` is optional: the part after `v=` in a YouTube link. It is checked for Tunisia. If it is blocked, the YouTube link is removed, and if it was the only way to watch, the event is hidden.
- `date` as `2026-12-05` shows the event after that day is over. `2026-12-05T20:00:00-05:00` shows it from the moment it starts.
- Events older than 15 days disappear by themselves. Future events can sit in the file.

## Changing clubs or channels
Edit `highlights-config.json` (club names, YouTube channels, keywords, number of days). Same steps as the events list below.

## YouTube API key (needed for the highlights rows and the Tunisia check)
It is free. If you already made one for HighlightVault, reuse it.
1. Google Cloud Console > create a project > APIs and Services > Library > turn on "YouTube Data API v3".
2. Credentials > Create credentials > API key. Copy it.
3. On Render: your service > Environment > add `YOUTUBE_API_KEY` = your key. Save (it redeploys).

## Upload to GitHub (phone)
1. On GitHub, create a new repo named `livevault` (or open the one you already made).
2. Upload `package.json`, `live-events.json`, `highlights-config.json` and `index.js.txt`. Then rename `index.js.txt` to `index.js` on GitHub.

## Deploy on Render
1. New > Web Service > pick the `livevault` repo.
2. Build command: `npm install`. Start command: `npm start`. Free plan is fine.
3. Add the `YOUTUBE_API_KEY` environment variable (see above).
4. When it is Live, open `https://YOUR-URL.onrender.com/status` and check the channel list and the problems list.
5. In Stremio: Addons > paste `https://YOUR-URL.onrender.com/manifest.json` > Install. If you installed v1.0.0 before, remove it first so the 3 new rows appear.

## Updating later
Edit `live-events.json` or `highlights-config.json` on GitHub (pencil icon), commit, and Render redeploys on its own.
