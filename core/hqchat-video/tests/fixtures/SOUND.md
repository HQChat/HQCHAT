`tone.aac`: a 440 Hz tone, 2 s of AAC-LC stereo at 48 kHz in ADTS, as a
phone's AAC encoder would hand frames over, generated with ffmpeg 8.1.2 (no
recorded content):

`ffmpeg -f lavfi -i sine=frequency=440:sample_rate=48000 -t 2 -ac 2 -c:a aac -b:a 96k -fflags +bitexact -flags:a +bitexact -f adts tone.aac`
