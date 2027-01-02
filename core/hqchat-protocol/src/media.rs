//! Media blobs and the pointers that name them.
//!
//! A file (already converted to a safe format by the sender) is sealed once
//! under a fresh 32-byte secret and uploaded as an opaque blob. The secret
//! never reaches the server: it travels inside a ratchet message, in a
//! [`MediaPointer`], with the blob's SHA-256 and exact length.
//!
//! ```text
//! key      = HKDF(salt "hqchat/media/v1", secret, "hqchat/media/v1/key")      32 B
//! prefix   = HKDF(salt "hqchat/media/v1", secret, "hqchat/media/v1/nonce")    19 B
//! commit   = HKDF(salt "hqchat/media/v1", secret, "hqchat/media/v1/commit")   32 B
//!
//! stream   = u64(len) ‖ content ‖ zeros         grown to padme(8 + len) bytes
//! header   = "HQCM" ‖ u8(1) ‖ u64(stream length) ‖ commit                      45 B
//! blob     = header ‖ seal(segment 0) ‖ … ‖ seal(segment n-1)
//! seal(i)  = XChaCha20-Poly1305(key, prefix ‖ u32(i) ‖ u8(last), aad = header)
//! ```
//!
//! Segments are [`SEGMENT_BYTES`] of the stream (the last may be shorter), so
//! a receiver authenticates each one before anything decodes it, and a video
//! can be read segment by segment. This is the STREAM construction: the index
//! in the nonce stops reordering, the last-segment flag stops truncation, and
//! the header as AAD stops a length or commitment from being edited.
//!
//! The commitment makes the blob open under one secret only, so nobody can
//! build a blob that shows one picture to one key and another to a second.
//! Padmé padding hides the exact length, at a cost of at most 12 %.
//!
//! Every function here is pure: no I/O, no clock, randomness only from the
//! caller's [`Entropy`].

use core::fmt;

use chacha20poly1305::aead::{AeadInPlace, KeyInit};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::kdf::hkdf_sha256;
use crate::wire::{Reader, len_u8, len_u16, usize_from};
use crate::{Entropy, Error};

/// Bytes of stream in every segment but the last.
pub const SEGMENT_BYTES: usize = 64 * 1024;
/// The Poly1305 tag after each segment.
pub const TAG_BYTES: usize = 16;
/// The blob header: magic, version, stream length, commitment.
pub const HEADER_BYTES: usize = MAGIC.len() + 1 + 8 + COMMIT_BYTES;
/// The largest file this layer seals. Each media kind has its own, smaller
/// limit where it is converted; this bound only keeps every length in range.
pub const MAX_CONTENT_BYTES: usize = 256 * 1024 * 1024;
/// The largest preview a pointer carries: a small, blurred thumbnail.
pub const MAX_PREVIEW_BYTES: usize = 8 * 1024;
/// The longest file name a pointer carries, in UTF-8 bytes.
pub const MAX_NAME_BYTES: usize = 255;
/// The largest width or height a pointer may announce. The decoder checks
/// the real picture; this only keeps a hostile hint from breaking a layout.
pub const MAX_DIMENSION: u32 = 16_384;

const MAGIC: [u8; 4] = *b"HQCM";
const BLOB_VERSION: u8 = 1;
const POINTER_VERSION: u8 = 1;
/// A pointer's bytes besides its preview and name: version, kind, four
/// 32-byte fields, the blob length, segments, three dimensions, two lengths.
const POINTER_FIXED_BYTES: usize = 2 + 32 * 4 + 8 + 4 + 4 * 3 + 2 + 1;
const COMMIT_BYTES: usize = 32;
const NONCE_PREFIX_BYTES: usize = 19;
/// The content length at the front of the stream.
const LENGTH_BYTES: usize = 8;
const SALT: &[u8] = b"hqchat/media/v1";

const _: () = assert!(SEGMENT_BYTES > 0);
const _: () = assert!(NONCE_PREFIX_BYTES + 4 + 1 == 24, "an XChaCha20 nonce");

// ---- Padmé -------------------------------------------------------------------

