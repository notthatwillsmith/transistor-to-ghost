# transistor-to-ghost

Watches your Transistor podcast feeds and turns each new episode into a Ghost post laid out for the [Signal](https://enova.studio/themes/signal/) theme. The audio plays straight from Transistor, so nothing is uploaded to Ghost.

Each new episode becomes a post with:

- **Audio:** a native Ghost audio card that plays the Transistor MP3
- **Title and show notes:** taken from the episode, cleaned up (see below)
- **Excerpt:** the first paragraph of the show notes
- **Tags:** your own tags, the episode's categories and keywords, and `#audio`, which tells Signal to show its waveform player
- **Chapters:** a code card labelled `chapters`, which Signal shows as a Chapters tab
- **Transcript:** a code card labelled `vtt`, which Signal shows as a Transcript tab
- **Feature image:** the episode's YouTube thumbnail, or the Transistor episode art until the video is found
- **Publish date:** the episode's original release date

It can also follow a subscriber-only early-access feed. Episodes there are posted as members-only first, then opened up when they reach the public feed.

## Requirements

- Node.js 18 or newer. No npm packages are needed.
- A Ghost site with an Admin API key
- A computer or server that stays on, to run the script on a schedule

## Setup

1. **Create a Ghost integration.** In Ghost Admin, go to **Settings → Integrations → Add custom integration**. Copy the **Admin API key** and the **API URL**.
2. **Create your config.** Copy `transistor-to-ghost.config.example.json` to `transistor-to-ghost.config.json`, in the same folder as the script, and fill it in (see [Configuration](#configuration)).
3. **Preview.** Run `node transistor-to-ghost.mjs --dry-run`. It shows what would be posted for your newest episode and changes nothing.
4. **Test.** Run `node transistor-to-ghost.mjs --post-latest`. It posts your newest episode as a draft so you can check it in Ghost.
5. **Run it on a schedule** (see [Running it automatically](#running-it-automatically)).

On its first real run, the script only notes which episodes are already in your feeds. From then on it posts new ones. To post your back catalog instead, use `--backfill` on that first run.

## Commands

| Command | What it does |
| --- | --- |
| `node transistor-to-ghost.mjs` | Keeps running and checks every `pollMinutes` |
| `node transistor-to-ghost.mjs --once` | Checks once and exits. Use this with cron. |
| `node transistor-to-ghost.mjs --dry-run` | Previews the newest episode of each feed and shows its status in Ghost. Changes nothing. |
| `node transistor-to-ghost.mjs --post-latest` | Posts the newest public episode as a draft, as a test |
| `node transistor-to-ghost.mjs --backfill` | On the first run, posts every episode already in the feed instead of skipping them |
| `--config <path>` | Uses a different config file. The default is `transistor-to-ghost.config.json` in the folder you run from. |

## Configuration

```json
{
  "ghostUrl": "https://yoursite.com",
  "ghostAdminKey": "PASTE-YOUR-ADMIN-API-KEY-HERE",

  "status": "published",
  "pollMinutes": 15,
  "extrasWaitDays": 3,
  "featureImage": true,
  "audioTag": "#audio",
  "earlyAccessVisibility": "members",
  "publicDate": "public",

  "feeds": [
    {
      "url": "https://feeds.transistor.fm/your-show",
      "privateUrl": "https://subscribers.transistor.fm/your-private-feed-link",
      "youtube": "UCxxxxxxxxxxxxxxxxxxxxxx",
      "tags": ["Your Show Name"],
      "useEpisodeTags": true,
      "removeFromNotes": ["Support this podcast"]
    }
  ]
}
```

### Site settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `ghostUrl` | required | Your integration's **API URL**. This is usually your public site address. If you paste an admin address ending in `/ghost`, that part is removed automatically. |
| `ghostAdminKey` | required | Your integration's **Admin API key** |
| `status` | `"published"` | `"published"` puts new posts live. `"draft"` leaves them as drafts for you to review. |
| `pollMinutes` | `15` | How often to check the feeds when running continuously |
| `extrasWaitDays` | `3` | How long to keep checking a posted episode for chapters, a transcript or a YouTube video that show up later |
| `featureImage` | `true` | Use the Transistor episode art as the feature image until a YouTube thumbnail is found |
| `audioTag` | `"#audio"` | The internal tag that tells Signal this is an audio episode |
| `earlyAccessVisibility` | `"members"` | Who can read early-access posts: `"members"` (anyone signed in) or `"paid"` |
| `publicDate` | `"public"` | When an early-access post goes public, `"public"` changes its date to the public release date. `"early"` keeps the early-access date. |
| `stateFile` | `transistor-to-ghost.state.json` | Where the script keeps its records, relative to the config file |

You can set `GHOST_URL` and `GHOST_ADMIN_KEY` as environment variables instead of putting them in the config file.

### Feed settings

| Setting | Meaning |
| --- | --- |
| `url` | Your public Transistor RSS feed (required) |
| `privateUrl` | Your subscriber or early-access feed (optional; see [Early access](#early-access)) |
| `youtube` | Your YouTube channel ID, which starts with `UC`. It's in YouTube Studio under **Settings → Channel → Advanced settings**. You can also use a playlist ID or a full YouTube feed URL. Optional. |
| `tags` | Tags added to every episode from this feed |
| `useEpisodeTags` | Also add each episode's categories and keywords from the feed. The default is `true`. |
| `removeFromNotes` | Phrases to remove from show notes. Any line whose text, link or link title contains one of them is removed. Capitalization doesn't matter. |
| `matchByEpisodeNumber` | Also match early-access and public episodes by episode number. The default is `false`; see [Early access](#early-access). |

You can list several feeds in `feeds`.

## How episodes are handled

### Show notes

- **Chapter lists** written in the show notes (like `00:00 Intro`, `(12:30) Topic` or `Topic - 1:02:05`) are removed, along with a "Chapters:" or "Timestamps:" heading right above them. Signal shows chapters in their own tab. At least two timestamp lines in a row are needed, so a single time in a sentence is left alone.
- **Transistor's "★ Support this podcast ★" link** is always removed. Add other phrases to remove with `removeFromNotes`.
- **The excerpt** is the first paragraph of the cleaned-up notes, limited to Ghost's 300 characters. If the notes are empty, the feed's episode summary is used.

### Chapters

The script uses the chapters file Transistor publishes in the feed. If an episode has none, it uses the chapter list from the show notes instead. Chapters marked as hidden in the chapters file are left out.

### Transcript

The script uses the VTT version of the transcript from the feed. If there isn't one, it converts the SRT or JSON version to VTT.

### YouTube thumbnail

With a `youtube` channel set, the script reads your channel's public video feed. It matches a video to an episode by title, and only looks at videos posted within 14 days of the episode. Episode numbers and show names in titles don't stop a match, so "Ep 2: Why Ghost Wins" matches "Why Ghost Wins | My Show". Shorts are ignored. It uses the full-size thumbnail when YouTube has one.

Without a channel set, it uses the first YouTube link in the show notes.

If the video goes up after the episode, the script swaps in the thumbnail when the video appears. If you've changed the feature image by hand in the meantime, it leaves yours alone.

### Late chapters, transcripts and videos

Transistor's transcription can finish after an episode goes live, and the YouTube video may go up later. For `extrasWaitDays` after posting, the script keeps checking and adds whatever shows up.

### Visibility

Public episodes are always created as public, whatever Ghost's **Default post access** setting is (**Settings → Membership**). No newsletter email is sent when the script publishes a post.

## Early access

Set `privateUrl` on a feed to follow your subscriber feed:

1. **When a new episode appears in the subscriber feed,** the script creates a members-only post with the title, show notes, excerpt, tags and episode art. It has no audio, chapters, transcript or `#audio` tag yet, so Signal doesn't show an empty player.
2. **When the same episode reaches the public feed,** the script updates that same post. It adds the public MP3, chapters, transcript, YouTube thumbnail and `#audio` tag, and switches the post to public. The post keeps its title and show notes from the early-access version.

The script treats two episodes as the same when they have the same ID or matching titles, and the public release comes after the early one. Episode numbers aren't used by default, because subscriber feeds are often numbered differently, for example when bonus episodes shift the count. Then the same number can belong to two different episodes. Turn on `matchByEpisodeNumber` only if both feeds number episodes the same way.

Bonus episodes that never reach the public feed stay members-only. Episodes that skip early access are posted the normal way.

## Running it automatically

The script has to run on a machine that stays on. Use **one** of these, not both.

**cron**, checking every 15 minutes:

```
*/15 * * * * cd /home/you/transistor-to-ghost && /usr/bin/node transistor-to-ghost.mjs --once >> sync.log 2>&1
```

**systemd**, running continuously, as a user service at `~/.config/systemd/user/transistor-to-ghost.service`:

```ini
[Unit]
Description=Transistor to Ghost sync

[Service]
WorkingDirectory=/home/you/transistor-to-ghost
ExecStart=/usr/bin/node transistor-to-ghost.mjs
Restart=on-failure

[Install]
WantedBy=default.target
```

Then run `systemctl --user enable --now transistor-to-ghost`. To keep it running while you're logged out, also run `loginctl enable-linger $USER`.

## The state file

`transistor-to-ghost.state.json` records which episodes have been handled and which Ghost post belongs to each. This is how the script:

- avoids posting an episode twice
- knows which members-only post to open up when an episode goes public
- knows which posts still need chapters, a transcript or a thumbnail

Keep it next to your config, and always run the script from the same folder. If the file is deleted, the next run treats everything currently in your feeds as already handled. It won't touch posts it made before. Don't run the script on two machines at once.

## Troubleshooting

Start with `--dry-run`. For the newest public episode, its `status_in_ghost` section shows:

- what the script has recorded for the episode
- the current state of its Ghost post(s): draft or published, public or members-only
- what `--once` would do next

| Problem | What to check |
| --- | --- |
| A Ghost API error with 401 or 403 | Check `ghostAdminKey` and that `ghostUrl` is the integration's API URL |
| Chapters appear twice | Update to the latest script. The chapter list is now removed from the show notes. |
| No YouTube thumbnail | Check the `youtube` channel ID. The video title needs to match the episode title, and the video has to be among the channel's 15 most recent videos. |
| An episode was posted as members-only | Run `--once`. Posts made by older versions of the script are switched to public on the next run. |
| An early-access post didn't go public | Check `already_public_as` in the dry run. If the titles differ between the two feeds, they can't be matched. |
| A post the script made before you reset the state file isn't updated | The script has no record of it. Delete it and use `--post-latest`, or finish it by hand in Ghost. |
