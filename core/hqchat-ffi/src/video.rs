//! Sending a video: the app decodes the picked file with the platform's own
//! decoder and hands each frame here; the core turns it upright, scales it,
//! encodes AV1 and writes the MP4, the same on every OS.

use std::sync::Mutex;

use hqchat_video::{Encoder, Plane, Source, VideoError};

use crate::media::MediaError;

/// One plane of a decoded frame as the platform lays it out.
#[derive(Debug, Clone, uniffi::Record)]
pub struct SourcePlane {
    /// The plane's bytes, from its first row.
    pub bytes: Vec<u8>,
    /// Bytes from one row to the next.
    pub row_stride: u32,
    /// Bytes from one sample to the next in a row (2 when U and V are
    /// interleaved).
    pub pixel_stride: u32,
}

/// A decoded 4:2:0 frame and when it shows.
#[derive(Debug, Clone, uniffi::Record)]
pub struct SourceFrame {
    /// Visible width, in luma samples: the size the encoder was made for.
    pub width: u32,
    /// Visible height, in luma samples.
    pub height: u32,
    /// Left edge of the visible rectangle in the planes.
    pub left: u32,
    /// Top edge of the visible rectangle in the planes.
    pub top: u32,
    /// Luma.
    pub y: SourcePlane,
    /// Blue-difference chroma, at half resolution.
    pub u: SourcePlane,
    /// Red-difference chroma, at half resolution.
    pub v: SourcePlane,
    /// When the frame shows, in microseconds.
    pub at_us: u64,
}

/// A finished video, ready to send.
#[derive(Debug, Clone, uniffi::Record)]
pub struct EncodedVideo {
    /// The MP4.
    pub mp4: Vec<u8>,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// Length in milliseconds.
    pub duration_ms: u32,
    /// The first frame as RGBA8, `width × height`, for the preview.
    pub poster: Vec<u8>,
}

/// What a sent video may be at most.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct VideoSendLimits {
    /// The longest video, in milliseconds.
    pub max_duration_ms: u32,
    /// Most frames a second.
    pub max_fps: u32,
    /// The bitrate to ask the platform's AAC-LC encoder for, per channel.
    pub audio_bitrate_per_channel: u32,
}

/// What a sent video may be at most: the app refuses a longer pick before
/// decoding it.
#[uniffi::export]
pub fn video_send_limits() -> VideoSendLimits {
    VideoSendLimits {
        max_duration_ms: u32::try_from(hqchat_video::MAX_DURATION_US / 1000).unwrap_or(u32::MAX),
        max_fps: u32::try_from(hqchat_video::MAX_FPS).unwrap_or(u32::MAX),
        audio_bitrate_per_channel: hqchat_video::AUDIO_BITRATE_PER_CHANNEL,
    }
}

/// An encode in progress. Frames go in one at a time, in order; `finish`
/// returns the MP4 and ends it.
#[derive(uniffi::Object)]
pub struct VideoEncoder {
    encoder: Mutex<Option<Encoder>>,
}

#[uniffi::export]
impl VideoEncoder {
    /// An encoder for frames of `width × height` that turn `rotation`
    /// degrees clockwise to stand upright (0, 90, 180 or 270).
    #[uniffi::constructor]
    pub fn new(width: u32, height: u32, rotation: u32) -> Result<Self, MediaError> {
        Ok(Self {
            encoder: Mutex::new(Some(Encoder::new(width, height, rotation).map_err(error)?)),
        })
    }

    /// Whether a frame at `at_us` would be kept; skip copying it if not.
    pub fn wants(&self, at_us: u64) -> bool {
        self.encoder
            .lock()
            .ok()
            .and_then(|e| e.as_ref().map(|e| e.wants(at_us)))
            .unwrap_or(false)
    }

    /// Whether the video is as long as a sent video can be.
    pub fn full(&self) -> bool {
        self.encoder
            .lock()
            .ok()
            .and_then(|e| e.as_ref().map(Encoder::full))
            .unwrap_or(true)
    }

    /// Encodes `frame`, unless it would be dropped.
    pub fn push(&self, frame: SourceFrame) -> Result<(), MediaError> {
        let mut guard = self.encoder.lock().map_err(|_| MediaError::Corrupt)?;
        let encoder = guard.as_mut().ok_or(MediaError::Corrupt)?;
        let plane = |p: &SourcePlane| -> Result<(usize, usize), MediaError> {
            let n = |v: u32| usize::try_from(v).map_err(|_| MediaError::Corrupt);
            Ok((n(p.row_stride)?, n(p.pixel_stride)?))
        };
        let ((yr, yp), (ur, up), (vr, vp)) = (plane(&frame.y)?, plane(&frame.u)?, plane(&frame.v)?);
        let source = Source {
            width: frame.width,
            height: frame.height,
            left: frame.left,
            top: frame.top,
            y: Plane {
                bytes: &frame.y.bytes,
                row_stride: yr,
                pixel_stride: yp,
            },
            u: Plane {
                bytes: &frame.u.bytes,
                row_stride: ur,
                pixel_stride: up,
            },
            v: Plane {
                bytes: &frame.v.bytes,
                row_stride: vr,
                pixel_stride: vp,
            },
        };
        encoder.push(&source, frame.at_us).map_err(error)
    }