/// `len` rounded up by Padmé (Nikitin et al., PETS 2019): only the top
/// `⌊log₂ ⌊log₂ len⌋⌋ + 1` bits are kept, so lengths fall into O(log log)
/// classes and padding costs at most 12 %.
pub fn padme(len: usize) -> Result<usize, Error> {
    // 0 and 1 have no class below them.
    let Some(e) = len.checked_ilog2() else {
        return Ok(len);
    };
    let Some(log_e) = e.checked_ilog2() else {
        return Ok(len);
    };
    // e ≥ ⌊log₂ e⌋ + 1 for every e ≥ 1, so this never saturates.
    let last_bits = e.saturating_sub(log_e.saturating_add(1));
    let mask = 1usize
        .checked_shl(last_bits)
        .ok_or(Error::Invalid("media: a length too large to pad"))?
        .wrapping_sub(1);
    let raised = len
        .checked_add(mask)
        .ok_or(Error::Invalid("media: a length too large to pad"))?;
    Ok(raised & !mask)
}

// ---- Secrets and keys ----------------------------------------------------------

/// The one secret a blob is sealed under. Wiped when dropped; never printed.
pub struct FileSecret(Zeroizing<[u8; 32]>);

impl FileSecret {
    /// A secret received in a pointer.
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        FileSecret(Zeroizing::new(bytes))
    }

    /// The raw secret, for the pointer that carries it.
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Debug for FileSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("FileSecret(..)")
    }
}

/// What the key schedule derives from a secret.
struct Keys {
    cipher: XChaCha20Poly1305,
    nonce_prefix: Zeroizing<[u8; NONCE_PREFIX_BYTES]>,
    commitment: Zeroizing<[u8; COMMIT_BYTES]>,
}

impl Keys {
    fn derive(secret: &FileSecret) -> Self {
        let ikm = secret.as_bytes();
        let key = hkdf_sha256::<32>(SALT, ikm, b"hqchat/media/v1/key");
        Keys {
            cipher: XChaCha20Poly1305::new(key.as_ref().into()),
            nonce_prefix: hkdf_sha256(SALT, ikm, b"hqchat/media/v1/nonce"),
            commitment: hkdf_sha256(SALT, ikm, b"hqchat/media/v1/commit"),
        }
    }

    fn nonce(&self, index: u32, last: bool) -> XNonce {
        let mut n = [0u8; 24];
        for (slot, byte) in n.iter_mut().zip(
            self.nonce_prefix
                .iter()
                .chain(&index.to_be_bytes())
                .chain(&[u8::from(last)]),
        ) {
            *slot = *byte;
        }
        XNonce::from(n)
    }
}

// ---- Layout ----------------------------------------------------------------------

/// Where every byte of a blob sits, from the length of its stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Layout {
    stream: usize,
    segments: u32,
    blob: usize,
}

impl Layout {
    /// The layout of a stream of `stream` bytes, or `None` for a length no
    /// [`seal`] produces: below the length prefix, off the Padmé classes or
    /// above the largest file.
    fn of_stream(stream: usize) -> Option<Self> {
        let largest = padme(LENGTH_BYTES.checked_add(MAX_CONTENT_BYTES)?).ok()?;
        if stream < LENGTH_BYTES || stream > largest || padme(stream).ok()? != stream {
            return None;
        }
        let segments = stream.div_ceil(SEGMENT_BYTES);
        let blob = HEADER_BYTES
            .checked_add(stream)?
            .checked_add(segments.checked_mul(TAG_BYTES)?)?;
        Some(Layout {
            stream,
            segments: u32::try_from(segments).ok()?,
            blob,
        })
    }

    /// The layout a pointer describes, or `None` when no blob has that
    /// length and that many segments.
    fn of_ref(r: &BlobRef) -> Option<Self> {
        let blob = usize::try_from(r.blob_len).ok()?;
        let tags = usize_from(r.segments).checked_mul(TAG_BYTES)?;
        let stream = blob.checked_sub(HEADER_BYTES)?.checked_sub(tags)?;
        let layout = Self::of_stream(stream)?;
        (layout.segments == r.segments).then_some(layout)
    }

