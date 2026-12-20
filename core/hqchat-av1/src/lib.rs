//! A safe API over [rav1d], the Rust port of dav1d, for the media sandbox.
//!
//! rav1d's public API is dav1d's C ABI, so calling it needs `unsafe`. This
//! crate is the only place that does: every call is wrapped here, each
//! `unsafe` block holds one operation and says why it is sound, and nothing
//! that rav1d owns outlives the call that produced it. A decoded picture is
//! copied into owned planes and released before [`Decoder::decode`] returns.
//!
//! The decoder runs on the caller's thread (one thread, one frame of delay),
//! without rav1d's logger, and refuses frames over the size it was opened
//! with. Only 8-bit 4:2:0 pictures are returned: anything else is
//! [`Av1Error::Unsupported`]. rav1d is built without its assembly.

use std::ffi::c_int;
use std::mem::MaybeUninit;
use std::ptr::NonNull;

use rav1d::Dav1dResult;
use rav1d::include::dav1d::data::Dav1dData;
use rav1d::include::dav1d::dav1d::{Dav1dContext, Dav1dSettings};
use rav1d::include::dav1d::headers::DAV1D_PIXEL_LAYOUT_I420;
use rav1d::include::dav1d::picture::Dav1dPicture;
use rav1d::src::lib::{
    dav1d_close, dav1d_data_create, dav1d_data_unref, dav1d_default_settings, dav1d_get_picture,
    dav1d_open, dav1d_picture_unref, dav1d_send_data,
};
use thiserror::Error;

/// dav1d's "try again": the decoder wants its pictures read, or more data.
/// dav1d returns errors as negated errno values, which differ between
/// platforms (11 on Linux and Android, 35 on macOS).
const EAGAIN: c_int = -libc::EAGAIN;

/// How many send-and-drain rounds one sample may take before the decoder is
/// taken to be stuck. A sample needs one round, or two when a picture was
/// waiting; the rest is margin.
const MAX_ROUNDS: u32 = 64;

/// Why a sample could not be decoded.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Error)]
#[non_exhaustive]
pub enum Av1Error {
    /// A stream or picture format this decoder does not return: not 8-bit
    /// 4:2:0, or a layout it does not expect.
    #[error("the AV1 stream is not 8-bit 4:2:0")]
    Unsupported,
    /// The stream is damaged, or the decoder refused it.
    #[error("the AV1 stream is damaged")]
    Corrupt,
    /// A frame larger than the decoder was opened for, or a sample too
    /// large to hand over.
    #[error("the AV1 frame is too large")]
    TooLarge,
    /// The decoder could not allocate.
    #[error("the AV1 decoder ran out of memory")]
    OutOfMemory,
}

/// One decoded picture: 8-bit 4:2:0, planes packed with no padding.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Frame {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// `width × height` luma bytes, row by row.
    pub y: Vec<u8>,
    /// `⌈width/2⌉ × ⌈height/2⌉` blue-difference bytes.
    pub u: Vec<u8>,
    /// `⌈width/2⌉ × ⌈height/2⌉` red-difference bytes.
    pub v: Vec<u8>,
    /// The timestamp given with the sample the picture came from.
    pub timestamp: i64,
}

/// An AV1 decoder.
pub struct Decoder {
    context: Dav1dContext,
}

impl Decoder {
    /// Opens a decoder that refuses frames of more than `max_pixels`
    /// pixels.
    pub fn new(max_pixels: u32) -> Result<Self, Av1Error> {
        let mut settings = MaybeUninit::<Dav1dSettings>::uninit();
        // SAFETY: the pointer is to a live, writable `Dav1dSettings`, which
        // `dav1d_default_settings` fills completely.
        unsafe { dav1d_default_settings(NonNull::from(&mut settings).cast()) };
        // SAFETY: every field was written by `dav1d_default_settings`.
        let mut settings = unsafe { settings.assume_init() };
        settings.n_threads = 1;
        settings.max_frame_delay = 1;
        settings.frame_size_limit = max_pixels;
        // No logger: rav1d's default writes to stderr and panics if that
        // fails, which it may in a confined worker.
        no_logger(&mut settings.logger);

        let mut context: Option<Dav1dContext> = None;
        // SAFETY: both pointers are to live locals of the types rav1d
        // expects; `dav1d_open` reads the settings and writes the context.
        let result = unsafe {
            dav1d_open(
                Some(NonNull::from(&mut context)),
                Some(NonNull::from(&mut settings)),
            )
        };
        check(result)?;
        context
            .map(|context| Self { context })
            .ok_or(Av1Error::Corrupt)
    }

