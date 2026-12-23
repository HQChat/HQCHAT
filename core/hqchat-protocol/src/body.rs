//! What a message's plaintext holds, before padding.
//!
//! A text message is its UTF-8 bytes and nothing else, exactly as every
//! client before media wrote it, so text between old and new clients is
//! unchanged. Anything else starts with [`TYPED`], a byte that never occurs
//! in UTF-8: a client that only knows text fails to read it as text and drops
//! it, rather than showing a pointer (and its secret) as words.
//!
//! ```text
//! text      = UTF-8 bytes
//! typed     = 0xFF ‖ u8(type) ‖ content
//!   type 1  = media: a MediaPointer
//!   type 2  = open: empty; starts a session, shown nowhere
//!   type 3  = group: a GroupBody
//! ```
//!
//! A type this version does not know is kept as [`Body::Unsupported`], so
//! the ratchet still advances and a later version can read it. So is a media
//! pointer of a later version or kind ([`MediaPointer::is_newer`]) and a
//! group body of a later kind ([`GroupBody::is_newer`]).

use crate::Error;
use crate::group::GroupBody;
use crate::media::MediaPointer;
use crate::wire::Reader;

/// The first byte of every body that is not text. Never valid in UTF-8.
pub const TYPED: u8 = 0xff;
/// The type byte of a group body.
pub const GROUP: u8 = 3;
pub(crate) const RESERVED: u8 = 0;
pub(crate) const MEDIA: u8 = 1;
pub(crate) const OPEN: u8 = 2;

/// A message's content.
#[derive(Debug)]
pub enum Body {
    /// Words.
    Text(String),
    /// A file, named by its pointer.
    Media(MediaPointer),
    /// Starts a session without saying anything: sent when media is the first
    /// thing for a contact, since media never rides an unanswered init.
    Open,
    /// A message, roster or leave for one member of a group.
    Group(GroupBody),
    /// A typed body this version cannot read, kept as it came.
    Unsupported {
        /// Its type byte.
        kind: u8,
        /// Everything after the type byte.
        bytes: Vec<u8>,
    },
}

impl Body {
    /// The plaintext to pad and seal.
    pub fn encode(&self) -> Result<Vec<u8>, Error> {
        match self {
            Body::Text(text) => Ok(text.as_bytes().to_vec()),
            Body::Media(pointer) => {
                let p = pointer.encode()?;
                let mut out = Vec::with_capacity(p.len().saturating_add(2));
                out.extend_from_slice(&[TYPED, MEDIA]);
                out.extend_from_slice(&p);
                Ok(out)
            }
            Body::Open => Ok(vec![TYPED, OPEN]),
            Body::Group(group) => {
                let g = group.encode()?;
                let mut out = Vec::with_capacity(g.len().saturating_add(2));
                out.extend_from_slice(&[TYPED, GROUP]);
                out.extend_from_slice(&g);
                Ok(out)
            }
            Body::Unsupported { kind, bytes } => {
                let newer = match *kind {
                    MEDIA => MediaPointer::is_newer(bytes),
                    GROUP => GroupBody::is_newer(bytes),
                    _ => false,
                };
                if matches!(*kind, RESERVED | MEDIA | OPEN | GROUP) && !newer {
                    return Err(Error::Invalid("body: a known type sent as unsupported"));
                }
                let mut out = Vec::with_capacity(bytes.len().saturating_add(2));
                out.extend_from_slice(&[TYPED, *kind]);
                out.extend_from_slice(bytes);
                Ok(out)
            }
        }
    }

    /// Reads an opened plaintext. Refuses text that is not UTF-8, a typed
    /// body without its type, the reserved type 0, a malformed pointer of
    /// this version, an open body with content and a group body that breaks
    /// a rule of [`crate::group`].
    pub fn decode(bytes: &[u8]) -> Result<Self, Error> {
        if bytes.first() != Some(&TYPED) {
            return core::str::from_utf8(bytes)
                .map(|t| Body::Text(t.to_owned()))
                .map_err(|_| Error::Malformed("body: text is not UTF-8"));
        }
        let mut r = Reader::new(bytes, "body: typed without a type");
        r.u8()?;
        match r.u8()? {
            RESERVED => Err(Error::Malformed("body: reserved type")),
            MEDIA => {
                let rest = r.rest();
                if MediaPointer::is_newer(rest) {
                    Ok(Body::Unsupported {
                        kind: MEDIA,
                        bytes: rest.to_vec(),
                    })
                } else {
                    MediaPointer::decode(rest).map(Body::Media)
                }
            }
            OPEN => r.finish().map(|()| Body::Open),
            GROUP => {
                let rest = r.rest();
                Ok(match GroupBody::decode(rest)? {
                    Some(group) => Body::Group(group),
                    None => Body::Unsupported {
                        kind: GROUP,
                        bytes: rest.to_vec(),
                    },
                })
            }
            kind => Ok(Body::Unsupported {
                kind,
                bytes: r.rest().to_vec(),
            }),
        }
    }
}