    /// Gives the video sound: the platform AAC-LC encoder's two-byte
    /// AudioSpecificConfig (mono or stereo, 8 to 48 kHz).
    pub fn set_audio(&self, config: Vec<u8>) -> Result<(), MediaError> {
        let mut guard = self.encoder.lock().map_err(|_| MediaError::Corrupt)?;
        guard
            .as_mut()
            .ok_or(MediaError::Corrupt)?
            .set_audio(&config)
            .map_err(error)
    }

    /// Adds the next AAC frame, which the platform's encoder put at `at_us`.
    pub fn push_audio(&self, frame: Vec<u8>, at_us: u64) -> Result<(), MediaError> {
        let mut guard = self.encoder.lock().map_err(|_| MediaError::Corrupt)?;
        guard
            .as_mut()
            .ok_or(MediaError::Corrupt)?
            .push_audio(&frame, at_us)
            .map_err(error)
    }

    /// The MP4 of every frame kept, and the first frame for the preview.
    pub fn finish(&self) -> Result<EncodedVideo, MediaError> {
        let encoder = self
            .encoder
            .lock()
            .map_err(|_| MediaError::Corrupt)?
            .take()
            .ok_or(MediaError::Corrupt)?;
        let done = encoder.finish().map_err(error)?;
        Ok(EncodedVideo {
            poster: hqchat_video::frame::to_rgba(&done.poster),
            mp4: done.mp4,
            width: done.width,
            height: done.height,
            duration_ms: u32::try_from(done.duration_us / 1000).unwrap_or(u32::MAX),
        })
    }
}

fn error(e: VideoError) -> MediaError {
    match e {
        VideoError::Corrupt | VideoError::Empty => MediaError::Corrupt,
        VideoError::Unsupported | VideoError::Encoder => MediaError::Unsupported,
        VideoError::TooLarge => MediaError::TooLarge,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(width: u32, height: u32, at_us: u64) -> SourceFrame {
        let plane = |w: u32, h: u32, value: u8| SourcePlane {
            bytes: vec![value; (w * h) as usize],
            row_stride: w,
            pixel_stride: 1,
        };
        SourceFrame {
            width,
            height,
            left: 0,
            top: 0,
            y: plane(width, height, 90),
            u: plane(width / 2, height / 2, 120),
            v: plane(width / 2, height / 2, 140),
            at_us,
        }
    }

    #[test]
    fn frames_in_give_an_mp4_the_receiver_probes() {
        let encoder = VideoEncoder::new(48, 32, 0).unwrap();
        for n in 0..6u64 {
            assert!(encoder.wants(n * 33_333));
            encoder.push(frame(48, 32, n * 33_333)).unwrap();
        }
        assert!(
            !encoder.wants(5 * 33_333 + 1_000),
            "too soon after the last"
        );
        let done = encoder.finish().unwrap();
        assert_eq!((done.width, done.height, done.duration_ms), (48, 32, 200));
        assert_eq!(done.poster.len(), 48 * 32 * 4);
        let file = hqchat_media_sandbox::sparse::whole(&done.mp4);
        let probed = hqchat_media_sandbox::video::probe(&file, 1920, 1920).unwrap();
        let hqchat_media_sandbox::frame::Output::Bytes(bytes) = probed else {
            panic!("not a probe answer")
        };
        let info = crate::media::media_video_info(bytes).unwrap();
        assert_eq!((info.width, info.height, info.frames), (48, 32, 6));
        // Finished once: nothing more goes in.
        assert!(encoder.push(frame(48, 32, 300_000)).is_err());
        assert!(encoder.finish().is_err());
        assert_eq!(
            video_send_limits(),
            VideoSendLimits {
                max_duration_ms: 60_000,
                max_fps: 30,
                audio_bitrate_per_channel: 48_000,
            }
        );
    }

    #[test]
    fn sound_goes_in_beside_the_frames() {
        let encoder = VideoEncoder::new(48, 32, 0).unwrap();
        assert_eq!(
            encoder.push_audio(vec![1], 0),
            Err(MediaError::Corrupt),
            "no config yet"
        );
        assert_eq!(
            encoder.set_audio(vec![0x10, 0x10]),
            Err(MediaError::Unsupported),
            "96 kHz"
        );
        encoder.set_audio(vec![0x11, 0x90]).unwrap();
        encoder.push_audio(vec![0x21; 10], 0).unwrap();
    }

    #[test]
    fn bad_frames_and_rotations_are_refused() {
        assert!(matches!(
            VideoEncoder::new(48, 32, 45),
            Err(MediaError::Unsupported)
        ));
        let encoder = VideoEncoder::new(48, 32, 90).unwrap();
        let mut short = frame(48, 32, 0);
        short.y.bytes.truncate(10);
        assert!(matches!(encoder.push(short), Err(MediaError::Corrupt)));
        assert!(
            matches!(encoder.finish(), Err(MediaError::Corrupt)),
            "no frame was kept"
        );
    }
}
