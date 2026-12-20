//! What this crate writes, read back by what the receiver runs: the
//! sandbox's demuxer, its checks and rav1d.

use hqchat_media_sandbox::frame::Output;
use hqchat_media_sandbox::video::{self, VideoInfo};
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
    match video::probe(mp4, 1920, 1920).unwrap() {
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
    let input = video::decode_input(0, 12, &sent.mp4);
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
    let Output::Video { times_us, .. } = video::keyframes(&sent.mp4, 1920, 1920, 64 << 20).unwrap()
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
