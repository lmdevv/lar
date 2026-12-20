# AirPlay subtitles in Lar Movies

[PR #498](https://github.com/lmdevv/lar/pull/498) · [Player at b2d0fcd](https://github.com/lmdevv/lar/tree/b2d0fcda199b4579121d3356d8c7e91611882ba5/apps/mobile/movies/src/components/player)

The iPhone 17 simulator running iOS 27 played a generated clip from an isolated Lar media server. A test harness used the app’s playback controller and Audio & Subtitles panel, reported an active AirPlay route and omitted the local subtitle overlay. AVPlayer rendered the stream on the simulator. These recordings do not verify a physical TV.

| [Native WebVTT and manual burn-in](native-to-manual.mp4) | [Automatic burn-in](automatic.mp4) |
| --- | --- |
| Select English. AVPlayer shows the cue. Reopen the panel and choose **Burn into video** to switch to the server-rendered version. | The harness gave AVPlayer the video playlist without the WebVTT rendition. Selecting English triggered server burn-in without a second tap. |
| ![The native track offers Burn into video](native-panel.png) | ![The panel reports fixed subtitle appearance](auto-panel.png) |
| ![AVPlayer shows the English cue](native.png) | ![The encoded stream shows the same cue at the same timecode](automatic.png) |

## What the server sent

These frames come directly from the HLS video streams about four seconds into the clip. The native stream carries the [English cues](captions.vtt) separately. The fallback stream contains the text in the video pixels.

| Native video without the WebVTT layer | FFmpeg burn-in |
| --- | --- |
| ![Color bars and timecode](source.png) | ![Color bars, timecode and the first English caption](server-burn.png) |
