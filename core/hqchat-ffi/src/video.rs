//! Sending a video: the platform exports it (H.264 and AAC in an MP4, with
//! Apple's exporter or Android's Media3) and the core says, the same on
//! every OS, how long, how large and how heavy that export may be. What the
//! export produced is then checked like a received video
//! (`MediaJob::CheckVideo`) before it is sent.

/// The longest video sent, in milliseconds.
const MAX_DURATION_MS: u32 = 60_000;

/// The short side of a sent video's picture, in pixels (720p).
const SHORT_SIDE: u32 = 720;

/// Bits a second for a sent video, picture and sound together: about
/// 19 MB a minute, under the 64 MiB a video message may be.
const BITRATE: u32 = 2_500_000;

/// Of [`BITRATE`], the sound's share.
const AUDIO_BITRATE: u32 = 128_000;

/// What a sent video may be at most.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Record)]
pub struct VideoSendLimits {
    /// The longest video, in milliseconds: a longer pick is refused, and an
    /// export keeps what comes before.
    pub max_duration_ms: u32,
    /// The short side of the picture, in pixels: a larger pick is scaled
    /// down to it, a smaller one stays as it is.
    pub short_side: u32,
    /// Bits a second, picture and sound together.
    pub bitrate: u32,
    /// Of those, the sound's bits a second.
    pub audio_bitrate: u32,
}

/// What a sent video may be at most: the app refuses a longer pick before
/// it exports anything, and gives the rest to the platform's exporter.
#[uniffi::export]
pub fn video_send_limits() -> VideoSendLimits {
    VideoSendLimits {
        max_duration_ms: MAX_DURATION_MS,
        short_side: SHORT_SIDE,
        bitrate: BITRATE,
        audio_bitrate: AUDIO_BITRATE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_minute_of_video_at_the_limits_fits_a_video_message() {
        let limits = video_send_limits();
        assert_eq!(
            limits,
            VideoSendLimits {
                max_duration_ms: 60_000,
                short_side: 720,
                bitrate: 2_500_000,
                audio_bitrate: 128_000,
            }
        );
        assert!(limits.audio_bitrate < limits.bitrate);
        // The engine's ceiling for a video message, less the sealing's overhead.
        let bytes = u64::from(limits.bitrate) * u64::from(limits.max_duration_ms) / 8_000;
        assert!(bytes < 48 * 1024 * 1024, "{bytes} bytes");
    }
}
