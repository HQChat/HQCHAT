//! The platform's decoded frames, cropped, turned upright and scaled down to
//! what is sent, as packed 8-bit 4:2:0.

use crate::VideoError;

/// The longest side of a sent video, in pixels.
pub const LONG_SIDE: u32 = 1280;
/// The shortest side of a sent video, in pixels.
pub const SHORT_SIDE: u32 = 720;
/// The largest source frame side taken, in pixels.
pub const MAX_SOURCE_SIDE: u32 = 8192;

/// One plane of a decoded frame as the platform lays it out: a row starts
/// every `row_stride` bytes, a sample every `pixel_stride` bytes (2 when U
/// and V are interleaved).
#[derive(Debug, Clone, Copy)]
pub struct Plane<'a> {
    /// The plane's bytes, from its first row.
    pub bytes: &'a [u8],
    /// Bytes from one row to the next.
    pub row_stride: usize,
    /// Bytes from one sample to the next in a row.
    pub pixel_stride: usize,
}

/// A decoded 4:2:0 frame: its visible rectangle and its three planes.
#[derive(Debug, Clone, Copy)]
pub struct Source<'a> {
    /// Visible width, in luma samples.
    pub width: u32,
    /// Visible height, in luma samples.
    pub height: u32,
    /// Left edge of the visible rectangle in the planes.
    pub left: u32,
    /// Top edge of the visible rectangle in the planes.
    pub top: u32,
    /// Luma.
    pub y: Plane<'a>,
    /// Blue-difference chroma, at half resolution.
    pub u: Plane<'a>,
    /// Red-difference chroma, at half resolution.
    pub v: Plane<'a>,
}

/// How far the frame turns clockwise to stand upright.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rotation {
    /// Already upright.
    None,
    /// A quarter turn clockwise.
    Quarter,
    /// A half turn.
    Half,
    /// Three quarters clockwise.
    ThreeQuarters,
}

impl Rotation {
    /// The rotation for `degrees` clockwise, a multiple of 90.
    pub fn from_degrees(degrees: u32) -> Result<Self, VideoError> {
        match degrees {
            0 => Ok(Self::None),
            90 => Ok(Self::Quarter),
            180 => Ok(Self::Half),
            270 => Ok(Self::ThreeQuarters),
            _ => Err(VideoError::Unsupported),
        }
    }

    fn sideways(self) -> bool {
        matches!(self, Self::Quarter | Self::ThreeQuarters)
    }
}

/// A packed 8-bit 4:2:0 frame of even size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Yuv {
    /// Width in pixels, even.
    pub width: u32,
    /// Height in pixels, even.
    pub height: u32,
    /// `width × height` luma samples.
    pub y: Vec<u8>,
    /// `width/2 × height/2` samples.
    pub u: Vec<u8>,
    /// `width/2 × height/2` samples.
    pub v: Vec<u8>,
}

/// The sent size of a `width × height` source turned by `rotation`: upright,
/// fitted inside [`LONG_SIDE`] × [`SHORT_SIDE`] without enlarging, even.
pub fn sent_size(width: u32, height: u32, rotation: Rotation) -> Result<(u32, u32), VideoError> {
    if width < 2 || height < 2 || width > MAX_SOURCE_SIDE || height > MAX_SOURCE_SIDE {
        return Err(VideoError::Unsupported);
    }
    let (w, h) = if rotation.sideways() {
        (height, width)
    } else {
        (width, height)
    };
    let (long, short) = if w >= h {
        (LONG_SIDE, SHORT_SIDE)
    } else {
        (SHORT_SIDE, LONG_SIDE)
    };
    // The smaller of the two scales, as a fraction n/d, never above 1.
    let (n, d) = if u64::from(long).saturating_mul(u64::from(h))
        <= u64::from(short).saturating_mul(u64::from(w))
    {
        (u64::from(long), u64::from(w))
    } else {
        (u64::from(short), u64::from(h))
    };
    let (n, d) = if n >= d { (1, 1) } else { (n, d) };
    let fit = |side: u32| {
        let scaled = u64::from(side)
            .saturating_mul(n)
            .checked_div(d)
            .unwrap_or(0);
        // Even, and at least 2.
        u32::try_from(scaled & !1).unwrap_or(0).max(2)
    };
    Ok((fit(w), fit(h)))
}