    /// The stream bytes in segment `index`.
    fn plain_len(&self, index: u32) -> Result<usize, Error> {
        let next = index
            .checked_add(1)
            .filter(|&n| n <= self.segments)
            .ok_or(Error::Invalid("media: no such segment"))?;
        if next < self.segments {
            return Ok(SEGMENT_BYTES);
        }
        usize_from(index)
            .checked_mul(SEGMENT_BYTES)
            .and_then(|before| self.stream.checked_sub(before))
            .ok_or(Error::Invalid("media: no such segment"))
    }

    /// Where sealed segment `index` starts in the blob, and its length.
    fn sealed_range(&self, index: u32) -> Result<(usize, usize), Error> {
        let len = self
            .plain_len(index)?
            .checked_add(TAG_BYTES)
            .ok_or(Error::Invalid("media: no such segment"))?;
        let start = SEGMENT_BYTES
            .checked_add(TAG_BYTES)
            .and_then(|full| full.checked_mul(usize_from(index)))
            .and_then(|before| before.checked_add(HEADER_BYTES))
            .ok_or(Error::Invalid("media: no such segment"))?;
        Ok((start, len))
    }

    fn is_last(&self, index: u32) -> bool {
        index.checked_add(1) == Some(self.segments)
    }
}

fn header(layout: &Layout, commitment: &[u8; COMMIT_BYTES]) -> Result<[u8; HEADER_BYTES], Error> {
    let stream =
        u64::try_from(layout.stream).map_err(|_| Error::Invalid("media: stream too long"))?;
    let mut h = [0u8; HEADER_BYTES];
    for (slot, byte) in h.iter_mut().zip(
        MAGIC
            .iter()
            .chain(&[BLOB_VERSION])
            .chain(&stream.to_be_bytes())
            .chain(commitment),
    ) {
        *slot = *byte;
    }
    Ok(h)
}

// ---- Sealing -----------------------------------------------------------------------

/// What a pointer says about its blob, so the receiver can check the bytes
/// it downloads before it decrypts anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BlobRef {
    /// SHA-256 of the whole blob.
    pub hash: [u8; 32],
    /// The blob's exact length in bytes.
    pub blob_len: u64,
    /// How many sealed segments it holds.
    pub segments: u32,
}

/// A sealed file, ready to upload.
#[derive(Debug)]
pub struct Sealed {
    /// The bytes to upload.
    pub blob: Vec<u8>,
    /// SHA-256 of [`Sealed::blob`].
    pub hash: [u8; 32],
    /// The blob's length in bytes.
    pub blob_len: u64,
    /// How many sealed segments it holds.
    pub segments: u32,
}

impl Sealed {
    /// What a pointer to this blob carries about it.
    pub fn blob_ref(&self) -> BlobRef {
        BlobRef {
            hash: self.hash,
            blob_len: self.blob_len,
            segments: self.segments,
        }
    }
}

/// Seals a file handed over piece by piece, so that neither the file nor
/// the blob is ever held whole: the sender says the length first, gives the
/// bytes in the order they come, and takes away what is sealed as it goes.
/// The blob is the one [`seal`] gives for the same bytes and secret.
pub struct Sealer {
    keys: Keys,
    header: [u8; HEADER_BYTES],
    layout: Layout,
    /// Bytes of the stream still to come: the file's, then the padding.
    content_left: usize,
    padding_left: usize,
    /// The segment being filled, in the clear until it is full.
    segment: Zeroizing<Vec<u8>>,
    /// Segments sealed so far.
    index: u32,
    hash: Sha256,
    written: usize,
}

impl fmt::Debug for Sealer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Sealer(..)")
    }
}

