Test videos for the device tests, generated with ffmpeg 8.1.2 from its test
patterns (no recorded content):

- `sideways-h264.mp4`: 320×240 H.264 at 60 fps for 1 s, flagged as shot
  sideways (display rotation 90).
- `talking-h264.mp4`: 160×120 H.264 at 30 fps for 2 s, with a 440 Hz tone in
  stereo AAC at 44.1 kHz.
  `ffmpeg -f lavfi -i testsrc2=size=160x120:rate=30 -f lavfi -i "sine=frequency=440:sample_rate=44100" -t 2 -map 0:v -map 1:a -c:v libx264 -preset veryfast -pix_fmt yuv420p -c:a aac -ac 2 -b:a 64k -movflags +faststart -map_metadata -1 -fflags +bitexact -flags:v +bitexact -flags:a +bitexact talking-h264.mp4`
- `tagged-h264.mp4`: 1280×960 H.264 at 30 fps for 1 s, with a 440 Hz tone
  in 5.1 AAC at 44.1 kHz, a place and a title: what an export must not
  let out.
  `ffmpeg -f lavfi -i testsrc2=size=1280x960:rate=30 -f lavfi -i "sine=frequency=440:sample_rate=44100" -t 1 -map 0:v -map 1:a -c:v libx264 -preset veryfast -crf 34 -pix_fmt yuv420p -c:a aac -ac 6 -b:a 96k -movflags +faststart -map_metadata -1 -metadata location="+48.8566+002.3522/" -metadata title="hqchat test clip" -fflags +bitexact -flags:v +bitexact -flags:a +bitexact tagged-h264.mp4`
