# Implementation decisions

Concrete choices in the code as it runs now: the core's Convex project (`packages/platform`), the
media service (`apps/media`), the SDK, and the movies clients. The decisions behind them are the
ADRs in `docs/decisions/`; this file records the details they leave out. Update it in the same PR
that changes one.

Old movies' Convex project, its SDK client, and its command registry were deleted in
`p4-movies-delete` (ADR 0028). They stay readable in git history for parity checks.

## Tickets

- Every byte route takes one signed ticket (ADR 0011). `@lar-media/contracts/ticket` signs and
  verifies, with no imports, so the core's Convex functions and the media service load the same
  file; `@lar-media/contracts/ticket-vectors` pins its bytes. Keys are `LAR_TICKET_KEYS`, on the core
  deployment and on the media service.
- `movies.play.start` issues a personal `play` ticket for one file, and `core.downloads.fetch` a
  `download` ticket. Artwork paths in movies results carry a shareable `image` ticket
  (`packages/platform/convex/movies/artwork.ts`). There is no renewal: a client starts again.
- A ticket travels in the `ticket` query parameter, because `<video>` and HLS segment fetches
  cannot set headers. Negotiation, seeks, stops, downloads, and player diagnostics carry it in the
  request body's `token` field. Logs redact it.
- A refused ticket is `PlaybackTokenInvalid` (401) with a reason, and an ended session is
  `PlaybackSessionEnded` (410). Both are in `@lar-media/contracts/media-playback`. The media service
  admits tickets in `apps/media/src/core/core-tickets.ts` and watches each session through
  `core/tickets:sessionStatus`.

## Roles, scopes, and access

- Roles are `owner`, `admin`, `member`, and `guest` (ADR 0003, ADR 0005). Credential scopes are
  `account`, `admin`, and each content domain's `read`, `play`, and `edit`, such as `movies:read`
  (`packages/commands/src/scopes.ts`). `media-service` is held only by a service principal's key.
- Every access decision is `can(principal, action, resource)` in
  `packages/platform/convex/core/permissions/policy.ts`, which reads no database. Movies commands
  load a title's facts and ask it (ADR 0005, "Movies commands").
- Kids are restricted users, not profiles (ADR 0005). A person's progress, history, and list are
  theirs, keyed by user.

## Commands

- `packages/commands` declares every Convex function once, with its scope, `v` validators, and
  summary (ADR 0009). The generator writes each function's wrapper, which checks the scope on every
  call, and the SDK's and CLI's commands.
- The media service's own HTTP commands are declared in `@lar-media/contracts/media-commands`:
  `libraries.folders`, `metadata.searchCandidates`, `backups.restore`, `imports.connect`,
  `imports.preview`, `imports.start`, `diagnostics.playback`, and `diagnostics.sessions`. Each names
  its route, access level, and Effect Schema args and result. `commandRoute` in
  `apps/media/src/http/command-routes.ts` registers a handler for one.
- A media command's caller sends their core session's Convex auth token as a bearer token. The
  media service asks the core with it through `core/auth/sessions:current`, so an ended session is
  refused at once, and maps the access level onto the core's scopes: `read`, `play`, and `manage`
  need `movies:read`, `movies:play`, and `movies:edit`; `admin` needs an owner or admin whose
  session holds `admin` (`apps/media/src/core/core-callers.ts`).
- Expected failures travel as `{ code, message }` with the codes in `@lar-media/contracts/errors`.
  Convex throws them as `ConvexError`, and the media service answers with the same body.

## The media service and the core

- Convex never calls the media service. The media service signs in as its service principal with
  its key (ADR 0010), subscribes to what it needs, and calls the server functions declared in
  `@lar-media/contracts/server-functions`, which only the `media-service` scope reaches.
- It signs in again with capped exponential backoff (0.5 to 30 seconds) while the core is down or
  refuses the key (`apps/media/src/core/core-session.ts`).
- Jobs run through the core's job framework (ADR 0012). The media service claims with a 60-second
  lease, renews every 15 seconds with its progress, and stops a job's work when a renewal answers
  canceled or lost.
- Scans: a `full` scan reads every file again; a `quick` one skips files whose size and
  modification time did not change; watchers and the periodic reconciliation are quick. Local
  disks are watched with file events. Network file systems (NFS, SMB/CIFS, 9p, FUSE, found with
  `statfs`) send none for changes made elsewhere, so `LIBRARY_WATCH=auto` polls them every
  `LIBRARY_POLL_SECONDS`, one `stat` per folder, reading a folder again only when its modification
  time moved. A file rewritten in place leaves its folder's time alone, so such an edit waits for
  the reconciliation. Extras such as trailers and featurettes are not stored.
- Library folders are written down one way (`@lar-media/contracts/library-folder`). Libraries, their
  folders, and their scans are ADR 0024.

## Media playback API

- The media service's HttpApi lives in `@lar-media/contracts/media-api`; its routes, request and
  response schemas, and tagged errors live in `@lar-media/contracts/media-playback`, which uses only
  stable Effect modules. Contracts allow the unstable `effect/http-api` module for the definition
  alone. The SDK does not import the HttpApi: it posts with `fetch` and decodes the shared schemas
  (with their JSON codecs: absent optional fields arrive as `null`) and tagged errors.
- `Playback.recoveryFor` maps each failure to what a player does: `StreamGenerationGone` → load
  the current playlist (`seekStream`), `StreamNotFound` → negotiate again, `PlaybackTokenInvalid`
  with `expired` → start again with a new ticket, `PlaybackSessionEnded` → start again, busy or
  briefly unavailable (`TranscodeCapacityReached`, `InsufficientTranscodeSpace`,
  `FileResolverUnavailable`, `SegmentNotReady`, transport) → retry later, `UnsupportedPlayback`
  → tell the viewer.
- Playback modes are one vocabulary everywhere: `direct`, `remux`, `audio-transcode`,
  `transcode-qsv`, `transcode-vaapi`, `transcode-nvenc`, `transcode-software`.
- GPU stages: `HARDWARE_ACCELERATION=auto` considers Quick Sync, VA-API, NVENC, and the CPU.
  `qsv`, `vaapi`, and `nvenc` each select one backend. `none` uses the CPU alone. Every stage (decode,
  deinterlace, scale, tone map, encode, and the moves between CPU and GPU memory) is a capability the media service
  proves through ffmpeg on the device, per codec, pixel format, and depth, and a plan uses only
  proven ones: a 10-bit H.264 source the Arc A380 cannot decode decodes on the CPU and still scales
  and encodes on the GPU. A run that fails is diagnosed: a stage whose probe fails again is set
  aside for a while (15 minutes, then 2 hours, then until a restart), and the stream replans without
  it, then in software, then answers `TranscodeFailed`. Quick Sync's filters (`vpp_qsv`, and `deinterlace_qsv`
  and `overlay_qsv` on the same `qsvvpp` code) hand on each frame's duration in the input's time
  base under ffmpeg 7.1.x (FFmpeg 578ac59887; 7.0.x and 8.0 do not), and ffmpeg's constant-rate
  output repeats a frame for every tick of it: a 24 fps MP4 holds its first picture 21 s, a
  variable-rate file's last segment runs to 1127 s. A domain says whether its filters' durations
  can be trusted, and after the last Quick Sync filter the graph restates the frame rate
  (`fps=source_fps`, the rate reaching it), which every such step then needs from the build. It
  runs on every build: on ffmpeg 9 a constant-rate source's encode is byte for byte the same with
  it, and a variable-rate file ends at its last frame's end, as on the CPU, not a frame short.