impl Sealer {
    /// Starts the blob of a file of `content_len` bytes under a known
    /// secret: its header is appended to `out`.
    pub fn new(content_len: u64, secret: &FileSecret, out: &mut Vec<u8>) -> Result<Self, Error> {
        let content_len = usize::try_from(content_len)
            .ok()
            .filter(|len| *len <= MAX_CONTENT_BYTES)
            .ok_or(Error::Invalid("media: file too large"))?;
        let prefixed = LENGTH_BYTES
            .checked_add(content_len)
            .ok_or(Error::Invalid("media: file too large"))?;
        let layout =
            Layout::of_stream(padme(prefixed)?).ok_or(Error::Invalid("media: file too large"))?;
        let keys = Keys::derive(secret);
        let header = header(&layout, &keys.commitment)?;
        let mut segment = Zeroizing::new(Vec::with_capacity(SEGMENT_BYTES));
        let said =
            u64::try_from(content_len).map_err(|_| Error::Invalid("media: file too large"))?;
        segment.extend_from_slice(&said.to_be_bytes());
        let mut sealer = Sealer {
            keys,
            header,
            layout,
            content_left: content_len,
            padding_left: layout.stream.saturating_sub(prefixed),
            segment,
            index: 0,
            hash: Sha256::new(),
            written: 0,
        };
        sealer.write(&header, out);
        Ok(sealer)
    }

    /// As [`Sealer::new`], under a fresh secret drawn from `entropy`.
    pub fn fresh(
        content_len: u64,
        entropy: &mut dyn Entropy,
        out: &mut Vec<u8>,
    ) -> Result<(FileSecret, Self), Error> {
        let mut secret = FileSecret(Zeroizing::new([0u8; 32]));
        entropy.fill(secret.0.as_mut())?;
        let sealer = Self::new(content_len, &secret, out)?;
        Ok((secret, sealer))
    }

    /// The length of the blob this gives once the file is whole.
    pub fn blob_len(&self) -> u64 {
        // A blob's length is within the largest file's, far below 2⁶⁴.
        u64::try_from(self.layout.blob).unwrap_or(u64::MAX)
    }

    /// How many sealed segments the blob holds.
    pub fn segments(&self) -> u32 {
        self.layout.segments
    }

    /// Counts and hashes bytes of the blob on their way out.
    fn write(&mut self, bytes: &[u8], out: &mut Vec<u8>) {
        self.hash.update(bytes);
        self.written = self.written.saturating_add(bytes.len());
        out.extend_from_slice(bytes);
    }

    /// Seals the segment being filled and appends it to `out`.
    fn seal_segment(&mut self, out: &mut Vec<u8>) -> Result<(), Error> {
        let nonce = self.keys.nonce(self.index, self.layout.is_last(self.index));
        let mut segment = core::mem::take(&mut self.segment);
        let tag = self
            .keys
            .cipher
            .encrypt_in_place_detached(&nonce, &self.header, segment.as_mut_slice())
            .map_err(|_| Error::Invalid("media: segment too large"))?;
        self.write(&segment, out);
        self.write(&tag, out);
        segment.clear();
        self.segment = segment;
        self.index = self
            .index
            .checked_add(1)
            .ok_or(Error::Invalid("media: too many segments"))?;
        Ok(())
    }

    /// Takes bytes of the stream into segments, sealing each one as it
    /// fills.
    fn take(&mut self, mut bytes: &[u8], out: &mut Vec<u8>) -> Result<(), Error> {
        while !bytes.is_empty() {
            let room = SEGMENT_BYTES.saturating_sub(self.segment.len());
            let (now, later) = bytes.split_at(room.min(bytes.len()));
            self.segment.extend_from_slice(now);
            if self.segment.len() == SEGMENT_BYTES {
                self.seal_segment(out)?;
            }
            bytes = later;
        }
        Ok(())
    }

    /// The file's next bytes. Every segment they complete is sealed and
    /// appended to `out`; bytes past the length said at the start are
    /// refused.
    pub fn push(&mut self, content: &[u8], out: &mut Vec<u8>) -> Result<(), Error> {
        self.content_left = self
            .content_left
            .checked_sub(content.len())
            .ok_or(Error::Invalid(
                "media: more bytes than the file was said to hold",
            ))?;
        self.take(content, out)
    }

