//! What this crate writes, read back by what the receiver runs: the
//! sandbox's demuxer, its checks and rav1d.

use hqchat_media_sandbox::frame::Output;
use hqchat_media_sandbox::sparse::{encode as sparse, whole};
use hqchat_media_sandbox::video::{self, Pcm, VideoInfo, Want};
use hqchat_video::{Encoder, Plane, Source, VideoError, frame};

/// A `width × height` I420 frame: a gradient that moves with `n`.
fn picture(width: u32, height: u32, n: u32) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let (w, h) = (width as usize, height as usize);
    let y = (0..w * h)
        .map(|p| (((p % w) + (p / w) + n as usize * 6) % 200 + 30) as u8)
        .collect();
    let u = vec![110; (w / 2) * (h / 2)];
    let v = vec![150; (w / 2) * (h / 2)];
    (y, u, v)
}

fn source<'a>(width: u32, height: u32, planes: &'a (Vec<u8>, Vec<u8>, Vec<u8>)) -> Source<'a> {
    let w = width as usize;
    Source {
        width,
        height,
        left: 0,
        top: 0,
        y: Plane {
            bytes: &planes.0,
            row_stride: w,
            pixel_stride: 1,
        },
        u: Plane {
            bytes: &planes.1,
            row_stride: w / 2,
            pixel_stride: 1,
        },
        v: Plane {
            bytes: &planes.2,
            row_stride: w / 2,
            pixel_stride: 1,
        },
    }
}

fn encode(width: u32, height: u32, rotation: u32, times: &[u64]) -> hqchat_video::Encoded {
    let mut encoder = Encoder::new(width, height, rotation).unwrap();
    for (n, &at) in times.iter().enumerate() {
        let planes = picture(width, height, n as u32);
        encoder.push(&source(width, height, &planes), at).unwrap();
    }
    encoder.finish().unwrap()
}

fn info(mp4: &[u8]) -> VideoInfo {
    match video::probe(&whole(mp4), 1920, 1920).unwrap() {
        Output::Bytes(bytes) => VideoInfo::from_bytes(&bytes).unwrap(),
        other => panic!("probe answered {other:?}"),
    }
}

#[test]
fn the_receiver_reads_and_plays_what_is_sent() {
    let times: Vec<u64> = (0..12).map(|n| n * 33_333).collect();
    let sent = encode(96, 64, 0, &times);
    assert_eq!((sent.width, sent.height), (96, 64));
    let got = info(&sent.mp4);
    assert_eq!((got.width, got.height, got.frames), (96, 64, 12));
    assert_eq!(got.duration_us, sent.duration_us);
    let input = video::decode_input(0, 12, &whole(&sent.mp4));
    let Output::Video {
        width,
        height,
        times_us,
        pixels,
    } = video::decode(&input, 1920, 1920, 64 << 20).unwrap()
    else {
        panic!("not frames");
    };
    assert_eq!((width, height), (96, 64));
    // Times survive the 90 kHz clock to within a tick.
    for (got, sent) in times_us.iter().zip(&times) {
        assert!(got.abs_diff(*sent) <= 12, "{got} vs {sent}");
    }
    // The pictures come back close to what went in (a lossy codec at 2 Mb/s).
    for (n, frame) in pixels.chunks(96 * 64 * 4).enumerate() {
        let planes = picture(96, 64, n as u32);
        let expected = frame::to_rgba(
            &frame::convert(&source(96, 64, &planes), frame::Rotation::None, 96, 64).unwrap(),
        );
        let mse: f64 = frame
            .iter()
            .zip(&expected)
            .map(|(a, b)| (f64::from(*a) - f64::from(*b)).powi(2))
            .sum::<f64>()
            / frame.len() as f64;
        let psnr = 10.0 * (255.0f64 * 255.0 / mse.max(1e-9)).log10();
        assert!(psnr > 30.0, "frame {n}: {psnr:.1} dB");
    }
}

#[test]
fn a_turned_phone_video_is_sent_upright_and_scaled_to_720p() {
    // A 1920×1080 frame shot sideways: 720×1280 once upright.
    let sent = encode(1920, 1080, 90, &[0, 33_333]);
    assert_eq!((sent.width, sent.height), (720, 1280));
    let got = info(&sent.mp4);
    assert_eq!((got.width, got.height, got.frames), (720, 1280, 2));
}

