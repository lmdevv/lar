# 0031. Detect playback segments on the server for each cut

- Status: Accepted, 2026-12-18
- Decision: The owner's playback and detection requirements of 2026-12-18

## Context

A movie can return to the story after the credits start. An episode can open with a different
amount of dialogue each week. A single timestamp per title or season would let the player
skip part of the story. A percentage alone can also remove the item from Continue Watching
while a scene remains.

Lar can read chapters, subtitles, audio, and video on the server. Its FFmpeg packages support
Chromaprint. Library owners also have markers they can bring over from Jellyfin or Plex.
Viewers should need neither a plugin nor a subscription to a timestamp service.

## Decision

### One timeline per file

A segment has a kind, start and end in milliseconds, source, and confidence. The kinds are
`intro`, `recap`, `credits`, `preview`, and `commercial`. Only credits have a `final` flag.
A scene between two credit blocks is the gap between them. The first block ends before
the scene. The second block can be final.

Convex keeps up to twelve nonoverlapping intervals on the media file, within its document
budget (ADR 0013). The resolver rejects invalid times and keeps whole ranges. A manual
correction wins. Evidence of a scene takes precedence over an automatic skip through it.
A recurring song alone cannot prove that a scene follows or that the story has ended.

The file also holds `watchedAtMs`, a position in the file. Progress reports use the position
on the cut the person played. The saved completion decision lets Continue Watching read
progress without opening every file. Replacing the file, as identified by size and change
time, invalidates detections and corrections. A new sidecar invalidates subtitle evidence.

### How a file gets markers

The scanner classifies named chapters as it stores the probe. It checks the position,
duration, and order of chapters. Ordered, linked, or ambiguous Matroska editions can still
supply chapter navigation. Their chapter times cannot authorize skips.

During migration, the importer reads markers from the selected Jellyfin or Plex server.
It requires a matching file and runtime and checks the scan revision when it writes. A
server without marker support can still supply watch history. The import resumes after
the last matched file ID, even if an earlier file disappears between attempts.
Imported credits cannot start a countdown or mark playback complete until a local job
checks for returning dialogue. Detection makes no calls to a crowdsourced marker database.

A `movies.segments` job runs in the movies background pool (ADR 0012). A single worker
compares each episode with cached audio from up to twenty other episodes in its season.
The worker checks the file on disk before and after analysis. Convex checks the lease,
the target revision, and the peer revisions before it publishes results. A match can
supply another episode's intro directly. A new ending song instead queues a check on
that episode so the worker reads its own subtitles before publishing a credits marker.

- FFmpeg mixes audio to mono at 11,025 Hz before detecting silence. It emits raw
  Chromaprint words and silence times in one pass per window. The head covers the first
  quarter up to ten minutes. The tail covers the last 15 percent up to five minutes.
  Shared words suggest offsets. The matcher compares the aligned bits, looks for sustained
  agreement, and moves boundaries toward nearby pauses. Each episode gets its own offset.
  A pause inside a cold open cannot pull the start of the intro back over dialogue.
  If the theme runs into the next chapter by up to two seconds, the skip stops at that
  chapter's start. Even an unnamed chapter can shorten a skip this way. A recurring
  song that ends more than 15 seconds before the file ends can be background music,
  so only editors see that match as a possible credit sequence.
- Text tracks can supply recap and preview phrases, opening and ending styles, or karaoke
  timing. A recap needs a plausible endpoint as well as an opening cue. A short chapter
  containing the cue can end a recap before a cold open. Dialogue leading into a theme
  needs a separate break to mark the recap's end. Bitmap subtitle packets supply timing
  only. A return to dialogue after a long pause can mark the end of credits. A subtitle gap
  alone produces an editor suggestion.
- The server looks for credit text in the last quarter of the scrub thumbnails, falling
  back to sparse keyframes. It checks candidate windows at two frames per second for cuts,
  moving text against a near-black background, and intervening scenes. A wide line held
  for six seconds can be an epilogue, so only editors see that candidate. The same applies
  to a lone static card followed by more than a minute of video. A stinger tag already
  on a movie prompts a closer look at its tail. The tag alone supplies no timestamps.
  The worker limits detailed decoding to twelve minutes per file.