/// `source` cropped, turned by `rotation` and averaged down to
/// `width × height` (from [`sent_size`]).
pub fn convert(
    source: &Source<'_>,
    rotation: Rotation,
    width: u32,
    height: u32,
) -> Result<Yuv, VideoError> {
    let chroma = |n: u32| n.div_ceil(2);
    let luma = Area {
        left: source.left,
        top: source.top,
        width: source.width,
        height: source.height,
    };
    let half = Area {
        left: source.left / 2,
        top: source.top / 2,
        width: chroma(source.width),
        height: chroma(source.height),
    };
    luma.check(&source.y)?;
    half.check(&source.u)?;
    half.check(&source.v)?;
    Ok(Yuv {
        width,
        height,
        y: resample(&source.y, luma, rotation, width, height),
        u: resample(&source.u, half, rotation, width / 2, height / 2),
        v: resample(&source.v, half, rotation, width / 2, height / 2),
    })
}

/// The visible rectangle of one plane.
#[derive(Debug, Clone, Copy)]
struct Area {
    left: u32,
    top: u32,
    width: u32,
    height: u32,
}

impl Area {
    /// Refuses a plane too short for its last visible sample, or strides
    /// that cannot hold a row.
    fn check(self, plane: &Plane<'_>) -> Result<(), VideoError> {
        let last = |start: u32, len: u32| {
            u64::from(start)
                .checked_add(u64::from(len))
                .and_then(|e| e.checked_sub(1))
        };
        let (Some(x), Some(y)) = (last(self.left, self.width), last(self.top, self.height)) else {
            return Err(VideoError::Corrupt);
        };
        let stride = |n| u64::try_from(n).ok();
        let (Some(row), Some(pixel)) = (stride(plane.row_stride), stride(plane.pixel_stride))
        else {
            return Err(VideoError::Corrupt);
        };
        let row_len = x.checked_mul(pixel).and_then(|n| n.checked_add(1));
        let end = y.checked_mul(row).and_then(|n| n.checked_add(row_len?));
        match (row_len, end) {
            (Some(row_len), Some(end))
                if pixel >= 1
                    && (y == 0 || row >= row_len)
                    && end <= stride(plane.bytes.len()).unwrap_or(0) =>
            {
                Ok(())
            }
            _ => Err(VideoError::Corrupt),
        }
    }
}

/// Averages the box of source samples behind each output sample. `area` has
/// been checked against `plane`, so every read is in bounds.
fn resample(plane: &Plane<'_>, area: Area, rotation: Rotation, width: u32, height: u32) -> Vec<u8> {
    // The upright size of the visible rectangle.
    let (uw, uh) = if rotation.sideways() {
        (area.height, area.width)
    } else {
        (area.width, area.height)
    };
    let span = |i: u32, out: u32, of: u32| {
        let at = |k: u32| {
            u64::from(k)
                .saturating_mul(u64::from(of))
                .checked_div(u64::from(out))
                .unwrap_or(0)
        };
        let start = at(i);
        let end = at(i.saturating_add(1))
            .max(start.saturating_add(1))
            .min(u64::from(of));
        (
            u32::try_from(start).unwrap_or(0),
            u32::try_from(end).unwrap_or(0),
        )
    };
    let read = |ux: u32, uy: u32| -> u64 {
        // The upright point (ux, uy) in the plane's own orientation.
        let (x, y) = match rotation {
            Rotation::None => (ux, uy),
            Rotation::Quarter => (uy, area.height.saturating_sub(1).saturating_sub(ux)),
            Rotation::Half => (
                area.width.saturating_sub(1).saturating_sub(ux),
                area.height.saturating_sub(1).saturating_sub(uy),
            ),
            Rotation::ThreeQuarters => (area.width.saturating_sub(1).saturating_sub(uy), ux),
        };
        let row = usize::try_from(area.top.saturating_add(y)).unwrap_or(usize::MAX);
        let col = usize::try_from(area.left.saturating_add(x)).unwrap_or(usize::MAX);
        let at = row
            .saturating_mul(plane.row_stride)
            .saturating_add(col.saturating_mul(plane.pixel_stride));
        u64::from(plane.bytes.get(at).copied().unwrap_or(0))
    };
    let mut out = Vec::with_capacity(
        usize::try_from(u64::from(width).saturating_mul(u64::from(height))).unwrap_or(0),
    );
    for oy in 0..height {
        let (y0, y1) = span(oy, height, uh);
        for ox in 0..width {
            let (x0, x1) = span(ox, width, uw);
            let (mut sum, mut count) = (0u64, 0u64);
            for uy in y0..y1 {
                for ux in x0..x1 {
                    sum = sum.saturating_add(read(ux, uy));
                    count = count.saturating_add(1);
                }
            }
            let mean = sum
                .saturating_add(count / 2)
                .checked_div(count)
                .unwrap_or(0);
            out.push(u8::try_from(mean).unwrap_or(u8::MAX));
        }
    }
    out
}

