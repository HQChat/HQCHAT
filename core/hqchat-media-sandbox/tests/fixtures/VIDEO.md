Test clips, generated with ffmpeg 8.1.2 and libaom from its `testsrc2` pattern
(no recorded content), 96×64, 10 frames at 10 fps, no metadata:

- `clip.mp4`: 8-bit 4:2:0, a keyframe every 5 frames, `moov` first.
  `ffmpeg -f lavfi -i testsrc2=size=96x64:rate=10 -t 1 -c:v libaom-av1 -cpu-used 8 -g 5 -pix_fmt yuv420p -an -movflags +faststart -map_metadata -1 -fflags +bitexact -flags:v +bitexact clip.mp4`
- `clip444.mp4`: the same pattern at 4:4:4, which the decoder refuses.
- `clip-sound.mp4`: `clip.mp4` with a 440 Hz tone, AAC-LC mono at 48 kHz
  (48 frames), for the sound jobs.
  `ffmpeg -f lavfi -i testsrc2=size=96x64:rate=10 -f lavfi -i sine=frequency=440:sample_rate=48000 -t 1 -c:v libaom-av1 -cpu-used 8 -g 5 -pix_fmt yuv420p -c:a aac -b:a 48k -ac 1 -movflags +faststart -map_metadata -1 -fflags +bitexact -flags:v +bitexact -flags:a +bitexact clip-sound.mp4`