    /// Decodes one sample (a temporal unit), stamped with `timestamp`, and
    /// returns the pictures it completed, usually one.
    pub fn decode(&mut self, sample: &[u8], timestamp: i64) -> Result<Vec<Frame>, Av1Error> {
        if sample.is_empty() {
            return Err(Av1Error::Corrupt);
        }
        let mut data = Data::copy_of(sample)?;
        data.0.m.timestamp = timestamp;
        let mut frames = Vec::new();
        for _ in 0..MAX_ROUNDS {
            // SAFETY: the context is open, and `data` holds a reference
            // rav1d made; on success rav1d takes what it consumed.
            let result =
                unsafe { dav1d_send_data(Some(self.context), Some(NonNull::from(&mut data.0))) };
            let stalled = match result.0 {
                0 => false,
                EAGAIN => true,
                _ => return Err(error(result)),
            };
            let before = frames.len();
            self.drain(&mut frames)?;
            if data.0.sz == 0 {
                return Ok(frames);
            }
            if stalled && frames.len() == before {
                return Err(Av1Error::Corrupt);
            }
        }
        Err(Av1Error::Corrupt)
    }

    /// Returns the pictures still held after the last sample.
    pub fn finish(&mut self) -> Result<Vec<Frame>, Av1Error> {
        let mut frames = Vec::new();
        self.drain(&mut frames)?;
        Ok(frames)
    }

    /// Reads every picture the decoder has ready.
    fn drain(&mut self, frames: &mut Vec<Frame>) -> Result<(), Av1Error> {
        for _ in 0..MAX_ROUNDS {
            let mut picture = Picture(Dav1dPicture::default());
            // SAFETY: the context is open and `picture` is an empty
            // `Dav1dPicture` that rav1d fills on success.
            let result = unsafe {
                dav1d_get_picture(Some(self.context), Some(NonNull::from(&mut picture.0)))
            };
            match result.0 {
                0 => frames.push(picture.copy()?),
                EAGAIN => return Ok(()),
                _ => return Err(error(result)),
            }
        }
        Err(Av1Error::Corrupt)
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        let mut context = Some(self.context);
        // SAFETY: the context is open and closed only here, once.
        unsafe { dav1d_close(Some(NonNull::from(&mut context))) };
    }
}

/// Input that rav1d allocated, released when dropped.
struct Data(Dav1dData);

impl Data {
    /// A rav1d buffer holding a copy of `bytes`.
    fn copy_of(bytes: &[u8]) -> Result<Self, Av1Error> {
        let mut data = Self(Dav1dData::default());
        // SAFETY: `data.0` is an empty `Dav1dData`; rav1d allocates
        // `bytes.len()` bytes into it, or returns null.
        let buffer = unsafe { dav1d_data_create(Some(NonNull::from(&mut data.0)), bytes.len()) };
        let buffer = NonNull::new(buffer).ok_or(Av1Error::OutOfMemory)?;
        // SAFETY: rav1d just allocated `bytes.len()` writable bytes at
        // `buffer`, owned by `data` and not otherwise referenced.
        let target = unsafe { std::slice::from_raw_parts_mut(buffer.as_ptr(), bytes.len()) };
        target.copy_from_slice(bytes);
        Ok(data)
    }
}

impl Drop for Data {
    fn drop(&mut self) {
        // SAFETY: `self.0` is a `Dav1dData` rav1d made, or one it emptied;
        // unref releases what is left and is a no-op on an empty one.
        unsafe { dav1d_data_unref(Some(NonNull::from(&mut self.0))) };
    }
}

/// A picture rav1d returned, released when dropped.
struct Picture(Dav1dPicture);

