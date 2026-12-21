//! rav1e behind a small API: frames in with their times, and the platform's
//! AAC-LC frames for the sound, the MP4 out.

use rav1e::prelude::{
    ChromaSampling, ColorDescription, ColorPrimaries, Config, Context, EncoderConfig,
    EncoderStatus, FrameType, MatrixCoefficients, PixelRange, Rational, SpeedSettings,
    TransferCharacteristics,
};

use crate::VideoError;
use crate::frame::{self, Rotation, Source, Yuv};
use crate::mux::{self, AAC_FRAME, Sample, Sound, TIMESCALE, Video};

/// Most frames a second kept; faster sources lose the frames in between.
pub const MAX_FPS: u64 = 30;
/// The longest video sent, in microseconds.
pub const MAX_DURATION_US: u64 = 60_000_000;
/// Most frames sent: a minute at the highest rate.
pub const MAX_FRAMES: usize = 1800;
/// AV1 level 3.1: 720p at 30 frames a second. The receiver takes up to 4.1.
pub const LEVEL: u8 = 5;

/// The shortest gap kept between two frames: a 30 fps source's frames may
/// arrive a little early and are still all kept.
const MIN_GAP_US: u64 = 1_000_000 / MAX_FPS - 1_000;
/// About 15 MB a minute, the design's figure for 720p.
const BITRATE: i32 = 2_000_000;
/// A keyframe at least every 2 seconds: what the receiver scans for safety
/// and seeks from.
const KEYFRAME_EVERY: u64 = 2 * MAX_FPS;
/// Tiles let rav1e use more than one core on a frame.
const TILES: usize = 4;
/// The fastest preset: phones encode in software.
const SPEED: u8 = 10;
/// A bound on the packets one call drains, against an encoder that never
/// says it is done.
const MAX_ROUNDS: usize = 4096;

/// The bitrate the platform's AAC encoder is asked for, per channel: 96 kb/s
/// in stereo.
pub const AUDIO_BITRATE_PER_CHANNEL: u32 = 48_000;
/// The largest AAC frame a channel may have: 6144 bits.
const MAX_AAC_FRAME_PER_CHANNEL: usize = 768;
/// AAC's sampling-frequency indices: the rate at each.
const AAC_RATES: [u32; 13] = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
    7_350,
];
/// The indices sent: 48 kHz down to 8 kHz, what the receiver plays.
const SENT_RATES: core::ops::RangeInclusive<u8> = 3..=11;

/// The sound so far.
struct Audio {
    rate: u32,
    channels: u8,
    config: [u8; 2],
    frames: Vec<Vec<u8>>,
}

/// An encode in progress.
pub struct Encoder {
    context: Context<u8>,
    rotation: Rotation,
    source: (u32, u32),
    width: u32,
    height: u32,
    /// Time of each frame sent, from the first, in microseconds.
    times: Vec<u64>,
    first: Option<u64>,
    samples: Vec<(Vec<u8>, bool, u64)>,
    poster: Option<Yuv>,
    audio: Option<Audio>,
}

/// A finished video.
#[derive(Debug, Clone)]
pub struct Encoded {
    /// The MP4.
    pub mp4: Vec<u8>,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// From the first frame to the end of the last, in microseconds.
    pub duration_us: u64,
    /// The first frame, for the preview.
    pub poster: Yuv,
    /// AAC frames in the file: none for a silent video.
    pub audio_frames: usize,
}

