//! The wrapper decodes a real AV1 clip, and refuses what it does not return.

use hqchat_av1::{Av1Error, Decoder, Frame};
use mp4parse::unstable::{CheckedInteger, create_sample_table};

/// The clip's samples, in decode order, with their presentation times.
fn samples(clip: &[u8]) -> Vec<(Vec<u8>, i64)> {
    let context = mp4parse::read_mp4(&mut std::io::Cursor::new(clip)).unwrap();
    let track = &context.tracks[0];
    let table = create_sample_table(track, CheckedInteger(0)).unwrap();
    table
        .iter()
        .map(|s| {
            let start = usize::try_from(s.start_offset.0).unwrap();
            let end = usize::try_from(s.end_offset.0).unwrap();
            (clip[start..end].to_vec(), s.start_composition.0)
        })
        .collect()
}

fn decode_all(clip: &[u8], max_pixels: u32) -> Result<Vec<Frame>, Av1Error> {
    let mut decoder = Decoder::new(max_pixels)?;
    let mut frames = Vec::new();
    for (sample, at) in samples(clip) {
        frames.extend(decoder.decode(&sample, at)?);
    }
    frames.extend(decoder.finish()?);
    Ok(frames)
}

const CLIP: &[u8] = include_bytes!("../../hqchat-media-sandbox/tests/fixtures/clip.mp4");

#[test]
fn every_frame_of_a_clip_is_decoded_into_packed_planes() {
    let frames = decode_all(CLIP, 96 * 64).unwrap();
    assert_eq!(frames.len(), 10);
    for frame in &frames {
        assert_eq!((frame.width, frame.height), (96, 64));
        assert_eq!(frame.y.len(), 96 * 64);
        assert_eq!((frame.u.len(), frame.v.len()), (48 * 32, 48 * 32));
    }
    let times: Vec<i64> = frames.iter().map(|f| f.timestamp).collect();
    assert!(
        times.windows(2).all(|w| w[0] < w[1]),
        "in presentation order: {times:?}"
    );
    let first = &frames[0].y;
    assert!(
        first.iter().any(|&b| b != first[0]),
        "a picture, not a flat plane"
    );
    assert_ne!(frames[0].y, frames[9].y, "the pattern moves");
}

#[test]
fn a_frame_larger_than_the_decoder_allows_is_refused() {
    assert!(decode_all(CLIP, 64 * 64).is_err());
}

#[test]
fn a_picture_that_is_not_4_2_0_is_refused() {
    let clip = include_bytes!("../../hqchat-media-sandbox/tests/fixtures/clip444.mp4");
    assert_eq!(decode_all(clip, 96 * 64), Err(Av1Error::Unsupported));
}

#[test]
fn bytes_that_are_not_av1_are_refused() {
    let mut decoder = Decoder::new(96 * 64).unwrap();
    let result = decoder.decode(&[0xFF; 64], 0).and_then(|mut f| {
        f.extend(decoder.finish()?);
        Ok(f)
    });
    assert!(result.as_ref().map_or(true, Vec::is_empty), "{result:?}");
    assert_eq!(decoder.decode(&[], 0), Err(Av1Error::Corrupt));
}

#[test]
fn a_cut_short_sample_is_refused_or_yields_nothing() {
    let mut decoder = Decoder::new(96 * 64).unwrap();
    let (first, at) = samples(CLIP).remove(0);
    let result = decoder.decode(&first[..first.len() / 2], at);
    assert!(result.as_ref().map_or(true, Vec::is_empty), "{result:?}");
}
