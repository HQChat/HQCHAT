//! Video for sending, the same on every OS: the platform decodes the picked
//! video to raw frames, and this crate turns them upright, scales them to at
//! most 720p, keeps at most 30 a second and 60 seconds of them, encodes them
//! to AV1 with rav1e and writes a metadata-free MP4 that the receiver's
//! sandbox reads (`hqchat-media-sandbox`'s video jobs).
//!
//! Nothing here parses a file: the input is planes of pixels whose layout is
//! checked before any read.

mod encode;
pub mod frame;
pub mod mux;

pub use encode::{
    AUDIO_BITRATE_PER_CHANNEL, Encoded, Encoder, LEVEL, MAX_DURATION_US, MAX_FPS, MAX_FRAMES,
};
pub use frame::{Plane, Rotation, Source, Yuv};
pub use mux::HEAD_BYTES;

/// Why a video could not be encoded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum VideoError {
    /// A frame's planes do not hold its visible rectangle, or a frame's size
    /// differs from the first.
    #[error("corrupt frame")]
    Corrupt,
    /// A size or rotation the encoder does not take.
    #[error("unsupported")]
    Unsupported,
    /// No frame was given.
    #[error("no frames")]
    Empty,
    /// The encoder failed or produced something unusable.
    #[error("encoder failed")]
    Encoder,
    /// The file would be over the largest sent.
    #[error("too large")]
    TooLarge,
}