    /// The file is whole: the padding and the last segment are appended to
    /// `out`. A file shorter than the length said at the start is refused.
    pub fn finish(mut self, out: &mut Vec<u8>) -> Result<BlobRef, Error> {
        if self.content_left != 0 {
            return Err(Error::Invalid(
                "media: fewer bytes than the file was said to hold",
            ));
        }
        let zeros = [0u8; 4096];
        while self.padding_left > 0 {
            let n = self.padding_left.min(zeros.len());
            self.take(zeros.get(..n).unwrap_or(&zeros), out)?;
            self.padding_left = self.padding_left.saturating_sub(n);
        }
        if !self.segment.is_empty() {
            self.seal_segment(out)?;
        }
        if self.index != self.layout.segments || self.written != self.layout.blob {
            return Err(Error::Invalid("media: blob layout"));
        }
        let blob_len = self.blob_len();
        Ok(BlobRef {
            hash: self.hash.finalize().into(),
            blob_len,
            segments: self.layout.segments,
        })
    }
}

/// Seals `content` under a fresh secret drawn from `entropy`.
pub fn seal(content: &[u8], entropy: &mut dyn Entropy) -> Result<(FileSecret, Sealed), Error> {
    let mut secret = FileSecret(Zeroizing::new([0u8; 32]));
    entropy.fill(secret.0.as_mut())?;
    let sealed = reseal(content, &secret)?;
    Ok((secret, sealed))
}

/// Seals `content` under a known secret. Sealing is deterministic, so the
/// same file and secret give the same blob: a moderator holding a reported
/// file and its pointer can show that this exact blob was uploaded.
pub fn reseal(content: &[u8], secret: &FileSecret) -> Result<Sealed, Error> {
    let content_len =
        u64::try_from(content.len()).map_err(|_| Error::Invalid("media: file too large"))?;
    let mut blob = Vec::new();
    let mut sealer = Sealer::new(content_len, secret, &mut blob)?;
    blob.reserve_exact(sealer.layout.blob.saturating_sub(blob.len()));
    sealer.push(content, &mut blob)?;
    let BlobRef {
        hash,
        blob_len,
        segments,
    } = sealer.finish(&mut blob)?;
    Ok(Sealed {
        blob,
        hash,
        blob_len,
        segments,
    })
}

// ---- Opening -----------------------------------------------------------------------

/// Opens a blob segment by segment, once its header has checked out against
/// the secret. Use it to stream a long video; [`open`] does the whole blob.
pub struct Opener {
    keys: Keys,
    header: [u8; HEADER_BYTES],
    layout: Layout,
}

impl Opener {
    /// Reads the header at the front of `bytes` (the rest is ignored) and
    /// checks its commitment against `secret`: [`Error::Authentication`]
    /// when the blob was sealed under another secret.
    pub fn new(bytes: &[u8], secret: &FileSecret) -> Result<Self, Error> {
        let header: &[u8; HEADER_BYTES] =
            Reader::new(bytes, "media: shorter than its header").array()?;
        let mut r = Reader::new(header, "media: shorter than its header");
        if r.array::<4>()? != &MAGIC {
            return Err(Error::Malformed("media: not a media blob"));
        }
        if r.u8()? != BLOB_VERSION {
            return Err(Error::Malformed("media: unknown blob version"));
        }
        let layout = usize::try_from(r.u64()?)
            .ok()
            .and_then(Layout::of_stream)
            .ok_or(Error::Malformed("media: a stream length no blob has"))?;
        let commitment: &[u8; COMMIT_BYTES] = r.array()?;
        r.finish()?;

        let keys = Keys::derive(secret);
        if !bool::from(keys.commitment.ct_eq(commitment)) {
            return Err(Error::Authentication);
        }
        Ok(Opener {
            keys,
            header: *header,
            layout,
        })
    }

    /// How many segments the blob holds.
    pub fn segments(&self) -> u32 {
        self.layout.segments
    }

    /// The blob's total length in bytes, as its header states it.
    pub fn blob_len(&self) -> Result<u64, Error> {
        u64::try_from(self.layout.blob).map_err(|_| Error::Invalid("media: blob too long"))
    }

    /// Where sealed segment `index` starts in the blob and how long it is,
    /// for a ranged download.
    pub fn sealed_segment_range(&self, index: u32) -> Result<(u64, usize), Error> {
        let (start, len) = self.layout.sealed_range(index)?;
        let start = u64::try_from(start).map_err(|_| Error::Invalid("media: blob too long"))?;
        Ok((start, len))
    }