#[test]
fn faster_sources_are_held_to_30_frames_a_second_and_60_seconds() {
    let mut encoder = Encoder::new(32, 32, 0).unwrap();
    let planes = picture(32, 32, 0);
    let mut kept = 0;
    // 120 fps for 61 seconds' worth of timestamps, checked without encoding most.
    for n in 0..(61 * 120) {
        let at = n * 8_333;
        if encoder.wants(at) {
            encoder.push(&source(32, 32, &planes), at).unwrap();
            kept += 1;
        }
    }
    assert_eq!(kept, 1800, "every fourth frame, up to a minute");
    assert!(encoder.full());
    let got = info(&encoder.finish().unwrap().mp4);
    assert_eq!(got.frames, 1800);
    assert!(got.duration_us <= 60_000_000 + 33_333);
}

#[test]
fn every_two_seconds_holds_a_keyframe_the_receiver_can_scan() {
    let times: Vec<u64> = (0..130).map(|n| n * 33_333).collect();
    let sent = encode(32, 32, 0, &times);
    let Output::Video { times_us, .. } =
        video::keyframes(&whole(&sent.mp4), 1920, 1920, 64 << 20).unwrap()
    else {
        panic!("not frames");
    };
    assert!(times_us.len() >= 3, "keyframes at {times_us:?}");
    assert!(times_us.windows(2).all(|w| w[1] - w[0] <= 2_000_000));
}

#[test]
fn frames_that_change_size_or_lie_about_their_planes_are_refused() {
    let mut encoder = Encoder::new(32, 32, 0).unwrap();
    let small = picture(16, 16, 0);
    assert_eq!(
        encoder.push(&source(16, 16, &small), 0).unwrap_err(),
        VideoError::Corrupt
    );
    let mut planes = picture(32, 32, 0);
    planes.0.truncate(100);
    assert_eq!(
        encoder.push(&source(32, 32, &planes), 0).unwrap_err(),
        VideoError::Corrupt
    );
    assert_eq!(encoder.finish().unwrap_err(), VideoError::Empty);
    assert_eq!(
        Encoder::new(32, 32, 45).err(),
        Some(VideoError::Unsupported)
    );
}

/// The raw AAC frames of an ADTS stream, and the AudioSpecificConfig its
/// headers describe.
fn adts(stream: &[u8]) -> ([u8; 2], Vec<Vec<u8>>) {
    let mut frames = Vec::new();
    let mut config = [0; 2];
    let mut at = 0;
    while at + 7 <= stream.len() {
        let h = &stream[at..at + 7];
        assert_eq!((h[0], h[1] & 0xF6), (0xFF, 0xF0), "an ADTS sync word");
        let object = (h[2] >> 6) + 1;
        let index = (h[2] >> 2) & 0x0F;
        let channels = ((h[2] & 1) << 2) | (h[3] >> 6);
        config = [
            (object << 3) | (index >> 1),
            ((index & 1) << 7) | (channels << 3),
        ];
        let len = (((h[3] & 3) as usize) << 11) | ((h[4] as usize) << 3) | ((h[5] as usize) >> 5);
        let header = if h[1] & 1 == 0 { 9 } else { 7 };
        frames.push(stream[at + header..at + len].to_vec());
        at += len;
    }
    (config, frames)
}

fn with_sound(seconds: u64) -> hqchat_video::Encoded {
    let (config, frames) = adts(include_bytes!("fixtures/tone.aac"));
    let mut encoder = Encoder::new(96, 64, 0).unwrap();
    encoder.set_audio(&config).unwrap();
    for (n, at) in (0..seconds * 30).map(|n| n * 33_333).enumerate() {
        let planes = picture(96, 64, n as u32);
        encoder.push(&source(96, 64, &planes), at).unwrap();
    }
    for (n, frame) in frames.iter().enumerate() {
        encoder
            .push_audio(frame, n as u64 * 1024 * 1_000_000 / 48_000)
            .unwrap();
    }
    encoder.finish().unwrap()
}

fn pcm(answer: Output) -> (u32, u8, u64, Vec<i16>) {
    let Output::Bytes(bytes) = answer else {
        panic!("not bytes")
    };
    let pcm = Pcm::from_bytes(&bytes).unwrap();
    let samples = pcm
        .samples
        .chunks_exact(2)
        .map(|p| i16::from_le_bytes([p[0], p[1]]))
        .collect();
    (pcm.rate, pcm.channels, pcm.start_us, samples)
}

#[test]
fn the_receiver_plays_the_sound_that_is_sent_and_where_it_is_sent() {
    let sent = with_sound(1);
    let got = info(&sent.mp4);
    assert_eq!((got.audio_rate, got.audio_channels), (48_000, 2));
    // The sound stops where the video does: every frame starting in its second.
    assert_eq!(sent.audio_frames, 47);
    let (rate, channels, start_us, samples) = pcm(video::decode_audio(
        &video::audio_input(0, 1_000_000, &whole(&sent.mp4)),
        1920,
        1920,
        64 << 20,
    )
    .unwrap());
    assert_eq!((rate, channels, start_us), (48_000, 2, 0));
    assert_eq!(samples.len(), 47 * 1024 * 2);
    // The left channel of a 440 Hz tone, past the encoder's priming.
    let left: Vec<i16> = samples
        .iter()
        .step_by(2)
        .skip(4096)
        .take(24_000)
        .copied()
        .collect();
    let crossings = left.windows(2).filter(|w| (w[0] < 0) != (w[1] < 0)).count();
    assert!(
        (420..=460).contains(&crossings),
        "{crossings} crossings in half a second"
    );
}