impl Picture {
    /// Copies the picture into owned, packed planes.
    fn copy(&self) -> Result<Frame, Av1Error> {
        let p = &self.0.p;
        if p.bpc != 8 || p.layout != DAV1D_PIXEL_LAYOUT_I420 {
            return Err(Av1Error::Unsupported);
        }
        let width = usize::try_from(p.w).map_err(|_| Av1Error::Corrupt)?;
        let height = usize::try_from(p.h).map_err(|_| Av1Error::Corrupt)?;
        if width == 0 || height == 0 {
            return Err(Av1Error::Corrupt);
        }
        let chroma_width = width.div_ceil(2);
        let chroma_height = height.div_ceil(2);
        let [y, u, v] = self.0.data;
        let [luma_stride, chroma_stride] = self.0.stride;
        Ok(Frame {
            width: u32::try_from(width).map_err(|_| Av1Error::TooLarge)?,
            height: u32::try_from(height).map_err(|_| Av1Error::TooLarge)?,
            y: plane(y, luma_stride, width, height)?,
            u: plane(u, chroma_stride, chroma_width, chroma_height)?,
            v: plane(v, chroma_stride, chroma_width, chroma_height)?,
            timestamp: self.0.m.timestamp,
        })
    }
}

impl Drop for Picture {
    fn drop(&mut self) {
        // SAFETY: `self.0` is a picture rav1d returned, or an empty one;
        // unref releases it and is a no-op on an empty one.
        unsafe { dav1d_picture_unref(Some(NonNull::from(&mut self.0))) };
    }
}

/// Copies `rows` rows of `width` bytes, `stride` bytes apart, from a plane
/// rav1d holds.
fn plane(
    data: Option<NonNull<std::ffi::c_void>>,
    stride: isize,
    width: usize,
    rows: usize,
) -> Result<Vec<u8>, Av1Error> {
    let start = data.ok_or(Av1Error::Corrupt)?.cast::<u8>();
    let stride = usize::try_from(stride).map_err(|_| Av1Error::Unsupported)?;
    if stride < width {
        return Err(Av1Error::Corrupt);
    }
    // The plane spans `stride` bytes for every row but the last, which needs
    // only `width`.
    let span = stride
        .checked_mul(rows.checked_sub(1).ok_or(Av1Error::Corrupt)?)
        .and_then(|n| n.checked_add(width))
        .ok_or(Av1Error::TooLarge)?;
    // SAFETY: rav1d allocated this plane for a picture of these dimensions,
    // `stride` bytes per row, and keeps it alive until the picture is
    // released, which happens after this copy.
    let bytes = unsafe { std::slice::from_raw_parts(start.as_ptr(), span) };
    let mut packed = Vec::new();
    packed
        .try_reserve_exact(width.checked_mul(rows).ok_or(Av1Error::TooLarge)?)
        .map_err(|_| Av1Error::OutOfMemory)?;
    for row in bytes.chunks(stride).take(rows) {
        packed.extend_from_slice(row.get(..width).ok_or(Av1Error::Corrupt)?);
    }
    Ok(packed)
}

/// Clears rav1d's logger, whose type rav1d keeps private.
///
/// In the pinned rav1d (=1.1.0) `Dav1dLogger` is a `repr(C)` struct of an
/// `Option<SendSyncNonNull<c_void>>` cookie and an `Option<extern "C" fn>`
/// callback. Both options are guaranteed to use null for `None`, so all
/// zero bytes is the valid "no logger" value, which rav1d maps to logging
/// nothing.
fn no_logger<T>(logger: &mut T) {
    if size_of::<T>() != size_of::<[usize; 2]>() {
        // Not the layout described above: leave it as rav1d set it.
        return;
    }
    // SAFETY: per the above, all-zero is a valid `T` here, and `logger` is a
    // live, exclusive reference to one `T`.
    unsafe { std::ptr::write_bytes(std::ptr::from_mut(logger), 0, 1) };
}

/// Maps a result that is not success to an error.
fn check(result: Dav1dResult) -> Result<(), Av1Error> {
    if result.0 == 0 {
        Ok(())
    } else {
        Err(error(result))
    }
}

/// The error for a failed rav1d call.
fn error(result: Dav1dResult) -> Av1Error {
    match result.0.checked_neg() {
        Some(libc::ENOMEM) => Av1Error::OutOfMemory,
        Some(libc::ERANGE) => Av1Error::TooLarge,
        Some(libc::ENOPROTOOPT) => Av1Error::Unsupported,
        _ => Av1Error::Corrupt,
    }
}