    /// Authenticates and decrypts sealed segment `index`, giving its stream
    /// bytes. The first segment starts with the content length, and the last
    /// ends in padding: [`open`] strips both.
    pub fn open_segment(&self, index: u32, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, Error> {
        let (_, len) = self.layout.sealed_range(index)?;
        if sealed.len() != len {
            return Err(Error::Malformed("media: a segment of the wrong length"));
        }
        let ct_len = len
            .checked_sub(TAG_BYTES)
            .ok_or(Error::Malformed("media: a segment of the wrong length"))?;
        let mut r = Reader::new(sealed, "media: a segment of the wrong length");
        let mut plain = Zeroizing::new(r.take(ct_len)?.to_vec());
        let tag: &[u8; TAG_BYTES] = r.array()?;
        r.finish()?;
        self.keys
            .cipher
            .decrypt_in_place_detached(
                &self.keys.nonce(index, self.layout.is_last(index)),
                &self.header,
                &mut plain,
                &(*tag).into(),
            )
            .map_err(|_| Error::Authentication)?;
        Ok(plain)
    }
}

/// Opens a whole downloaded blob. It is refused unless its length and SHA-256
/// match the pointer, its header commits to `secret` and states the same
/// length, every segment authenticates, and its padding is exactly what
/// [`seal`] writes.
pub fn open(
    blob: &[u8],
    secret: &FileSecret,
    expected: &BlobRef,
) -> Result<Zeroizing<Vec<u8>>, Error> {
    let layout = Layout::of_ref(expected).ok_or(Error::Malformed(
        "media: the pointer names no possible blob",
    ))?;
    if blob.len() != layout.blob {
        return Err(Error::Malformed(
            "media: the blob's length differs from the pointer",
        ));
    }
    let hash: [u8; 32] = Sha256::digest(blob).into();
    if hash != expected.hash {
        return Err(Error::Authentication);
    }
    let opener = Opener::new(blob, secret)?;
    if opener.layout != layout {
        return Err(Error::Malformed(
            "media: the header's length differs from the pointer",
        ));
    }

    let mut stream = Zeroizing::new(Vec::with_capacity(layout.stream));
    for index in 0..layout.segments {
        let (start, len) = layout.sealed_range(index)?;
        let sealed = start
            .checked_add(len)
            .and_then(|end| blob.get(start..end))
            .ok_or(Error::Malformed("media: blob shorter than its segments"))?;
        stream.extend_from_slice(&opener.open_segment(index, sealed)?);
    }
    content(&stream)
}

/// The content inside an opened stream: its length prefix must name a
/// length whose Padmé class is this stream, and every padding byte is zero.
fn content(stream: &[u8]) -> Result<Zeroizing<Vec<u8>>, Error> {
    let mut r = Reader::new(stream, "media: stream shorter than its length");
    let len = usize::try_from(r.u64()?)
        .map_err(|_| Error::Malformed("media: content length out of range"))?;
    let body = r.rest();
    let canonical = LENGTH_BYTES
        .checked_add(len)
        .and_then(|n| padme(n).ok())
        .is_some_and(|class| class == stream.len());
    if !canonical {
        return Err(Error::Malformed("media: padding is not what seal writes"));
    }
    let content = body
        .get(..len)
        .ok_or(Error::Malformed("media: content length out of range"))?;
    let padding = body.get(len..).unwrap_or_default();
    if padding.iter().any(|&b| b != 0) {
        return Err(Error::Malformed("media: padding is not what seal writes"));
    }
    Ok(Zeroizing::new(content.to_vec()))
}

// ---- Pointers ----------------------------------------------------------------------

/// What a pointer says its blob holds, once converted by the sender.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    /// A JPEG picture.
    Image,
    /// H.264 and AAC in an MP4, or AV1 from an HQChat that encoded it itself.
    Video,
    /// An AAC-LC voice note.
    Audio,
    /// A document's pages, rendered as JPEG pictures.
    Document,
    /// Cleaned UTF-8 text.
    Text,
}