#[test]
fn a_sent_video_streams_from_its_head_and_the_ranges_it_names() {
    let sent = with_sound(2);
    let mp4 = &sent.mp4;
    let total = mp4.len() as u64;
    let head = &mp4[..hqchat_video::HEAD_BYTES.min(mp4.len())];
    assert_eq!(
        hqchat_video::HEAD_BYTES as u64,
        video::HEAD_BYTES,
        "sender and receiver agree"
    );
    let ranges = |want| -> Vec<(u64, u64)> {
        let input = video::ranges_input(want, &sparse(total, &[(0, head)]));
        let Output::Bytes(bytes) = video::ranges(&input, 1920, 1920).unwrap() else {
            panic!()
        };
        video::ranges_from_bytes(&bytes).unwrap()
    };
    // What the app holds: the moov alone, then the ranges a job names.
    let moov_end = mp4.windows(4).position(|w| w == b"mdat").unwrap() - 4;
    let fetch = |wanted: Vec<(u64, u64)>| -> Vec<u8> {
        let mut parts: Vec<(u64, &[u8])> = vec![(0, &mp4[..moov_end])];
        for (start, len) in wanted {
            let bytes = &mp4[start as usize..(start + len) as usize];
            match parts.last_mut() {
                Some((at, held)) if *at + held.len() as u64 == start => {
                    *held = &mp4[*at as usize..(start + len) as usize]
                }
                _ => parts.push((start, bytes)),
            }
        }
        sparse(total, &parts)
    };
    let keys = ranges(Want::Keyframes);
    let Output::Video { times_us, .. } =
        video::keyframes(&fetch(keys.clone()), 1920, 1920, 64 << 20).unwrap()
    else {
        panic!()
    };
    assert_eq!(times_us.len(), 1, "one keyframe in two seconds");
    let run = ranges(Want::Run {
        first: 40,
        count: 10,
    });
    let input = video::decode_input(40, 10, &fetch(run.clone()));
    assert!(matches!(
        video::decode(&input, 1920, 1920, 64 << 20),
        Ok(Output::Video { .. })
    ));
    let span = ranges(Want::Audio {
        from_us: 1_200_000,
        until_us: 1_500_000,
    });
    let input = video::audio_input(1_200_000, 1_500_000, &fetch(span.clone()));
    let (_, _, start_us, samples) = pcm(video::decode_audio(&input, 1920, 1920, 64 << 20).unwrap());
    assert!(start_us <= 1_200_000 && !samples.is_empty());
    // Interleaved: the second second's sound sits among its frames, so
    // a span of both needs far less than the file.
    let held: u64 = run.iter().chain(&span).map(|(_, len)| len).sum();
    assert!(held < total / 2, "{held} of {total} bytes");
}

#[test]
fn sound_hqchat_does_not_send_is_refused() {
    let mut encoder = Encoder::new(96, 64, 0).unwrap();
    assert_eq!(
        encoder.push_audio(&[1, 2, 3], 0),
        Err(VideoError::Corrupt),
        "no config yet"
    );
    assert_eq!(
        encoder.set_audio(&[0x2B, 0x10]),
        Err(VideoError::Unsupported),
        "AAC-LTP? object 5"
    );
    assert_eq!(
        encoder.set_audio(&[0x10, 0x10]),
        Err(VideoError::Unsupported),
        "96 kHz"
    );
    assert_eq!(
        encoder.set_audio(&[0x11, 0xB0]),
        Err(VideoError::Unsupported),
        "6 channels"
    );
    assert_eq!(
        encoder.set_audio(&[0x11, 0x90, 0x00]),
        Err(VideoError::Unsupported),
        "3 bytes"
    );
    encoder.set_audio(&[0x11, 0x90]).unwrap();
    assert_eq!(
        encoder.set_audio(&[0x11, 0x90]),
        Err(VideoError::Corrupt),
        "twice"
    );
    assert_eq!(encoder.push_audio(&[], 0), Err(VideoError::Corrupt));
    assert_eq!(
        encoder.push_audio(&[0; 1537], 0),
        Err(VideoError::Corrupt),
        "over 6144 bits a channel"
    );
    assert_eq!(encoder.push_audio(&[0; 1536], 0), Ok(()));
}