impl Encoder {
    /// An encoder for frames of `width × height` that turn `rotation`
    /// degrees clockwise to stand upright.
    pub fn new(width: u32, height: u32, rotation: u32) -> Result<Self, VideoError> {
        let rotation = Rotation::from_degrees(rotation)?;
        let (w, h) = frame::sent_size(width, height, rotation)?;
        let size = |n: u32| usize::try_from(n).map_err(|_| VideoError::Unsupported);
        let bt709 = ColorDescription {
            color_primaries: ColorPrimaries::BT709,
            transfer_characteristics: TransferCharacteristics::BT709,
            matrix_coefficients: MatrixCoefficients::BT709,
        };
        let config = EncoderConfig {
            width: size(w)?,
            height: size(h)?,
            time_base: Rational::new(1, MAX_FPS),
            bit_depth: 8,
            chroma_sampling: ChromaSampling::Cs420,
            pixel_range: PixelRange::Limited,
            color_description: Some(bt709),
            level_idx: Some(LEVEL),
            // No frame reordering: one temporal unit per frame, in order.
            low_latency: true,
            max_key_frame_interval: KEYFRAME_EVERY,
            bitrate: BITRATE,
            tiles: TILES,
            speed_settings: SpeedSettings::from_preset(SPEED),
            ..Default::default()
        };
        let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(TILES));
        let context = Config::new()
            .with_encoder_config(config)
            .with_threads(threads)
            .new_context()
            .map_err(|_| VideoError::Encoder)?;
        Ok(Self {
            context,
            rotation,
            source: (width, height),
            width: w,
            height: h,
            times: Vec::new(),
            first: None,
            samples: Vec::new(),
            poster: None,
            audio: None,
        })
    }

    /// The size frames are sent at.
    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// Whether a frame at `at_us` would be kept: not too soon after the last
    /// one kept, nor past the longest video. Lets the platform skip copying
    /// frames that would be dropped.
    pub fn wants(&self, at_us: u64) -> bool {
        match (self.first, self.times.last()) {
            (Some(first), Some(&last)) => {
                let since = at_us.saturating_sub(first);
                at_us >= first
                    && since >= last.saturating_add(MIN_GAP_US)
                    && since < MAX_DURATION_US
                    && self.times.len() < MAX_FRAMES
            }
            _ => true,
        }
    }

    /// Whether the video is as long as it can be: no later frame is kept.
    pub fn full(&self) -> bool {
        self.times.len() >= MAX_FRAMES
            || self
                .times
                .last()
                .is_some_and(|&last| last.saturating_add(MIN_GAP_US) >= MAX_DURATION_US)
    }

    /// Encodes `source`, shown at `at_us`, unless [`wants`](Self::wants)
    /// says to drop it.
    pub fn push(&mut self, source: &Source<'_>, at_us: u64) -> Result<(), VideoError> {
        if !self.wants(at_us) {
            return Ok(());
        }
        if (source.width, source.height) != self.source {
            return Err(VideoError::Corrupt);
        }
        let yuv = frame::convert(source, self.rotation, self.width, self.height)?;
        let mut picture = self.context.new_frame();
        let full = usize::try_from(self.width).map_err(|_| VideoError::Unsupported)?;
        for (i, (plane, stride)) in [(&yuv.y, full), (&yuv.u, full / 2), (&yuv.v, full / 2)]
            .into_iter()
            .enumerate()
        {
            picture
                .planes
                .get_mut(i)
                .ok_or(VideoError::Encoder)?
                .copy_from_raw_u8(plane, stride, 1);
        }
        self.context
            .send_frame(picture)
            .map_err(|_| VideoError::Encoder)?;
        let first = *self.first.get_or_insert(at_us);
        self.times.push(at_us.saturating_sub(first));
        if self.poster.is_none() {
            self.poster = Some(yuv);
        }
        self.drain()
    }

    /// Gives the video sound: `config` is the platform AAC encoder's
    /// two-byte AudioSpecificConfig. Only AAC-LC, mono or stereo, at 8 to
    /// 48 kHz; the file carries a config written afresh from those fields,
    /// not the platform's bytes.
    pub fn set_audio(&mut self, config: &[u8]) -> Result<(), VideoError> {
        if self.audio.is_some() {
            return Err(VideoError::Corrupt);
        }
        let &[a, b] = config else {
            return Err(VideoError::Unsupported);
        };
        let object = a >> 3;
        let index = ((a & 0x07) << 1) | (b >> 7);
        let channels = (b >> 3) & 0x0F;
        let lc = object == 2 && b & 0x07 == 0;
        if !lc || !SENT_RATES.contains(&index) || !(1..=2).contains(&channels) {
            return Err(VideoError::Unsupported);
        }
        let rate = *AAC_RATES
            .get(usize::from(index))
            .ok_or(VideoError::Unsupported)?;
        self.audio = Some(Audio {
            rate,
            channels,
            config: [
                (2 << 3) | (index >> 1),
                ((index & 1) << 7) | (channels << 3),
            ],
            frames: Vec::new(),
        });
        Ok(())
    }

    /// Adds the next AAC frame, which the platform's encoder put at `at_us`.
    /// Frames play one after the other from the video's start; those past
    /// the longest video are dropped, and [`finish`](Self::finish) cuts the
    /// sound where the video ends.
    pub fn push_audio(&mut self, frame: &[u8], at_us: u64) -> Result<(), VideoError> {
        let start = self.first.unwrap_or(0);
        let audio = self.audio.as_mut().ok_or(VideoError::Corrupt)?;
        let largest = MAX_AAC_FRAME_PER_CHANNEL.saturating_mul(usize::from(audio.channels));
        if frame.is_empty() || frame.len() > largest {
            return Err(VideoError::Corrupt);
        }
        let most = audio_frames_in(audio.rate, MAX_DURATION_US);
        if at_us.saturating_sub(start) >= MAX_DURATION_US || audio.frames.len() >= most {
            return Ok(());
        }
        audio.frames.push(frame.to_vec());
        Ok(())
    }

    /// The MP4 of every frame pushed.
    pub fn finish(mut self) -> Result<Encoded, VideoError> {
        let poster = self.poster.take().ok_or(VideoError::Empty)?;
        self.context.flush();
        self.drain()?;
        if self.samples.len() != self.times.len() {
            return Err(VideoError::Encoder);
        }
        // Each frame shows until the next; the last for a usual gap.
        let ticks = |us: u64| {
            us.saturating_mul(u64::from(TIMESCALE))
                .saturating_add(500_000)
                / 1_000_000
        };
        let last_gap = match self.times.as_slice() {
            [.., a, b] => b.saturating_sub(*a),
            _ => 1_000_000 / MAX_FPS,
        };
        let end = self
            .times
            .last()
            .copied()
            .unwrap_or(0)
            .saturating_add(last_gap);
        let mut samples = Vec::with_capacity(self.samples.len());
        for (i, (data, key, frameno)) in self.samples.into_iter().enumerate() {
            let index = usize::try_from(frameno).map_err(|_| VideoError::Encoder)?;
            if index != i {
                return Err(VideoError::Encoder);
            }
            let at = self.times.get(index).copied().ok_or(VideoError::Encoder)?;
            let next = self
                .times
                .get(index.saturating_add(1))
                .copied()
                .unwrap_or(end);
            let duration = ticks(next).saturating_sub(ticks(at));
            samples.push(Sample {
                data,
                key,
                duration: u32::try_from(duration).map_err(|_| VideoError::Encoder)?,
            });
        }
        let config = self.context.container_sequence_header();
        // The length as the receiver reads it, through the track's clock.
        let duration_us = ticks(end)
            .saturating_mul(1_000_000)
            .checked_div(u64::from(TIMESCALE))
            .unwrap_or(0);
        // The sound ends with the video: every frame that starts before it.
        if let Some(audio) = self.audio.as_mut() {
            audio
                .frames
                .truncate(audio_frames_in(audio.rate, duration_us));
        }
        let video = Video {
            width: self.width,
            height: self.height,
            level: LEVEL,
            config: &config,
            samples: &samples,
        };
        let sound = self
            .audio
            .as_ref()
            .filter(|a| !a.frames.is_empty())
            .map(|a| Sound {
                rate: a.rate,
                channels: a.channels,
                config: a.config,
                frames: &a.frames,
            });
        let audio_frames = sound.map_or(0, |s| s.frames.len());
        let mp4 = mux::write(&video, sound.as_ref())?;
        Ok(Encoded {
            mp4,
            width: self.width,
            height: self.height,
            duration_us,
            poster,
            audio_frames,
        })
    }

    fn drain(&mut self) -> Result<(), VideoError> {
        for _ in 0..MAX_ROUNDS {
            match self.context.receive_packet() {
                Ok(packet) => self.samples.push((
                    packet.data,
                    packet.frame_type == FrameType::KEY,
                    packet.input_frameno,
                )),
                Err(EncoderStatus::Encoded) => {}
                Err(EncoderStatus::NeedMoreData | EncoderStatus::LimitReached) => return Ok(()),
                Err(_) => return Err(VideoError::Encoder),
            }
        }
        Err(VideoError::Encoder)
    }
}

/// How many AAC frames at `rate` start within `us` microseconds.
fn audio_frames_in(rate: u32, us: u64) -> usize {
    let pcm = us.saturating_mul(u64::from(rate)).div_ceil(1_000_000);
    usize::try_from(pcm.div_ceil(u64::from(AAC_FRAME))).unwrap_or(usize::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_that_start_within_a_span_are_counted() {
        assert_eq!(audio_frames_in(48_000, 1_000_000), 47);
        assert_eq!(audio_frames_in(8_000, 1_024_000 / 8), 1);
        assert_eq!(audio_frames_in(8_000, 1_024_000 / 8 + 1), 2);
        assert_eq!(audio_frames_in(48_000, 0), 0);
    }
}