impl MediaKind {
    fn to_byte(self) -> u8 {
        match self {
            MediaKind::Image => 1,
            MediaKind::Video => 2,
            MediaKind::Audio => 3,
            MediaKind::Document => 4,
            MediaKind::Text => 5,
        }
    }

    fn from_byte(b: u8) -> Option<Self> {
        match b {
            1 => Some(MediaKind::Image),
            2 => Some(MediaKind::Video),
            3 => Some(MediaKind::Audio),
            4 => Some(MediaKind::Document),
            5 => Some(MediaKind::Text),
            _ => None,
        }
    }
}

/// What travels in a ratchet message to share one file.
///
/// ```text
/// u8(1) ‖ u8(kind) ‖ blob id (32) ‖ secret (32) ‖ hash (32) ‖ u64(blob length)
///   ‖ u32(segments) ‖ delete token (32) ‖ u32(width) ‖ u32(height)
///   ‖ u32(duration ms) ‖ u16(len) ‖ preview ‖ u8(len) ‖ name
/// ```
pub struct MediaPointer {
    /// What the blob holds.
    pub kind: MediaKind,
    /// The id the server gave the upload.
    pub blob_id: [u8; 32],
    /// The secret the blob is sealed under.
    pub secret: FileSecret,
    /// The blob's hash, length and segment count.
    pub blob: BlobRef,
    /// Lets the receiver delete the blob once it has it.
    pub delete_token: Zeroizing<[u8; 32]>,
    /// The picture's width in pixels, as the sender states it (0 if none).
    pub width: u32,
    /// The picture's height in pixels, as the sender states it (0 if none).
    pub height: u32,
    /// The length of a video or voice note in milliseconds (0 if none).
    pub duration_ms: u32,
    /// A small, blurred JPEG shown before the download; it goes through the
    /// same decoder as the blob.
    pub preview: Vec<u8>,
    /// A file name to show, if any.
    pub name: String,
}

impl fmt::Debug for MediaPointer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MediaPointer")
            .field("kind", &self.kind)
            .field("blob_id", &hex::encode(self.blob_id))
            .field("secret", &self.secret)
            .field("blob", &self.blob)
            .field("delete_token", &"..")
            .field("width", &self.width)
            .field("height", &self.height)
            .field("duration_ms", &self.duration_ms)
            .field("preview_bytes", &self.preview.len())
            .field("name", &self.name)
            .finish()
    }
}

/// Whether `name` is safe to show as it is, whatever it names: no control
/// characters, and no bidirectional marks, embeddings, overrides or isolates
/// that could make it read as something else.
pub(crate) fn safe_to_display(name: &str) -> bool {
    !name.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                '\u{061c}'
                    | '\u{200e}'
                    | '\u{200f}'
                    | '\u{202a}'..='\u{202e}'
                    | '\u{2066}'..='\u{2069}'
            )
    })
}

/// Whether `name` may be shown as a file name: safe to display, and no path
/// separators, which in a file name could point somewhere else.
fn name_allowed(name: &str) -> bool {
    name.len() <= MAX_NAME_BYTES && safe_to_display(name) && !name.contains(['/', '\\'])
}

