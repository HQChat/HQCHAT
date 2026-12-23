Test clips for the structure check (`src/playable.rs`), generated with ffmpeg
from its `testsrc2` pattern (no recorded content), 96×64, 10 frames at 10 fps,
a keyframe every 5 frames, no metadata.

H.264, with ffmpeg 7.1.1 and libx264, B-frames, and a 440 Hz tone (AAC-LC
mono, 48 kHz).
The common part of each command:
`ffmpeg -f lavfi -i testsrc2=size=96x64:rate=10 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 1 -c:v libx264 -g 5 -c:a aac -b:a 48k -ac 1 -map_metadata -1 -fflags +bitexact -flags:v +bitexact -flags:a +bitexact`

- `h264.mp4`: High profile, 4:2:0, `moov` first.
  `… -profile:v high -pix_fmt yuv420p -movflags +faststart h264.mp4`
- `h264-moov-last.mp4`: the same with the `moov` after the media, as
  Android's muxer writes it.
  `… -profile:v high -pix_fmt yuv420p h264-moov-last.mp4`
- `h264-444.mp4`: High 4:4:4 profile, which the check refuses.
  `… -profile:v high444 -pix_fmt yuv444p -movflags +faststart h264-444.mp4`
- `h264-text-track.mp4`: `h264.mp4` with a subtitle track, which the check
  refuses. Add `-i one-line.srt -map 0:v -map 1:a -map 2:s -c:s mov_text`.

AV1, with ffmpeg 8.1.2 and libaom, silent:

- `av1.mp4`: 8-bit 4:2:0, `moov` first.
  `ffmpeg -f lavfi -i testsrc2=size=96x64:rate=10 -t 1 -c:v libaom-av1 -cpu-used 8 -g 5 -pix_fmt yuv420p -an -movflags +faststart -map_metadata -1 -fflags +bitexact -flags:v +bitexact av1.mp4`
- `av1-444.mp4`: the same at 4:4:4 (`-pix_fmt yuv444p`), which the check
  refuses.

ffmpeg writes its own name in a `udta` box in the `moov` whatever the flags,
and the check refuses a metadata box. In every clip of this list that box's
name was then overwritten with `free`, which makes it padding and moves
nothing: four bytes, at the box's offset plus 4.