/// `frame` as RGBA, read as BT.709 limited range, the colours the encoder
/// declares.
pub fn to_rgba(frame: &Yuv) -> Vec<u8> {
    let w = usize::try_from(frame.width).unwrap_or(0);
    let h = usize::try_from(frame.height).unwrap_or(0);
    let mut out = Vec::with_capacity(w.saturating_mul(h).saturating_mul(4));
    let clamp = |v: i32| u8::try_from(v.clamp(0, 255)).unwrap_or(0);
    for row in 0..h {
        for col in 0..w {
            let at = row.saturating_mul(w).saturating_add(col);
            let half = (row / 2).saturating_mul(w / 2).saturating_add(col / 2);
            let y = i32::from(frame.y.get(at).copied().unwrap_or(16)).saturating_sub(16);
            let u = i32::from(frame.u.get(half).copied().unwrap_or(128)).saturating_sub(128);
            let v = i32::from(frame.v.get(half).copied().unwrap_or(128)).saturating_sub(128);
            // 8.8 fixed point: 1.164, 1.793, 0.213, 0.533, 2.112.
            let luma = y.saturating_mul(298);
            let r = luma
                .saturating_add(v.saturating_mul(459))
                .saturating_add(128)
                >> 8;
            let g = luma
                .saturating_sub(u.saturating_mul(55))
                .saturating_sub(v.saturating_mul(136))
                .saturating_add(128)
                >> 8;
            let b = luma
                .saturating_add(u.saturating_mul(541))
                .saturating_add(128)
                >> 8;
            out.extend_from_slice(&[clamp(r), clamp(g), clamp(b), 255]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn planar<'a>(y: &'a [u8], u: &'a [u8], v: &'a [u8], width: u32, height: u32) -> Source<'a> {
        let w = usize::try_from(width).unwrap();
        Source {
            width,
            height,
            left: 0,
            top: 0,
            y: Plane {
                bytes: y,
                row_stride: w,
                pixel_stride: 1,
            },
            u: Plane {
                bytes: u,
                row_stride: w / 2,
                pixel_stride: 1,
            },
            v: Plane {
                bytes: v,
                row_stride: w / 2,
                pixel_stride: 1,
            },
        }
    }

    #[test]
    fn sizes_fit_720p_upright_and_even() {
        assert_eq!(sent_size(1920, 1080, Rotation::None).unwrap(), (1280, 720));
        assert_eq!(
            sent_size(1920, 1080, Rotation::Quarter).unwrap(),
            (720, 1280)
        );
        assert_eq!(
            sent_size(3840, 2160, Rotation::ThreeQuarters).unwrap(),
            (720, 1280)
        );
        // A square goes to 720, never enlarged when small.
        assert_eq!(sent_size(2000, 2000, Rotation::None).unwrap(), (720, 720));
        assert_eq!(sent_size(321, 241, Rotation::None).unwrap(), (320, 240));
        // Wide panoramas are held by the long side.
        assert_eq!(sent_size(4000, 1000, Rotation::None).unwrap(), (1280, 320));
        assert_eq!(
            sent_size(1, 100, Rotation::None),
            Err(VideoError::Unsupported)
        );
        assert_eq!(
            sent_size(9000, 100, Rotation::None),
            Err(VideoError::Unsupported)
        );
        assert_eq!(Rotation::from_degrees(45), Err(VideoError::Unsupported));
    }

    #[test]
    fn a_quarter_turn_puts_the_bottom_left_at_the_top_left() {
        // 4×2 luma, numbered by position.
        let y = [0, 1, 2, 3, 10, 11, 12, 13];
        let c = [128, 128];
        let src = planar(&y, &c, &c, 4, 2);
        let turned = convert(&src, Rotation::Quarter, 2, 4).unwrap();
        assert_eq!(turned.y, vec![10, 0, 11, 1, 12, 2, 13, 3]);
        let back = convert(&src, Rotation::ThreeQuarters, 2, 4).unwrap();
        assert_eq!(back.y, vec![3, 13, 2, 12, 1, 11, 0, 10]);
        let half = convert(&src, Rotation::Half, 4, 2).unwrap();
        assert_eq!(half.y, vec![13, 12, 11, 10, 3, 2, 1, 0]);
    }

    #[test]
    fn scaling_down_averages_and_interleaved_chroma_is_read() {
        let y = [
            10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160,
        ];
        // NV12: U and V interleaved; the V plane starts one byte in.
        let uv = [100, 200, 110, 210, 120, 220, 130, 230];
        let src = Source {
            width: 4,
            height: 4,
            left: 0,
            top: 0,
            y: Plane {
                bytes: &y,
                row_stride: 4,
                pixel_stride: 1,
            },
            u: Plane {
                bytes: &uv,
                row_stride: 4,
                pixel_stride: 2,
            },
            v: Plane {
                bytes: &uv[1..],
                row_stride: 4,
                pixel_stride: 2,
            },
        };
        let small = convert(&src, Rotation::None, 2, 2).unwrap();
        assert_eq!(small.y, vec![35, 55, 115, 135]);
        assert_eq!(small.u, vec![115]);
        assert_eq!(small.v, vec![215]);
    }

    #[test]
    fn the_crop_rectangle_is_honoured() {
        // 4×4 planes, the visible 2×2 at (2, 2).
        let y: Vec<u8> = (0..16).collect();
        let c = [1, 2, 3, 4];
        let mut src = planar(&y, &c, &c, 4, 4);
        src.width = 2;
        src.height = 2;
        src.left = 2;
        src.top = 2;
        let out = convert(&src, Rotation::None, 2, 2).unwrap();
        assert_eq!(out.y, vec![10, 11, 14, 15]);
        assert_eq!(out.u, vec![4]);
    }

    #[test]
    fn planes_too_short_for_their_rectangle_are_refused() {
        let y = [0u8; 15];
        let c = [0u8; 4];
        assert_eq!(
            convert(&planar(&y, &c, &c, 4, 4), Rotation::None, 2, 2),
            Err(VideoError::Corrupt)
        );
        let y = [0u8; 16];
        let mut src = planar(&y, &c, &c, 4, 4);
        src.y.row_stride = 2;
        assert_eq!(
            convert(&src, Rotation::None, 2, 2),
            Err(VideoError::Corrupt)
        );
        src.y.row_stride = 4;
        src.u.pixel_stride = 0;
        assert_eq!(
            convert(&src, Rotation::None, 2, 2),
            Err(VideoError::Corrupt)
        );
    }

    #[test]
    fn bt709_limited_white_and_black() {
        let frame = Yuv {
            width: 2,
            height: 2,
            y: vec![16, 235, 16, 235],
            u: vec![128],
            v: vec![128],
        };
        let rgba = to_rgba(&frame);
        assert_eq!(&rgba[0..8], &[0, 0, 0, 255, 255, 255, 255, 255]);
    }
}