impl MediaPointer {
    /// The pointer's bytes, or `Invalid` for one that cannot be valid: a
    /// length and segment count no blob has, a preview or name too long, a
    /// name that could disguise itself, a dimension out of range.
    pub fn encode(&self) -> Result<Vec<u8>, Error> {
        Layout::of_ref(&self.blob).ok_or(Error::Invalid(
            "media pointer: no blob has that length and segment count",
        ))?;
        if self.width > MAX_DIMENSION || self.height > MAX_DIMENSION {
            return Err(Error::Invalid("media pointer: dimension out of range"));
        }
        if self.preview.len() > MAX_PREVIEW_BYTES {
            return Err(Error::Invalid("media pointer: preview too long"));
        }
        if !name_allowed(&self.name) {
            return Err(Error::Invalid("media pointer: name not allowed"));
        }
        let preview_len = len_u16(self.preview.len(), "media pointer: preview too long")?;
        let name_len = len_u8(self.name.len(), "media pointer: name too long")?;

        let mut out = Vec::with_capacity(
            POINTER_FIXED_BYTES
                .saturating_add(self.preview.len())
                .saturating_add(self.name.len()),
        );
        out.push(POINTER_VERSION);
        out.push(self.kind.to_byte());
        out.extend_from_slice(&self.blob_id);
        out.extend_from_slice(self.secret.as_bytes());
        out.extend_from_slice(&self.blob.hash);
        out.extend_from_slice(&self.blob.blob_len.to_be_bytes());
        out.extend_from_slice(&self.blob.segments.to_be_bytes());
        out.extend_from_slice(self.delete_token.as_ref());
        out.extend_from_slice(&self.width.to_be_bytes());
        out.extend_from_slice(&self.height.to_be_bytes());
        out.extend_from_slice(&self.duration_ms.to_be_bytes());
        out.extend_from_slice(&preview_len.to_be_bytes());
        out.extend_from_slice(&self.preview);
        out.push(name_len);
        out.extend_from_slice(self.name.as_bytes());
        Ok(out)
    }

    /// Whether `bytes` start like a pointer from a later version: another
    /// version byte, or this version with a kind this one does not know. Such
    /// a body is kept unread, as a newer type is, rather than refused as
    /// malformed: refusing would leave an authenticated message unreceived.
    pub fn is_newer(bytes: &[u8]) -> bool {
        match bytes {
            [version, ..] if *version != POINTER_VERSION => true,
            [_, kind, ..] => MediaKind::from_byte(*kind).is_none(),
            _ => false,
        }
    }

    /// Reads a pointer, refusing everything [`MediaPointer::encode`] would
    /// refuse, so whatever is accepted encodes back to the same bytes.
    pub fn decode(bytes: &[u8]) -> Result<Self, Error> {
        let mut r = Reader::new(bytes, "media pointer: truncated");
        if r.u8()? != POINTER_VERSION {
            return Err(Error::Malformed("media pointer: unknown version"));
        }
        let kind =
            MediaKind::from_byte(r.u8()?).ok_or(Error::Malformed("media pointer: unknown kind"))?;
        let blob_id = *r.array::<32>()?;
        let secret = FileSecret::from_bytes(*r.array::<32>()?);
        let blob = BlobRef {
            hash: *r.array::<32>()?,
            blob_len: r.u64()?,
            segments: r.u32()?,
        };
        if Layout::of_ref(&blob).is_none() {
            return Err(Error::Malformed(
                "media pointer: no blob has that length and segment count",
            ));
        }
        let delete_token = Zeroizing::new(*r.array::<32>()?);
        let width = r.u32()?;
        let height = r.u32()?;
        if width > MAX_DIMENSION || height > MAX_DIMENSION {
            return Err(Error::Malformed("media pointer: dimension out of range"));
        }
        let duration_ms = r.u32()?;
        let preview_len = usize::from(r.u16()?);
        if preview_len > MAX_PREVIEW_BYTES {
            return Err(Error::Malformed("media pointer: preview too long"));
        }
        let preview = r.take(preview_len)?.to_vec();
        let name_len = usize::from(r.u8()?);
        let name = core::str::from_utf8(r.take(name_len)?)
            .map_err(|_| Error::Malformed("media pointer: name is not UTF-8"))?
            .to_owned();
        if !name_allowed(&name) {
            return Err(Error::Malformed("media pointer: name not allowed"));
        }
        r.finish()?;
        Ok(MediaPointer {
            kind,
            blob_id,
            secret,
            blob,
            delete_token,
            width,
            height,
            duration_ms,
            preview,
            name,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_blob_that_is_not_as_long_as_its_layout_says_is_refused() {
        let secret = FileSecret::from_bytes([5; 32]);
        let mut out = Vec::new();
        let mut sealer = Sealer::new(3, &secret, &mut out).unwrap();
        sealer.push(&[1, 2, 3], &mut out).unwrap();
        sealer.layout.blob += 1;
        assert!(sealer.finish(&mut out).is_err());
    }
}