- HDR and Dolby Vision (ADS-391): the probe reads each video stream's colour, as data: transfer,
  primaries, matrix, range, chroma siting, HDR10's mastering display (luminance checked, and its
  primaries) and content light levels (from the container and the first picture, where HEVC in MP4
  keeps them), HDR10+, a Dolby Vision configuration (profile, level, and the base layer's
  compatibility id), and whether the first picture carries a Dolby Vision RPU. Colour is what the
  first decoded picture states, the stream's tag only where the picture states none: a container
  whose own colour element contradicts the bitstream changes nothing, and the tone maps, every SDR
  colour conversion, and the stored `videoColour` read the one answer. The first picture comes from
  the first packet, or where that decodes none (a trim's edit list, leading pictures) from up to 64
  packets within 5 seconds; past that its RPU is not known, which is not absent: profile 5 then
  converts where libplacebo is proven, and profile 8 keeps its record. `DynamicRange` stays the
  summary the wire and clients use. One table (`source-colours.ts`, printed by its test) decides
  per kind, from the profile first and the compatibility id second, and believes a record only where
  the stream's own transfer is the one its id names (1 and 6 PQ, 4 HLG, 2 a stated SDR transfer);
  any pairing it does not name, or a record the pictures contradict, takes the stricter side: SDR BT.709, BT.601, BT.2020, and full range are carried as they are;
  HDR10 and HDR10+ are PQ (HDR10+ mapped as its static base: every tone map that would read the
  dynamic metadata gets it removed first); HLG is HLG; HEVC Dolby Vision 7 with id 6 and 8.1 are
  their HDR10 base layer, 8.4 its HLG one, 8.2 its SDR one; Dolby Vision 5, and every other pairing,
  is IPT-PQ that only the RPU makes colour, so only libplacebo maps it, and only when the first
  picture carries an RPU; without one, or without a proven libplacebo, it is refused
  (`dolby-vision-not-convertible`). A later picture losing its RPU cannot be known at scan time,
  which reads one picture a file: such a file is broken, and its conversion goes wrong as any
  player's would. Profile 8 whose first picture has no RPU is its base layer's own kind. A probe
  stored before colours were read (no colour, record, or RPU flag: every probe main stored) is
  decided as main decided it until the next scan, which reads such a file again (probe revision 3),
  stores the new one: played as stored and copied as it is for a client that declares Dolby
  Vision, else mapped to SDR as PQ, profile 5's colours as wrong as main's
  (`dolby-vision-unread`). RPUs with no configuration record, as a plain `-c copy` to MP4 or
  MPEG-TS leaves them (ffmpeg writes the record only with `-strict unofficial`), make no claim to
  enforce: the stream is the kind its pictures state, PQ HDR10 and HLG HLG, played, copied, and
  tone-mapped as main does them, nothing stripped. Pictures that state no transfer (profile 5's
  IPT without its record) play and copy as the SDR main reads them, and an encode maps them
  through the RPU where libplacebo is proven, elsewhere as main (`dolby-vision-no-record`).
  Direct play and copies follow one rule per profile (`playableAs`): profile 8 plays as it is only
  for a client that declares Dolby Vision and is copied with its configuration (`-strict
  unofficial`) for one, or as its base layer, the RPU's NAL units removed (`filter_units`), for one
  that declares that range, and without a first-picture RPU only as its base layer, never as stored; profile 7 never plays as it is and is copied as its HDR10 base layer
  alone; profile 5 plays and is copied (`dvh1`) only with an RPU and only for a client that declares
  Dolby Vision. A negotiation's `video.dynamicRange` is the range the bytes carry: a base-layer copy
  says the base's, a tone map says `sdr`. Every tone map's frames leave SDR BT.709 in limited range,
  carrying no side data about dynamic range or viewing: mastering display, content light levels,
  HDR10+, HDR Vivid, the RPU, an iPhone's ambient viewing environment, and an ICC profile are
  removed, which encoders would otherwise write; what describes the picture (stereo 3D, spherical
  projection, rotation, captions, timecodes) stays, and the grid fails any kind on neither list. Judged against libplacebo's BT.2390 on colour
  patches, the CPU's `zscale` and Hable lie within 6.5 (CIEDE2000) and oversaturate bright saturated
  HLG (9.5 against the kept reference), and Intel's own tone map, Quick Sync's and VA-API's alike,
  crushes shadows and mid-tones (0.5 cd/m² at luma 3 where 16 is right, 100 cd/m² at 130 where 174
  is) and cannot be set otherwise. So Quick Sync's and VA-API's paths map with libplacebo where it is
  proven (its probe reads the picture back) and sustains 2.5 times the source's frame rate at the
  output's height (measured on both builds: up to 1080 lines on Quick Sync and 1440 on VA-API for a
  24 fps film; every card is held to the Arc A380's figures, a variable-rate file to its peak rate,
  an unknown rate to 60), else with their own tone map, and the stage says which reason held
  (`slower`, `unproven`, `excluded`, `unsuited`), as a CPU stage in a GPU chain names the GPU's row
  it stands in for (VA-API's HLG without libplacebo maps on the CPU, its own taking no HLG); Dolby Vision 5 keeps libplacebo at any size.
  libplacebo runs on a Vulkan device derived from the configured render node's VA-API or Quick Sync
  device; where ffmpeg's derivation falls back to its first device, its probe reads the device ffmpeg
  opened and fails on a software, virtual, or unknown one (`vulkan-not-gpu`) and on none, or a
  check that fails or times out (`vulkan-missing`), and it reads the picture back in colour: every
  patch within 4 codes of one of that tone map's own pictures of the clip, libplacebo's differing by
  its version (7.387 under ffmpeg 9, 7.349 under the image's 7.1, up to 31 codes apart); a wrong
  matrix, primaries, or transfer moves a patch at least 9 from every one. A refused probe is logged once a start with its key, its clip,
  and what it read against what it needed. The probes' generated clips and libplacebo's shader
  cache are named by what made them (the clip's recipe and the ffmpeg build), written under a
  name of their own and renamed once whole, and a start removes what no current recipe or build
  names: a probe is only ever judged on a clip the running code made. Two services with different
  ffmpeg builds on one data folder remove each other's clips at each start and make their own again.
  A clip that cannot be made, or decodes short of its pictures and is dropped, is logged
  (`clip_unusable`) and leaves the code `clip-not-made` or `clip-short` on each key a probe on it
  would have proven, which stays unknown until a later probe; at the default probe timeout a clip
  has four minutes to be made, so a loaded start-up reaches this only where the build, its encoder,
  or the disk cannot make the clip, not by being slow.
  It takes frames in CPU memory and uploads and downloads them itself (two transfers the plan's cost
  counts); a mapped hand-over fails on ffmpeg 9 (`VK_ERROR_OUT_OF_DEVICE_MEMORY` creating the image)
  and draws solid green on the image's 7.1. On builds whose libplacebo
  has `shader_cache` (ffmpeg 9, not the image's 7.1), compiled shaders are kept under the data
  folder, and Mesa's drivers keep theirs there on every build (64 MB at most). libplacebo costs
  each start and seek it maps time to the first served segment, which on a GPU run waits for the
  next fragment, two seconds of output: on the Arc A380 at 1080 lines and low load, 0.43 s on
  Quick Sync and 0.40 s on VA-API under the image's 7.1, 0.23 s and 0.34 s under ffmpeg 9 with its
  shader cache (opening Vulkan 0.04 to 0.07 s, the two transfers 0.04 to 0.1 s, its set-up and
  shaders 0.1 to 0.14 s, its slower frames the rest), and more under load; taken for the picture. When a Dolby Vision copy fails in an app's player, the app negotiates once more without
  Dolby Vision: the iOS simulator's HLS path decodes no Dolby Vision, while AVFoundation with a
  decoder plays the media playlist as served.
- Output codec: direct play, remuxes, and audio-only conversions come first, as always; only
  video that must be encoded gets a codec. The decision lists what the client plays, most wanted
  first: HEVC; AV1 when the client reports decoding it power-efficiently (in hardware) or plays
  neither HEVC nor H.264; H.264 last. The CPU encodes HEVC or AV1 only for a client without H.264,
  since libx265 and libsvtav1 cost several times libx264's CPU for a live stream, so a server
  without a proven GPU encoder for HEVC sends H.264. The planner tries the list in order, a GPU
  encode of a later codec before a CPU encode of an earlier one. Encodes are 8-bit SDR (H.264
  High, HEVC Main, AV1 Main), or HEVC Main 10 where a source's HDR is kept (below), at H.264's
  bitrates times 0.75 for HEVC and 0.65 for AV1. Each
  encoder is a row of its own, so a failed `hevc_qsv` leaves the stream and the file `h264_qsv`. An HEVC or AV1 encode fits the level the client declares (`output-levels.ts`): the
  coded picture (HEVC codes whole 8x8 blocks), its samples a second at the source's frame rate,
  the bitrate, and HEVC's buffer, twice the bitrate, which Quick Sync counts. The picture shrinks
  until it fits; a target whose level holds the frame rate at no size is skipped. The encode then
  tells its encoder the lowest level it holds, as the encoders' own choices disagree (VA-API's
  AV1 writes 2.1 where 2.0 holds; Quick Sync's AV1 writes 4.0 for a 4.1 stream). H.264 keeps no
  level table. HEVC is written with the `hvc1` sample entry Apple requires, and every encoder
  puts an IDR or key frame exactly at each planned segment start (libx265 with closed GOPs, Quick
  Sync with `forced_idr`). Clients report `powerEfficient` per codec: the movies web app from the
  Media Capabilities API, the iOS app and Cast profiles for H.264 and HEVC; none of the fixed
  lists offers AV1.
- HDR on a re-encode (ADS-390, ADS-391): a client says which HDR formats its screen shows now
  (`hdrScreen`: `hdr10`, `hlg`), apart from the formats it decodes (`dynamicRanges`), since
  AVPlayer and browsers decode HDR on an SDR screen and map it to SDR themselves. A video that must
  be encoded keeps the source's HDR10 or HLG, as HEVC Main 10, when the table of source colours
  keeps it (HDR10, HDR10+'s static base, HLG, and the base layers of Dolby Vision 7, 8.1, and 8.4,
  sent with no Dolby Vision or HDR10+ metadata; never profile 5) and the client lists that format
  for both its screen and HEVC Main 10. A source whose frame rate the probe could not read, or
  whose stored probe has no colour description, keeps none: Apple's players refuse an HDR variant
  without `FRAME-RATE`, and an unread probe is decided as before. The HDR target comes first and
  the SDR targets follow, so a
  chain that cannot keep HDR maps to SDR in the same request, and its encode stage names the HDR
  encode it stands in for and why (`insteadOf`, the planner's own field: `unsuited` for a subtitle
  drawn in, as subtitles are drawn on SDR pictures only, `excluded` after that encode failed,
  `unproven` where it has no evidence, and `slower` for the CPU's rule).
  `hevc_qsv`, `hevc_vaapi`, and libx265 carry the frames' tags and HDR10's mastering display and
  content light levels into the stream and the sample entry with Main 10 alone, under ffmpeg 7.1
  and 9; Quick Sync's scale states the frames' colour, which ffmpeg 7.1 otherwise converts to
  BT.709's matrix under BT.2020 tags. The GPU encoders' 10-bit keys are proven by a run; libx265's
  are settled from its help, which lists 10-bit layouts only when its x265 library encodes 10 bits,
  so an 8-bit x265 keeps HEVC SDR. The CPU keeps its rule: it encodes HDR HEVC only for a client
  without H.264, and H.264 SDR for one with it. Apple's players present HDR only from a variant that
  states its range, so such a stream's `index.m3u8` is a multivariant playlist of one variant
  (`VIDEO-RANGE`, `CODECS` with the level the encode states, `RESOLUTION`, `FRAME-RATE`, and
  bandwidths) whose media playlist is `video.m3u8`; every SDR stream's playlist is the media
  playlist it was. `FRAME-RATE` is the rate the encode's first fragment is timed at: ffmpeg encodes at
  the source's base rate, which neither of the probe's rates is for every file (an iPhone
  recording's 30000/1001 under an average of 29.985; the average itself where Matroska's muxer
  wrote that as the base). A
  start waits for the first segment of a run that keeps HDR, as for a run on a GPU, and a run that
  kept HDR and fails falls to SDR on the same path within the request: recovery sets aside the HDR
  target's keys on every path, not the encoder's row, so the CPU's one HEVC row still encodes SDR
  and a player that cannot negotiate again, as the CLI's, still gets a stream. The movies web app lists a screen format when the display shows HDR (`(dynamic-
  range: high)`) and the Media Capabilities API, asked with its HDR fields, plays HEVC Main 10 in
  it, and its first negotiation waits up to a second for those answers; the iOS app lists HDR10 and HLG when AVFoundation's `eligibleForHDRPlayback` is true as the
  player opens; Cast lists none, as Google's default receiver reports nothing of its television;
  `lar movies stream --client` drives each case. Downloads stay SDR.
- Deinterlacing: a copied stream (direct play, remux, audio-only conversion) is never
  deinterlaced; being interlaced is no reason to encode a file the client plays. A stream that is
  encoded is deinterlaced right after it is decoded when its probe says it holds fields: a field
  order (`tff`, `bff`), or no order at all in a codec that codes fields (MPEG-2, H.264, VC-1,
  MPEG-4 Part 2, DV, and a few others; ffprobe says nothing for MPEG-4 in AVI or DV whatever they
  hold). A stream that says `progressive`, and HEVC, VP9, and AV1 saying nothing, get no filter.
  The deinterlacer works frame by frame: only frames the decoder flags interlaced, in the field
  order each flag gives, so soft-telecined and PsF pictures in a stream flagged interlaced pass
  untouched. Quick Sync's deinterlacer refuses a picture that repeats a field, as soft telecine's
  do, so such a file's stream fails there once and its recovery deinterlaces that file on the CPU
  between Quick Sync's decode and encode. The container's order is not used: ffmpeg writes `tb`
  for top-field-first Matroska, and an MP4 of bottom-field-first H.264 reads `tt`. Content whose
  frames carry no flag at all (woven fields coded as progressive pictures) plays as it is:
  telling it apart takes decoding frames at scan time, which no rule does yet. One frame comes out
  for each frame, at the source's rate: a field rate would double an H.264 encode's samples a
  second with no level table or client frame-rate limit to hold it. H.264 coded as separate field
  pictures reports its field rate as its frame rate, so its output shows each frame twice at that
  rate, and levels are fitted to it. The CPU uses `bwdif` (`yadif` where a build lacks it), Quick
  Sync `vpp_qsv=deinterlace=advanced` fused with its scale, and VA-API `deinterlace_vaapi`'s bob:
  its motion-adaptive mode on iHD gives no frame for each run's first and stamps each other frame a
  frame late, so every seek would start late.
- Reading files again: a stored probe whose reader revision (`PROBE_REVISION`) is older than the
  service's is read again by the next scan (the one at start, then each reconcile), which writes
  that file's probe, revision, and HDR flag and nothing else: no matching, and no change to its
  title, its identity, the date it was added, its edition name, subtitle files, artwork, versions,
  or progress. A probe that has grown past the media-file bound gives up room from itself alone,
  as the shared fitter shrinks a probe (its longest chapter titles, track names, and codec names
  first, then the later half of its longest list of chapters, subtitle tracks, or audio tracks);
  one that cannot fit without dropping its video tracks, which hold the field order, is not
  written. A file whose size, modification time, or companions changed is a changed file, read and
  matched as any scan does. Until its new probe is written a file plays as before, progressive; one
  ffprobe fails on, or whose probe does not fit, keeps its stored probe and revision, is logged
  once a scan, and each scan tries it again.
- A stream's ffmpeg pauses (`SIGSTOP`) once its output runs `STREAM_BUFFER_AHEAD_SECONDS` (120)
  past the furthest segment the player asked for, and continues (`SIGCONT`) when the player is
  within half of that. A remux copies at disk speed, and without the pause every play wrote most of
  its file into `TRANSCODE_DIR` within minutes. Segments behind the player stay until the stream
  closes, so a stream watched to the end still holds about the file's size.
- Starting fast: the eight seconds from where a session starts are cut into short segments (1, 1,
  2, 2, and 2 seconds on a transcode's 4-second grid; one keyframe each for a copy), and the plan
  returns to its normal length after them; the plan is fixed for the session. Negotiation answers
  as soon as ffmpeg is started, so the player loads hls.js, the playlist, and the init segment while
  the first segment is encoded; only a run with a stage on a GPU waits for its first segment, since
  a failure there is replaced, which can change the generation and the mode the answer names.
- Keyframes for copies come from the container's own index (Matroska Cues, MP4 sample tables) in
  a few reads, else from an ffprobe packet scan of the whole file, cached on disk. Negotiation
  waits at most two seconds for a scan; past that it encodes when the client can take an encode,
  and the scan finishes in the background for the next negotiation.
- A copy shows every picture it carries, so a file that keeps pictures for decoding alone is never
  copied over HLS: an MP4 whose edit list presents its video from after its first pictures, as a
  key-frame trim (`-ss … -c copy`) writes, keeping the pictures from the key frame before the cut
  (and an open GOP's leading pictures); a Matroska file whose first group holds pictures timed
  before 0, as a video-only trim, or an MP4 trim remuxed, keeps those leading pictures (ffmpeg's
  demuxer reads them with no time, and a copy would time them before the keyframe); and, for
  containers read by a packet scan, a packet ffmpeg marks discarded. No copy can hide them: hls.js
  (MSE) drops them and every picture after them to the next keyframe, holding that keyframe's
  picture while time and sound run, and AVPlayer shows them. Such a file is encoded, as when its
  keyframes are not yet known, or refused where it cannot be; direct play of the stored file is
  unaffected, and where no encode can stand in, negotiation waits for the keyframes, as the copy's
  session would, so no copy of such a file starts. The MP4 rule reads the sample tables the
  keyframes come from and agrees with ffmpeg's discard flag on every file ffmpeg writes, but for
  three shapes: an edit that ends before its track does (ffmpeg marks the trailing packets; the rule
  counts nothing hidden, and the copy shows them), an edit that starts exactly on a later keyframe
  (the rule counts the pictures before it hidden, ffmpeg marks none, and the file is encoded), and a
  fragmented trim (`delay_moov`), which keeps pictures before 0 and is copied. The Matroska rule
  reads the block headers of the first cluster, located from the file's head, and stops at the first
  picture after the keyframe that is not a leading one. It starts from the 64 KiB the index read
  from the file's head, which most often hold those headers, and reads on in 8 KiB chunks, at most 4
  MiB and 1,024 element headers, for 500 ms or until 1.5 s after the file's opening, whichever comes
  first. No size field in the file sizes a read or a loop past those bounds: an integer element
  longer than 8 bytes is not an integer, and a walk stopped at a bound counts nothing hidden. A walk
  that does not finish in time counts nothing hidden for that play and the file keeps its copy, so
  the walk never holds an index past the negotiation's two-second wait when the Cues came in time;
  it is not cached, and the next play walks the file again. The MP4 index times keyframes as
  ffmpeg's demuxer does, the first picture shown at 0, so an edit that starts between two pictures
  starts presenting at the later one. A copy's first segment starts at the file's start wherever its
  first keyframe is, so the playlist lasts the file's duration where the video starts after the
  sound (by 21 ms in most Matroska files with AAC sound, whose first packet precedes the first
  picture).
- Picture subtitles (PGS, VobSub) are listed in negotiation without a URL. A client shows one by
  negotiating again with `burnInSubtitle`, which always transcodes: the picture is scaled and
  tone-mapped as usual (on the GPU when one encodes), then the subtitle is drawn on the SDR frame,
  its canvas stretched over the picture (DVD subtitles carry none and are read on a 720x576 canvas)
  or, for PGS, scaled to the picture's height at its own aspect and centred, as players place it,
  its sides cut where the picture is narrower (a 4:3 one). The service states a canvas to ffmpeg
  only where leaving it unstated is the defect: 720x576 for DVD, which carries none, and 1920x1080
  for PGS, whose canvas ffmpeg learns only from the first packet and sizes to the picture until
  then; a DVB stream's display definition and an XSUB stream's stored size stand, as a stated
  canvas drops every caption outside it. Every path scales the subtitle's frames, at whatever
  canvas ffmpeg makes them, to a fixed size before anything else, since only `scale` takes a canvas
  that changes mid-run: Quick Sync's upload failed, and ffmpeg 9 aborted, where a 4K file's first
  PGS packet came after the probe. The CPU draws at the size the subtitle covers on the picture. On
  a GPU the subtitle's frames are decoded on the CPU, scaled there to the stated canvas (or, with
  none, 1920x1080, and 720x576 over a picture of 576 rows or fewer), never up past it, as that
  costs every frame (scaled to 3840x2160 for a 4K picture, a 1080p PGS cost Quick Sync 35 ms of
  CPU a frame against 2.7), only the middle the picture shows uploaded, and scaled and blended by
  the GPU's overlay, so the picture stays on the device. Those are the only sizes uploaded: on an
  Arc A380 VA-API's upload tears BGRA frames of some others into slanted bands (853x480, the
  canvas over a 480-line picture, among them), while every even width at 1080 rows and 720x576
  come through intact. A 3840x2160 PGS canvas is drawn softer on a GPU than on the CPU until the
  probe keeps a subtitle stream's canvas. A device or build without the overlay draws it on the
  CPU between a download and an upload. VA-API's overlay blends the subtitle's black as full range
  over frames that name BT.709 primaries, so it blends over a picture whose primaries are cleared,
  and a stream it draws on names none. After a seek the subtitle comes from a second reading of
  the file from 30 seconds earlier, so a line already on screen is drawn. Choosing a text subtitle or none negotiates again
  without it, back to the cheaper mode.
- A text track can be burned in the same way, by naming it in `burnInSubtitle` (embedded `e<n>` or
  sidecar `x<hash>`): libass draws it on the SDR frame at the output size, ASS and SSA with their
  own styles, positions, effects, and attached fonts, plain text in one default style (DejaVu Sans,
  white with a black border, a sixteenth of the picture tall). The stream converts the track into an
  ASS file on the file's own timeline in its folder before it starts, cached for an embedded track,
  so a seek shows a cue that began earlier at once. Two tracks convert at a time, as for WebVTT, and
  streams asking for one track while it converts share that conversion; a track of 32 MiB or more
  as ASS, or one that does not start as an ASS script, is refused, and so is a codec ffmpeg cannot
  write as ASS (teletext), at negotiation. libass draws on the CPU on every path: on a GPU
  the picture is downloaded for it and uploaded again: drawing on a transparent canvas for the
  GPU's overlay renders translucent colours wrong under both ffmpeg builds, and on an Arc A380 it
  was slower (1080p through Quick Sync, 144 frames a second against 212). The CLI asks for it
  (`lar movies stream --burn-subtitle`), and both the movies web and iOS subtitle menus let a
  viewer toggle burning a plain text track into the video and back to client-rendered subtitles,
  while picture and styled (ASS/SSA) tracks remain burned in.
- A client may send a quality cap (`maxHeight`, `maxBitrate` in bits per second). A source above
  it is encoded down to the cap; one within it plays as before, and so does one the host cannot
  encode (HDR without tone mapping), rather than not at all.
- A request on Auto sends `connection`, with `stalled` true when the stream it replaces stood
  still for want of data; Original and a chosen quality send none and get the best the client
  plays within any cap, as before. A stream's demand is what it asks of the link at its peak: an
  encode's bitrate times 1.5 plus its audio (what an HDR encode's playlist states), and a copy's or
  direct play's file average times 1.5. Per playback session the service keeps a limit that only
  falls: each stall lowers it to 0.6 of the stalled stream's demand, and to 0.7 of the speed that
  stream's segment requests show, whichever is lower. A starved player asks for the next segment
  as soon as it has the last, so a finished segment's bytes over the time from its answer to the
  next request is the rate it came at, read where no proxy buffer distorts it; one such gap of
  1 MB is enough. The segment still arriving at the stall caps the speed: the player had not
  received its bytes in the time since its answer began, so with no finished segment the speed is
  only that upper bound. Only the run of consecutive segments of one generation that ends at the
  latest request counts, and a seek starts the stream's log over. A request that arrives before
  the service finished writing the one before it means the player fetches in parallel: then no
  speed is read, and the demand alone lowers the limit. The service's write ends no later than
  the client's last byte, so this misses parallel requests a proxy's buffers hide, never invents
  them; AVPlayer and hls.js fetch one segment at a time. A link that slows while a large segment
  is still arriving shows only in that segment's upper bound, which is loose for a large segment,
  so the answer can still ask more than the link then carries; the stall after it reads the new
  speed from the encode's smaller segments. The service's send timing is never the
  speed: on the image, a 13 MB segment a client fetched in 21 s logged a one-second write. A
  negotiation on Auto stays under the limit: a bitrate whose peak, with the audio, fits, and the
  tallest of 2160, 1440, 1080, 720, and 480 lines whose table bitrate for the client's first
  encode codec is at most a third more than that bitrate, never below 480 lines at 1 Mb/s, which
  may ask more than the limit; the viewer's own cap still binds. A stall changes nothing when its
  latest request waited at least 1 s on the service and still waits, ended without its part, or
  waited longer than it has spent arriving since, and when its stream got no segment request. A
  new playback session starts with nothing learned, and the service forgets a session a day after
  its last negotiation on Auto, or sooner past 1000 sessions. The answer states the limit and the
  speed (`connection`), and `lar movies stream --auto` prints them.
- The movies apps, iOS and web, send `connection` on every negotiation on Auto, with `stalled` true
  only for a stream their stall watchdog restarts (`Playback.Replacing`), never for a seek,
  another track, quality, or subtitle, a new ticket, or a player error; Original and a chosen
  quality send none, as before. The watchdog (the SDK's `StallWatchdog`) restarts a stream that
  stood still while meant to play. On Auto, where the new stream fits the connection, that is once
  the playhead stood still for 8 seconds in all, checked each second, within the last 16 seconds
  of playing, or for 12 seconds at once while a new stream or a seek loads. Counting within a
  window catches a browser that plays whatever it has: over 4.8 Mb/s, Sol Levante's 4K encode
  moved in fits with stalls of 4 to 6 seconds, and 8 seconds at once came only after 34. Time the
  player waits for the service to start answering a request counts for nothing, since the
  encoder is late, not the link, and a new stream would start its work over: on a CPU-only
  server, restarting at 12 seconds pushed the first picture from 13 seconds to 30. The web player
  tells that wait from when hls.js saw each answer begin. AVPlayer and Safari's own HLS player
  cannot, so there only a stream whose video no encoder makes (the file itself in direct play, a
  copy, or one with only its audio encoded) gets the Auto limits, and an encode waits as long as
  off Auto: with Auto's limits, the AV1 version's encode on that server stood still on iOS where
  main played it from 13 seconds. While a negotiation is in flight the watchdog holds off, for up
  to 30 seconds from when that negotiation began, since a recovery would replace it and the
  service changes the stream for its latest negotiation only. The time between two checks
  5 seconds or more apart does not count as standing still: a hidden page, a sleeping computer, a
  suspended app, or a busy main thread held the checks back. What the checks saw before it still
  counts when the playhead is where it was, so a loading stream's recovery is late by its gaps and
  no more, and playing playback's too while the gaps leave 8 seconds of checks inside the window. Off Auto the watchdog restarts a stream that stood still
  for 15 seconds at once, twice that while loading, doubling for each recovery, with no hold and
  no gap left out, as before Auto fitted streams, since a restart brings back the same stream. A
  stalled renegotiation answered with the same mode and picture and no lower limit (a stall the
  service judges its own, or the lowest quality) sends the next stall to the off-Auto limit until
  playback plays on, and every recovery counts toward the three after which playback stops. While
  a renegotiation is in flight, a failure of the stream it replaces is held, since the service
  ends a replaced stream and its pending requests fail: a new stream drops it, and a refusal that
  leaves the stream playing follows it. Whether a new stream plays is read when it attaches, so a
  play or pause meanwhile holds. The web player watches only on Auto: off Auto it restarts no
  stream, as before. Once an answer carries a limit, both apps' quality menus name what Auto
  sends, such as `Auto · 720p`, and web stream info shows the speed and the limit.

## Artwork

- Titles, seasons, and episodes store artwork keys: `a1.<base64url(iv ‖ ciphertext ‖ tag)>`, an
  AES-256-GCM sealing of where the image lives (an absolute path inside a library folder, or a
  TMDB image URL). The IV is an HMAC of the reference, so sealing is deterministic and rescans do
  not churn. Both keys derive from the media service's own service key, with their own labels
  (`apps/media/src/artwork/artwork-keys.ts`). A new service key invalidates artwork keys until the
  next scan or metadata refresh writes new ones.
- Movies results carry `/artwork/<key>?ticket=<ticket>`, with a shareable `image` ticket for
  `artworkTicketId(key)` (ADR 0011). A client loads the media service's base URL plus that path,
  adding `&w=` one of 185, 342, 500, 780, 1280 (`ARTWORK_WIDTHS` in `@lar-media/contracts/artwork`). A
  key can only name an image the service sealed itself, so the route cannot be pointed at other
  files and URLs reveal no folder names. Local images are re-checked against `LIBRARY_ROOTS`;
  remote images are fetched only from `image.tmdb.org` and cached under `DATA_DIR/artwork`; resized
  copies are JPEGs made with ffmpeg and cached by source, size, and modification time.
- Music covers carry `/music/art/<hash>?ticket=<ticket>`. A client adds `&w=` one of
  `COVER_SIZES` in `@lar-media/contracts/artwork`, the sizes the music apps draw covers at, and
  `coverSizeFor` picks the size of the cell or at least 1.75 times it, and the web app's
  `webCoverSize` the size of the cell or one the browser shrinks sharply. The server bounds the cover's
  shorter side by it, but copies only the kinds of cover `COPIED_KINDS` lists
  (`apps/media/src/music/cover-copy.ts`), each proven by a route test, from one forward pass over
  the whole file, which reads each byte at most once, and only when the copy takes fewer bytes.
  Every other cover is served as stored: one over 16 MiB unread, and one whose pass takes over two
  seconds this time only. A copy that is not smaller, or that ffmpeg exits with an error on, is
  decided once per cover and size; a run that is killed or times out decides nothing. At most 16
  covers have their kind told or their copy made at once; a first request past that gets the
  stored cover at once, uncached, and reads nothing more of it.

## Rich metadata

- Sources, in order: the NFO (Kodi/Jellyfin `<actor>`, `<director>`, `<credits>`/`<writer>`,
  `<studio>`, `<country>`, `<tag>`, `<ratings>`, `<uniqueid>`, `<set>`, `<trailer>`, `<status>`),
  then OMDb for IMDb, Rotten Tomatoes, and Metacritic scores (`OMDB_API_KEY`, by IMDb ID), then
  TMDB. NFO values win field by field; for cast and crew the NFO's list of a kind (actors,
  directors, writers) replaces TMDB's, and each NFO person is matched to TMDB's credit of the same
  name for a TMDB ID and photo. TMDB alone supplies creators, producers, and composers. With
  `TMDB=off` a library gets everything its NFO files state.
- TMDB: one details request per title with `append_to_response` (credits or `aggregate_credits`
  for shows, keywords, videos, recommendations, similar, release dates or content ratings, external
  IDs), one per season (guest stars and episode crew come with it), one per collection, and one per
  person. Requests time out after 20 seconds, share a 20 per second budget, and are cached on disk
  for a week; OMDb answers for a day, so scores refresh at most daily, and OMDb is not asked again
  for an hour after it refuses the key (wrong, or over the free tier's daily limit). OMDb is absent
  without a key; TMDB uses the built-in key unless `TMDB_API_KEY` replaces it, and `TMDB=off` turns
  it off.
- The media service writes metadata through the server functions `movies.metadata.apply`,
  `movies.metadata.applyCredits`, and `movies.metadata.applyCollection`, and a person's details
  through `movies.people.apply`. Opening a person page calls `movies.people.requestDetails`, which
  asks for a person's details at most once every six hours.
- Trailers: the official YouTube trailer from TMDB videos, or a YouTube ID or URL in the NFO
  `<trailer>`. The web app embeds `youtube-nocookie.com` only. Local trailer files stay unstored
  extras.

## Scrub thumbnails and chapters

- A `movies.trickplay` job per file makes its scrub thumbnails. With `TRICKPLAY=off` the media
  service runs none; they wait, and run once it is on.
- Generation is one ffmpeg run at the lowest CPU priority: keyframes only (`-skip_frame nokey`),
  decoded and downscaled on a verified hardware decoder when playback is idle (falling back to
  multi-threaded CPU). One frame per `TRICKPLAY_INTERVAL_SECONDS` (10) is taken as the last
  keyframe at or before each tick (`fps` with `round=up` and `start_time=0`), counted as ffmpeg
  picks them so a video shorter than its container leaves no black tiles, 320 pixels wide by the
  display aspect ratio, HDR tone-mapped when ffmpeg has `zscale`, tiled 10 × 10 into JPEG sheets.
  Background movie jobs (trickplay and segment analysis) share worker slots (`TRICKPLAY_CONCURRENCY`, 2).
- Sheets live in `DATA_DIR/trickplay/<fileId>/<version>/` with `manifest.json`; the version is the
  file's size and modification time in base 36, so a replaced file never shows old frames. A new
  version is built in a hidden folder and renamed into place. A job reads the file's size and time
  again after ffmpeg and drops its sheets if they changed. The job records its manifest with
  `movies.trickplay.record`. A sweep deletes folders the catalog no longer names
  (`movies.trickplay.versions`).
- Players read the manifest from `MediaFile.trickplay` and load
  `/media/trickplay/<fileId>/<version>/<n>.jpg` with the playback's ticket. Frames are content, not
  artwork: they are authorized like the stream. Responses are `private, max-age=31536000,
  immutable`: the version changes with the file.
- Chapters come from ffprobe (`-show_chapters`), measured from the first frame, clipped to the
  file's length, without empty markers.

## Casting and system controls

- Both web clients cast to Google's default receiver (ADR 0018, "Casting as built"): the movies
  player as old movies did, and `/music` from "Play on", which Connect then shows as the browser's
  output. `@lar-media/contracts/cast` holds the Chromecast profiles and the receiver credential a
  receiver's URLs carry in place of the ticket (ADR 0011), and the content security policy allows
  Google's Cast sender scripts from `www.gstatic.com` (`apps/media/src/http/hardening.ts`). The
  music iOS app has the system's AirPlay route picker in Now Playing, and the movies iOS app in its
  player.
- Safari plays HLS natively (hls.js is never used there), so its own AirPlay works on the
  `<video>` element.
- The Media Session API publishes what plays and handles play, pause, seek backward and forward,
  seek to, and previous and next episode (`apps/web/movies/src/playback/use-media-session.ts`).
  Picture in picture uses the standard API, or Safari's presentation modes.

## Playback and progress

- `movies.play.start` decides one file and issues its ticket (ADR 0005, "Playback"). Each start
  answers a fresh `playbackId` and its start time; each `movies.play.report` carries both, and a
  report from a playback that started before the one that last reported changes nothing, so a
  second tab cannot drag a newer position back.
- Reaching 90 percent of the duration, or reporting `ended`, marks the item watched
  (`packages/platform/convex/movies/viewing.ts`).
- Each start is also one row of the person's viewing history, `viewings`, which its reports keep
  up to date (`packages/platform/convex/movies/viewings.ts`): how long the picture played
  (`watchedMs`), where it started and got to, whether any of it followed a group session, the
  device and its UTC offset, and the movie's or show's and the episode's names as they were. The
  player counts `watchedMs` (`ProgressReport.meterWatching` in the SDK): only while the picture
  plays, so pauses, stalls, seeks, and a computer's sleep add nothing. The server keeps the
  highest count, each report's cut at a day (`MOST_PLAYED_MS`), as is a song's heard time. No
  clock checks it: a phone's can be set at any moment and the server's can step, so a clock set
  or stepped mid-viewing loses nothing. A report counting less than the row has, or the same from
  an earlier time, moves nothing; one with the same count and the same or a later time moves where
  the viewing got to and when. A report from an older start only touches that start's row. A
  rewatch is a new row. A purge leaves the rows, and `movies.history.viewings` pages a person's
  own, newest first. A report without `viewing`, from an app older than the server, saves
  progress and records no viewing.
- Versions: `movies.titles.versions` lists a movie's or an episode's files, best quality first.
  The SDK's `Versions.preferredVersion` orders a client's list the same way. Direct play is decided
  by `@lar-media/contracts/direct-play`, which the media service's negotiation, the SDK, and the
  clients use. The web player switches versions with a new start at the same position and play
  state.

## Downloads

- Who may download, each device's list, storage caps, and expiry are the core's
  `core.downloads.*` (ADR 0019). `core.downloads.fetch` issues the `download` ticket.
- `POST /api/downloads/prepare` takes the ticket, the device's capabilities, a quality
  (`standard`: 720p and 4 Mb/s; `high`: 1080p and 10 Mb/s, the players' presets), and an optional
  audio track. It answers `Ready` at once when the device opens the original file within the
  quality (MP4 or QuickTime, decodable streams, the default audio), with the existing
  `/media/direct` URL. Anything else becomes an MP4 by the playback ladder: the video copied when
  the device decodes it within the quality, else encoded in software, to H.264, or to HEVC or AV1
  for a device that plays no H.264; the audio copied when the device decodes it, else stereo AAC;
  `+faststart` so AVPlayer opens it at once. A GPU encode would need admission that waits for a
  free encoder slot and never takes a viewer's, which encoder admission does not offer. Until it
  is written, prepare answers `Preparing` with progress (the tail of ffmpeg's `-progress` output)
  and an upper bound on the size (the encode's rates, with copied audio counted at 1.6 Mb/s), and
  the app asks again. Unlike playback, the quality is a limit: a source this host cannot bring
  within it (HDR without tone mapping) is `UnsupportedPlayback`, never the full-size original.
  Text subtitles come as the existing WebVTT URLs; picture subtitles are not downloaded.
- The MP4s are written one at a time at the lowest CPU priority (`ffmpegInBackground`) and take no
  transcode slot, so playback always wins. They live in
  `TRANSCODE_DIR/downloads/<fileId>/<name>.mp4`. One job per hash of the file's identity (ID,
  size, modification time) and the request (quality, audio track, the device's capabilities), so
  devices asking the same share one file and a poll answers from the job its request started,
  whatever capability evidence arrived since;
  each run gets a random name, so a plan written again is served at a new URL and a resumed
  transfer never mixes bytes of two runs. The MP4 being written reserves its estimate in a ledger
  streams share (`TranscodeSpace`), so streams keep `MIN_FREE_TRANSCODE_MB` beyond it; queued MP4s
  reserve nothing and never refuse a stream. A run whose ffmpeg writes nothing further for ten
  minutes (a NAS gone quiet) fails, so it cannot hold the queue. A restart empties
  `TRANSCODE_DIR`; the app then prepares again.
- `/media/downloads/<fileId>/<hash>.mp4` serves a finished MP4 with the direct route's validators
  and single byte ranges, so a transfer resumes with a new ticket; the ticket must be a `download`
  ticket for that file. A failed job answers `TranscodeFailed` with the reason `other`; ffmpeg's
  output stays in the server's log, so the answer never names a path in `TRANSCODE_DIR`.
- The iOS app keeps one store per server and person in `downloads/<server>/<person>/index.json`
  under its documents folder, with one folder per download that also holds the download's own copy
  of its row (`download.json`). Each is saved as a `.new` file moved over the old one, so a crash
  or a full disk leaves the old file or the new one. A save that fails shows on the Downloads
  screen. A download's folder and copy are made once the index holding it is saved, and its row is
  marked `hasFolder` from then on.
- The app never decides a download was removed from what the index lacks, since an index can be
  older than the files beside it after a crash, a restore, or a lost write. A folder whose copy of
  its row reads is a kept download, and the store takes it when the index lacks it.
- A removal is recorded before anything is deleted: the download's folder is renamed in one step
  to `removal+<stamp>+<id>`, which needs no free space, or that folder is made when the download
  has none. This applies to the person's removals and to the core's gone and unlisted answers. The
  app then deletes the files inside and calls `core.downloads.remove`, and deletes the removal's
  folder only once the core has answered. A download whose folder cannot be renamed is not
  removed. The record sits beside the files it deletes, so a stale index cannot lose it.
- While a removal is recorded it outranks everything of the download older than it: a row in any
  index, a copy of the row, and a folder made again under the download's name, such as by a
  transfer that landed late, which the launch deletes with it. A download of the same file added
  after the removal is a new one and stays. Added times and removal stamps come from one clock that
  never runs back past a download or removal the app knows of, so a later add is always newer. The
  launch decides each file in one order: its removal, then its row, then its folder's copy.
- The core is told about a removal again at every launch, completed sync, reconnection, return to
  the foreground, and answer to any other call, and on a timer while a removal waits and the app is
  in front, from 5 seconds doubling to a minute. No timer runs when nothing waits. A download
  added again reaches the core only after its removal did. An answer that refuses the removal for
  good, any failure but the core out of reach, rate limited, or signed out, stops the retries for
  that run and shows on the Downloads screen; the next launch asks again.
- A row whose folder is gone, by the listing and a direct check, is dropped when it had a folder
  or says it is ready to play. It holds nothing, and nothing makes it a folder again. The core is
  told to forget it once its list shows it. A row that never had a folder, such as a queued one
  from main, stays.
- Nothing else is deleted: a folder with no readable copy, such as one main left behind, stays.
  An expired download keeps its folder with its copy and loses its media. The core is told to
  forget a listed download only when the store lacks it and the phone holds no folder or removal
  of it.
- An index that is not one, or holds rows this version cannot decode, moves aside to
  `index.unreadable.json` before a save replaces it. `index.json.new` is the index only when the
  folder lists no `index.json`. A read of the index or a listing of the folder that fails holds
  the launch: nothing is saved, moved, deleted, or sent but the person's own removals, and the
  read is tried every 30 seconds. Meanwhile the screen says some downloads may be missing, and
  shows only what it can check: a download ready to play while its video is there, and one that
  had a folder while that folder is there, never one whose removal it can see.
- A kept download plays from its local file with no server call, and the progress it makes is sent
  with `movies.play.reportOffline` when the server answers. Each time the player opens a download
  is one viewing (`ProgressReport.meterViewing`), kept unsent beside the others of the same file
  until the server answers, and named by its start on the iPhone's clock, so a viewing sent twice
  records once. The times stay on the iPhone's clock, and each call carries `clockOffsetMs`, which
  the downloads engine measures just before it sends (`measureClockOffset`, as music does in ADR
  0020); the server moves the times by it. A call the Convex client holds through an outage still
  saves when the picture played: a send time in the call would count that wait as clock skew. With
  no offset measured, nothing is sent, and the progress waits for the next send.
- Downloads stay out of iCloud and computer backups: every launch marks `downloads/` excluded,
  which covers everything in it, including files written or renamed later, and the downloads an
  earlier version kept. A file's own flag would not last: a replaced `.new` file loses it. The
  flag comes from the VaultFiles module in `@lar-media/mobile-core`, which the music app loads too.
- Signing out removes the person's downloads from this iPhone. The app first records the
  sign-out as a `signed-out+<stamp>` folder in the person's folder, then removes each download as
  the person's removal does, waits up to 5 seconds for the core to acknowledge them while the
  person is confirmed and the phone has a network, and then ends the session. A launch, whoever is
  signed in or no one, finishes each recorded sign-out before any engine runs: it records the
  removal of every download added before the stamp, deletes the files, and deletes the record.
  The core takes a removal only from the person's own session, so a removal it has not
  acknowledged waits in the person's folder, holding no files, until that person signs in here
  again. Another person's folder is never read. The engine starts only once the session is on this
  phone's device, which a sign-in sets after the session opens: the core refuses a removal from a
  session on no device, for good.
- The music iOS app starts a transfer by one rule, `transferGate`: with Wi-Fi only on (the
  default), nothing transfers on a metered network, whoever started it; in Low Power Mode only the
  downloads and retries the person starts then transfer. A network is metered while iOS rates its
  path expensive (cellular, a personal hotspot) or constrained (Low Data Mode), or before its first
  report. Moving to a metered network stops the transfers running; they start over on Wi-Fi.
- `core.downloads.list` gives each available item an `extrasRevision`: for a song, a revision of
  what `music.lyrics.get` answers, read from the track alone (its own lyrics' hash, `lrclibAt`,
  which each stored LRCLIB answer writes, and its lookup key); null for a movie file. The music
  app keeps lyrics at the revision it asked at and asks only for songs listed at another one, so a
  launch with current lyrics asks nothing. Lyrics answered while a lookup is pending are kept at a
  revision no server one equals, and asked again a minute later, as is a lookup that failed. A
  lyrics lookup is work the sync starts: `transferGate` holds it on a metered network with Wi-Fi
  only on and in Low Power Mode, and it waits while the server is out of reach.
- Music's sign-out releases the person's songs on the core (`core.downloads.remove`, waiting up to
  5 seconds while the server answers), ends the session, then deletes the server's downloads for
  every account on the phone, also when ending the session fails. Signed out offline, the core keeps the person's rows until they sign
  in here again and the empty vault releases them; another account's rows wait for that account
  the same way.

## Subtitle delay

- The web player shifts text subtitles for the viewer: a positive delay shows each cue later than
  its file says, a negative one earlier. Range ±30 s; Earlier and Later (and the player's G and H
  keys) step 0.1 s; a typed entry keeps 0.01 s. A cue moved before 0 s is cut at 0 s.
- Lifetime: the current playback only. Nothing is stored: not on the device, in Convex, or in the
  account.
- It is a client presentation setting and nothing else. The media service, Convex, and the SDK
  never see it, so it is not in contracts, the SDK, or the CLI, which has no player.
- How: `SubtitleRetimer` (`apps/web/movies/src/playback/subtitle-timing.ts`) moves the
  `startTime` and `endTime` of the `<video>` element's text track cues, keeping each cue's file
  timing beside it so changes never drift, and times cues that load later (a track shown the first
  time, or a new stream's `<track>` elements). Text subtitles are WebVTT `<track>` elements beside
  the stream on every path, so one mechanism covers direct play, native HLS, and hls.js. Re-timing
  the WebVTT on the server was rejected: it would need a new URL and a reload for every step and
  would leak a per-viewer setting into the media service.
- Where it cannot apply, the control is disabled and says why: "Subtitles are off", "Subtitles are
  loading" for a track the playing stream does not list yet, and "Burned into the video. Appearance
  and delay are fixed." for subtitles burned into a transcode by the media service (picture PGS,
  VobSub, and DVB, styled ASS/SSA, and manually burned-in text tracks).

## Group sessions

- Old movies' watch rooms are gone. Group sessions are the core's `core.together.*` (ADR 0017);
  the movies clients do not run them yet. `@lar-media/contracts/clock` keeps the shared clock math.

## Backups and restore

- The media service owns both: a nightly Convex cron at 03:00 UTC requests a backup job, which
  runs `convex export --include-file-storage` into `BACKUP_DIR` (renamed into place only on
  success, pruned past `BACKUP_RETENTION_DAYS` only after a new backup succeeds). `POST
  /api/backups/restore` (admin) runs `convex import --replace-all`, then
  `core/maintenance:settleRestoredJobs` and `core/maintenance:endAllSessions` (a snapshot carries
  working sessions; the second also turns agents from the internet off). Deployment environment variables are not part of an export. The procedure,
  including recovery without the media service, is in `docs/operations.md`.
- Both installs back up before deploying a new version's functions.

## Imports from Jellyfin and Plex

- Sources are in-repo migration-source plugins in `apps/media/src/migration/` (Jellyfin 10.8 or
  later, Plex Media Server 1.24 or later), behind one typed contract (`source-plugin.ts`). A
  plugin's manifest names role `migration-source` and the one host it may reach; the HTTP client
  it gets refuses other hosts, methods other than GET, and POSTs other than Jellyfin's
  `/Users/AuthenticateByName`. Plugins never read, move, copy, or link media files.
- Jellyfin signs in with an API key or an administrator's user name and password. Plex takes a
  local server token (`X-Plex-Token`); plex.tv is never contacted.
- Flow: `imports.connect` → `imports.preview` → `imports.start`, media commands with `admin`
  access. Runs are read with `movies.imports.list` and `movies.imports.get`. A connection lives in
  the media service's memory for an hour.
- The run is a core import job (ADR 0012, "Jellyfin and Plex imports"): it adds the libraries it
  needs, waits for their scans, maps each source user to a core user, and writes in batches that
  move its checkpoint, so a restarted run goes on where the last one stopped.
- Secrets: connection credentials stay in the media service's memory and are never logged. A job
  must survive a restart, so its stored plan carries the credentials sealed with AES-256-GCM under
  a key derived (HKDF-SHA256) from the media service's own service key, bound to the server ID and
  URL (`apps/media/src/migration/credentials.ts`). The core never holds that key, so no Convex
  function, user, or backup can open them. A new service key makes queued plans unreadable; their
  jobs fail and the admin imports again.
- The web migration suite imports from the recorded Jellyfin server by default and from a real
  Jellyfin in Docker with `LAR_JELLYFIN_DOCKER=1`, as CI runs it.

## Music artist credits

- Songs and albums credit every artist they name, in order (ADR 0024, "Artist credits"): separate
  artist values as they are, otherwise the artist string and the title's featured lists by the
  evidence rule in `@lar-media/contracts/artist-credits`. A combined string splits only when a part is
  a whole credit by itself elsewhere in the same library, on a song on disk or an album with a
  song on disk, or a manager split it; a run that is a whole credit staying whole, or that a
  manager keeps together, stays one artist inside longer credits. Separators are ", ", " & ",
  " feat. ", " ft. ", and " featuring "; never " y ", " x ", " and ", or "/".
- An album files under its album artist string as tagged (`artistKey`), so splitting never merges
  or divides albums, and it credits that string's artists, never its tracks' contributors.
- The public song and album models carry `credits` (`artistId`, `name`), optional so clients built
  before them decode either server; `artistId` is the first credit and `artist` the string as
  tagged. Artist cards carry `trackCount`, and `music.artists.tracks` pages every song crediting an
  artist. Join phrases are not kept: clients show the tagged string and link each credited name.
- Credit strings live in `artistCredits` with their resolution, `creditParts` finds the combined
  strings a name is part of, and `creditTracks` the songs on disk naming one. A missing file's
  tags are not evidence until the file is back. A change in a name's evidence or a manager's
  correction rechecks those strings in scheduled pages (`music/credits:recheck`), and each string
  that resolves anew rewrites its songs and albums (`music/credits:rewrite`).
- Corrections are per library: `music.credits.setOverride` (`together` or `split`),
  `removeOverride`, `list`, and `overrides`, with `manage` on the library and `music:edit`; API
  keys are not refused. A library keeps at most 256 (`MAX_CREDIT_OVERRIDES`). Managers make them
  on the library's Artist credits page in the account client.
- Clients cut the tagged string into credited names and joins with `creditLine`. The web client
  links each name to its artist page (`ArtistCredits`), as text inside links and buttons, in phone
  rows, and for guests, who cannot open artist pages; the iOS app shows text in rows and a native
  menu of the artists on controls. Artist pages list `music.artists.tracks`.
- The tag reader's version (`TAGS_READER_VERSION`) is kept per song, so the first scan after an
  upgrade reads every file again and adopts rows written before credits, keeping track and album
  ids.

## Music listening stats and Home shelves

- Each play adds to its person's stats rows in the mutation that stores it: one per song
  (`trackPlays`), album (`albumPlays`), and artist the song credits (`artistPlays`), each holding
  `count`, `lastPlayedAt`, and `rank`. Plays a call adds are summed per row first, so each row is
  written once a call. `music/listening.ts` is the only writer.
- `rank` is `log2(Σ 2^((playedAt − 2026-01-01) / 30 days))` over the row's plays
  (`music/heat.ts`), so each play's weight halves every 30 days. Rows sort by heat at any moment
  through one index, a new play adds to a rank in any order, and heat now is
  `2^(rank − (now − epoch) / 30 days)`. No outside data and no learned model feed the shelves.
- A stored play carries `counted: true` once it is in the stats. Plays from before the stats,
  and plays a call cannot pay for (a 500-play offline report over its budget), are stored without
  it. `music/listening:catchUp` adds them in pages of 200 and marks them in the same
  transaction, so a play is added exactly once even when catch-ups and live plays run at once.
  The call that ran short schedules a catch-up, and a 10-minute cron starts one for older plays.
- Stats rows go with what they count. The purge clears a song's rows before deleting the song.
  Every catalog batch that deletes albums or artists (scans, credit rewrites, the purge) schedules
  `music/listening:forget`, which deletes their rows in pages. People are never deleted, so their
  rows stay.
- `music.library.personal` (`music:read`) answers Home's shelves, deciding every row again as it
  reads: library still shared, kid filter, song on disk, album with a song on disk. Someone with
  no plays gets only Never played. Guests hold no `music:read` and are refused.
  - Quick picks: the 8 hottest albums.
  - On repeat: up to 20 songs played 3 times or more and at heat 1 or more.
  - Top artists: up to 12, one per artist name across libraries, by summed rank.
  - Forgotten favorites: from the 200 most played songs, up to 20 played 5 times or more and not
    in the last 60 days.
  - Never played: up to 12 albums added over 14 days ago with no plays, newest first.
  - Mixes: up to 6, at most 2 of each kind. Artist mixes come from top artists, genre and decade
    mixes from the genres and decades of the hottest albums, weighted by heat, and kinds
    alternate. Home offers only genres and decades `music.library.mix` can name: a genre tag that
    is not blank and fits a label, and a decade from 0 to 9990, keyed by its first year in four
    digits (`0990`). Albums with a blank genre or a year below 0 or from 10000 up give no such
    mix. Home checks the mix its key names, read back from the key as `music.library.mix` reads
    it, so what it offers is what opens. Home offers a mix only when its day-free read finds 15
    songs the caller may play, read under that read's fixed allowance and never more. A candidate
    the call's budget can no longer set the allowance aside for is skipped, so a Home crowded with
    libraries, or with candidates nothing is playable in, offers fewer mixes, never one that opens
    short.
- `music.library.mix` (`kind`, `key`, `day`) answers up to 50 songs the caller may play, shuffled
  from a seed of person, mix, and day, so a mix stays the same all day; an artist's mix starts
  with the first of the artist's own songs in that order. A `day` that is not a date on the
  calendar is refused as `invalid_args`. A genre no visible library holds, or a decade with
  no albums, gives a mix with no songs.
  - An artist's mix reads up to 100 songs crediting the artist or an artist of the same name in a
    library the caller sees, shared among those entries, so artists of the same name in libraries
    the caller does not see take none of them. It finds those entries among the first 12 by name,
    the artist's own first, before it checks which libraries the caller sees, so artists of the
    same name in libraries the caller does not see can crowd a visible one out. It holds 25 of the
    artist's own songs and fills the rest with songs of the same genre around the same years, then
    of the same years, picked as autoplay does (`music/picking.ts`). When those run short, more of
    the artist's own songs complete it, up to 50.
  - Genre and decade mixes read albums across the caller's libraries from starting points spread
    over the years. They top up from the span's start, so a small genre is read whole. Each
    library keeps its share of 30 albums with a song the caller may play, from twice as many it
    reads, so albums the caller may play none of leave their places to others.
  - Every mix has a day-free read, made under one fixed allowance that covers every read it can
    make at the writer's bounds (3,342 KiB, 183 documents, 212 index ranges), with libraries
    decided by the call's walk, so its songs depend only on the data, the caller, and the mix. An
    artist's is their own songs, then other songs from the first albums of their genre and of
    their years; a genre's or decade's is its first albums, library by library in walk order. It
    reads at most 48 libraries for each range, 60 albums, and 80 songs. `music.library.mix` sets
    the allowance aside and makes this read right after its walk, which reads at most a quarter
    of the call's budget, and finding the mix's artist, so the day's sample cannot spend it first.
    It then reads the day's sample with what is left, and adds the day-free songs when the sample
    finds fewer than 15. A mix Home offers opens with at least 15 songs on every day while the data and
    permissions stay as they were.
  - `music.library.decades` lists the decade mixes the caller may play, newest first. It lists one
    only when its day-free read finds a song the caller may play, so a listed mix opens with songs
    on every day, though maybe fewer than Home's 15, and takes its artwork from those songs. A guest
    is refused.
    `decades` steps from one decade that holds an album to the next in the 48 libraries that read
    looks in, checks at most 40, and stops when the call's budget cannot set aside another read,
    so the oldest are left out first. A mix whose first albums hold no song the caller may play is
    not listed, even when a later album does.
  - `music.albums.get` names the mixes of the album's genre and decade when the caller may play a
    song of the album, since that song is of both; a session that reads music and does not play it is
    named none, and a year that is not whole names no decade. It reads nothing for them, so an album opens and
    plays as fast with them. Such a mix finds no songs only when every album it reads holds none the
    caller may play, and then says so when played.
  - A decade from year 20 to 99 keeps four digits in its title (`0090s mix`), so it does not read
    as one of the 1900s. Tags that differ in case are different genres.
  - On the web, Search shows the decade mixes before a query, and an album's page and menus play
    its genre's and decade's.
  - Each album gives at most 3 songs and each artist at most 6 while the pool has others. An
    artist's own songs in their mix are outside both caps, taken from the artist's albums in turn
    in the day's order, the first 25 and any more after them, so one album gives most of them only
    when the artist has no other.
  - Every call stays within its read budget (`CALL_READS`, ADR 0013): a read the budget cannot pay
    for finds nothing and never fails the call. Documents stay far inside it. At the writer's
    bounds, bytes would not: Home's 12 day-free reads alone could take 39 MiB, and a day's sample
    among albums the caller may not play reads until the budget runs out, so the budget holds each
    call at 12 MiB. Home then checks only the candidates it can still set an allowance aside for,
    and a day's sample comes up short and takes the day-free songs.

## Web UI kit

- `@lar-media/ui` holds presentational components with typed props and no data access; routes wire
  them to the SDK. Link-like components take the router's link through Base UI's `render` prop.
- Components use the design tokens only. Literals that are not tokens yet (such as the 11px
  keycap size, the hero title size, and the glass fill) live in a separate `@theme` block
  in `globals.css` under role names. Paddings, gaps, margins, and offsets between the token
  spacing steps (`gap-1.5`, `p-5`) are listed there too, keyed by their step on Tailwind's 4px
  grid so class names stay familiar, in rem as Tailwind's multiplier drew them, so they follow
  the browser's text size like the rest of the multiplier. Element sizes read the same keys
  where their step is listed (`h-9` is `--spacing-9`, 36px) and the `--spacing` multiplier
  otherwise (`w-110`). `apps/web/movies/src/lib/design-tokens.test.ts` fails on a spacing step
  outside both lists, on Tailwind's own text, radius, shadow, weight, leading, and tracking sizes,
  and on a raw length inside an arbitrary value. `--color-page` is the page canvas: `bg` in light,
  `dark-bg` on dark phones, `dark-surface` on dark desktops.
- Chrome over artwork (hero, player, phone glass) uses the `on-media` utility, which remaps the
  text and state roles to their dark twins so it stays white in both themes.
- `cn` knows the theme scale (`packages/ui/src/lib/utils.ts`); without it, custom sizes such
  as `text-micro` merge away next to colors such as `text-danger`.
- Desktop layout starts at `md` (48rem). Rows switch layouts with container queries, so they also
  fit narrow panels.
- Keyboard shortcuts are declared once in `apps/web/movies/src/lib/hotkeys.ts` with TanStack
  Hotkeys' `defineAppHotkeys` (`Mod` is `⌘` on Apple devices and `Ctrl` elsewhere), beside the
  command menu's own keys (`COMMAND_MENU_KEYS` in `@lar-media/ui/lib/command-menu`). Screens bind them
  with `useShortcuts` (`apps/web/movies/src/lib/use-shortcuts.ts`) over TanStack's `useHotkeys`,
  and `Keys` (`@lar-media/ui/components/keys`) draws one keycap per key in the platform's labels: on
  the command menu's rows and footer, the top bar's search button, and the subtitle delay. Each
  app's stylesheet styles the caps through its `keycaps` and `keycap` utilities. The root's
  `HotkeysProvider` registers every shortcut on the window and leaves yielding to the focus
  policy's `unlessYielding`. A held key runs a shortcut once, even when something else took its
  first press, and sequences such as `G H` wait one second for the next key.
- Each registry entry's `meta.group` says where it is live: `Everywhere`, `Browsing`, `Title page`,
  `Player`, or `Command menu`. `apps/web/movies/src/lib/hotkeys.test.ts` lists which groups share a
  screen and fails when two of them bind the same keys, or when one binding starts another's
  sequence, on macOS or elsewhere.
- The title page's Play or Resume, Play from start, Trailer, and My List actions have shortcuts in
  the `Title page` group. `KeyHint` names each action and draws its keys in a tooltip above it,
  after a short hover and at once on keyboard focus, never for a touch, and the action carries
  `aria-keyshortcuts`.
- The command menu takes a typed page model (`@lar-media/ui/lib/command-menu`): groups scoped to
  browsing or searching, fuzzy or caller-ranked filtering, actions (sync or async) and submenus
  that replace the list in the same panel, running-job progress, and fallback commands for no
  results. Rows come from the web app's feature contributions (see Web app).
- The component gallery at `/dev/kit` is development-only; production builds replace it with an
  empty route and do not bundle it. So is the track menu bench at `/dev/tracks`, which the `kit`
  E2E project checks at several screen sizes.
- The player's track menu always opens above its trigger (`collisionAvoidance` `side: "none"`):
  Base UI would otherwise flip a tall panel below or beside the trigger, over the controls or off
  the screen. Its height is held to Base UI's `--available-height` and `--spacing-track-panel`,
  its width to `--available-width`.

## Web app

- The movies web client never signs in itself. It runs the platform client on the browser's one
  session, which the account client at `/` keeps, and sends a signed-out browser there
  (`apps/web/movies/src/session/session.tsx`, ADR 0020). Screens read and write through
  `@lar-media/sdk/react` (`usePlatform`, `usePlatformQuery`).
- The command menu's root list is collected from `src/commands/`: each feature exports a
  `use<Feature>Commands` hook, and `src/commands/index.ts` merges them in menu order. Groups with
  the same id merge, so features add rows to "Actions" or "Go to".
- The music web client's guest page is its album page (`AlbumView`): a song link shows its album's
  header above that one song. A song's and an album's public facts (`trackFacts` and `albumFacts`
  in `packages/commands/src/music.ts`) are the household's song and album without `liked`, and
  one presenter (`musicPresenter`) answers them to `music.albums.get` and `music.albums.tracks` and
  to the guest's `music.playback` reads. The ids in them open nothing for a guest, whose session
  holds `music:play` alone. The page takes the household's controls as props: header controls, row
  actions (like and the song menu), and artist links; it plays through the screen's list player,
  the household's `PlayerProvider` or the guest's player of the link's songs.
- Escape on the player does one thing per press. An open menu, popover, or dialog takes it first;
  in full screen it only leaves full screen; otherwise it asks "Leave playback?". Stay, Escape, and
  a click outside keep playing, and repeats of a held Escape never close it.
- Artwork loads the media service's base URL plus the result's artwork path, resized per use
  (`apps/web/movies/src/lib/artwork.ts`).
- Play and Resume link to `/watch/$titleId?episodeId=&start=0`, with `version=<fileId>` for a
  chosen file. A version switched in the player replaces `version` in the URL without remounting
  the player.
- The stack E2E suite (`apps/web/movies/e2e/stack`) runs the real media service against the dev
  stack over a generated fixture library. The Playwright groups are in
  `apps/web/movies/playwright.config.ts`.

## Account and admin screens

- The account client (`apps/web/account`) holds sign-in, the shared picker, invites, reset links,
  device approval, and the server's admin screens: users, groups, devices, guests, libraries,
  backups, and the server. The movies client keeps its own library detail, fix match, and import
  screens under `/movies/admin`.
- The library detail screen counts problems with `movies.files.summary`, which reads the
  `by_library_missing` and `by_library_status` indexes instead of scanning the library.
- Fix match treats a search the media service answers with `Internal` (no metadata provider, or
  one that failed) or cannot reach as search being unavailable, and keeps hand edits working.
  `RateLimited` asks to try again.

## SDK

- `@lar-media/sdk` runs the platform client on one transport: the WebSocket `ConvexClient` for apps
  and `ConvexHttpClient` for short-lived processes, whose subscriptions poll. Functions are called
  by path with `makeFunctionReference`. A subscription passes on a result only when it differs
  from the one before: Convex runs every query again for each fresh token, which it fetches as
  soon as the server confirms the first one and again before each expires, and reports the same
  result as a change. The comparison fails closed: arrays and plain objects compare by contents,
  other values with `Object.is`, and bytes or any other object only as the same reference, so a
  value it does not understand reads as a change.
- The SDK avoids Effect modules marked unstable, which the repo's lint rejects: media service
  requests use the platform `fetch`.
- Sign-in and token refresh go through a private `ConvexHttpClient`: the WebSocket client waits
  for its token before running calls, so refreshing through it would wait on itself. Every sign-in
  goes through the media service's sign-in boundary (ADR 0007).
- `PlatformProvider` creates and disposes its client in one effect, so React's development double
  mount never leaves a disposed client in use; children render once the client exists.
- The Promise facade and React commands reject with the same tagged errors the Effect API fails
  with; React queries return a `loading | success | error` state instead of throwing.
- A client given `saved` keeps the answers of the queries it names in a file the app provides, and
  the next launch shows them, marked `saved`, until the server answers; a saved answer never shows
  after the server's. The file records the server, the app release, and the session (account and
  session id) it belongs to, and each answer when it came; a file that matches none of these, an
  answer older than its age limit or one its query's schema refuses, reads as nothing saved.
  Answers are saved only for the first session a client signs in as: its connection has carried
  no other token, so every answer then is that session's. When another session follows, its
  saved answers are taken back and the file deleted, and a launch deletes a file that belongs to
  no one signed in, which finishes a sign-out the app did not live through.
- The movies iOS app saves who is signed in and what Home draws first (`movies.titles.home`, the
  libraries, the Collections row) in `saved-answers.<server>.json` in its caches folder, which
  iOS keeps out of backups and may empty. With no data-protection entitlement, the file takes
  iOS's default class, readable once the phone was unlocked after it started. A launch whose
  shared keychain names another person on the server than the app last signed in as saves and
  shows nothing and deletes the file: that person's password sign-in in the other app took the
  phone and ended this app's session (D64), which the app still holds until the core says so. A
  saved answer
  shows for a week at most, inside the 7 to 14 days an artwork ticket admits. A launch opens Home
  from it, and while it shows, Continue Watching and the billboard play without naming an
  episode, so the server picks where the person is now; the downloads engine and app events wait
  for the server's own answer. A launch whose server stays silent for 2.5 seconds opens on the
  downloads when the phone holds any, and goes back to Home if the server answers while the list
  is on screen.
- The music iOS app saves the server's setup, who is signed in, and Home's rails and Recently
  played the same way. A saved answer decides the phase only while the server may still answer:
  after 2.5 seconds without it the app opens on the downloads, or after 8 on G05, as it does over
  the splash. The downloads learn the device, and fetch, only from the server's own answer.