- Without a named credits chapter, dark lettering on a light panel can trigger a closer
  look at the last 45 seconds. The panel can share the frame with animation. At least five cards must
  settle into place over eight seconds or more. A scene breaks the sequence. The marker
  stops at the last confirmed frame or two seconds into the last card, whichever comes
  first. The sequence must end within 15 seconds of the file ending. This evidence
  can show the credits controls. It cannot trigger early completion.

The server stores reusable fingerprints and pauses in `DATA_DIR/segments/fingerprints.sqlite`.
The key includes the file revision, duration, and extractor version. The thumbnail sweep
also checks this cache against the catalog in bounded pages. The cache contains no original
audio and can be rebuilt. A failed detector can leave a file with only partial coverage.

### What the viewer sees

| Evidence                           | Playback                                                                                 |
| ---------------------------------- | ---------------------------------------------------------------------------------------- |
| Manual or confidence at least 0.85 | Offer the appropriate playback controls. Allow automatic actions when settings permit.   |
| Confidence from 0.55 to below 0.85 | Offer a button and a band on the scrubber. Never advance automatically on this evidence. |
| Confidence below 0.55              | Show the candidate only to an editor.                                                    |

These scores express rules about the evidence. They are not estimates of statistical accuracy.

With trusted final credits, the Up Next countdown and watched status use the start of that block.
With a protected scene and no trusted final block, they wait for the end. Without usable
credits, the countdown uses the last tenth up to 30 seconds and watched status uses 90 percent.
A recurring song alone leaves those defaults in effect. A visual roll followed by
up to 15 seconds of unidentified footage also keeps the 90 percent rule. Up Next
counts down to the end so it cannot cut off a short scene.
The end of playback still counts as completion.

Automatic skips are off by default. They require a playback tick across the start of a
segment or an opening at time zero. Resuming midway leaves the button available.
The account syncs a preference for intros, recaps, and commercials
(ADR 0019). An intro can skip on a consecutive episode
after the premiere. A recap can skip when the viewer completed the preceding episode
within 48 hours. Previews always require a choice.

When a credits block is visible in solo playback, offer the next episode or queued
item. If there is none, **Close** leaves the player. **Watch credits** dismisses the
card and keeps playback running. A card can appear before the countdown is safe.
Credits never cause a seek. The mobile browser leaves brightness and volume to the
device. The native player keeps its own controls.

On iOS, **Lock Controls** hides playback buttons, Undo, and credits cards. Automatic
skips and the next episode countdown still follow the viewer's settings. The lock
stays on across stream retries and episode changes until the viewer unlocks the
controls or leaves the player.

Web and iOS offer a skip for intros, recaps, commercials and previews until two seconds
before the end of the range. In solo playback **Undo** lasts five seconds. A rewind suppresses another automatic
jump over that segment. On the web, **S** skips when offered and opens the sleep timer otherwise.
**Shift+S** opens the timer and **U** undoes a skip. In Together, only a
controller can seek. Each skip uses the session clock and its revision (ADR 0017).
Personal automation and Undo stay off in the group.

### Corrections

The web player lets people with edit access correct times, suppress a false detection,
or restore it. A season view lists the intervals by episode and cut. The same commands
are available under `lar movies segments` and over MCP (ADRs 0009 and 0030). Writes carry
the revision the editor saw. A stale edit fails so it cannot silently overwrite another.
The catalog retains imported candidates for each cut so restoring a hidden marker
works without reconnecting to the source. Removing a correction requests fresh analysis.

An editor can use one manual intro as a reference for nearby episodes. The matcher
requires audio agreement before transferring its boundaries. It never copies the
timestamp to the rest of the season.

## Consequences

Playback can start before analysis finishes. Short intros, unusual credit designs,
untranslated captions, and episodes with different soundtracks can go undetected.
The controls remain manual when evidence is weak. A title without chapter names may need
several episodes in the cache before it has an intro. Commercial markers depend on chapters,
imports, or corrections.

Chromaprint keeps the extractor in the FFmpeg build Lar already ships. Maintaining a second
fingerprinter would add a second set of timing and matching rules. A custom FFmpeg without
Chromaprint loses audio matches. Other detectors can still contribute.
