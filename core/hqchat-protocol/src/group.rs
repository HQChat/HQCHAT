//! What a member of a group seals for each other member.
//!
//! A group has no key of its own: every message, roster and leave is sealed
//! once per member on the ratchet the two already share, as a typed body
//! ([`crate::body`], type 3) that says which group it belongs to and which
//! roster its sender held.
//!
//! ```text
//! group      = gid(32) ‖ u32(version) ‖ rosterHash(32) ‖ u32(seq) ‖ u8(kind) ‖ content
//!   kind 0   = message: a text or media body, as it would travel alone
//!   kind 1   = roster: admin(32) ‖ u16(n) ‖ n × member(32) ‖ u32(len) ‖ name ‖ prevHash(32)
//!   kind 2   = leave: empty
//! rosterHash = SHA-256("hqchat/group/v1/roster" ‖ gid ‖ u32(version) ‖ roster)
//! ```
//!
//! `version` counts the group's rosters from 1 and `rosterHash` names one of
//! them: in a roster body the roster it carries, in a message or a leave the
//! roster its sender held. `prevHash` is the hash of the roster before, so
//! the rosters of a group form a chain; the first has none and says so with
//! zeros. `seq` counts what one sender has sent to one group, so a reader
//! can tell that it missed something.
//!
//! A reader refuses a version of 0; a roster without members or with more
//! than [`MAX_MEMBERS`], with members out of ascending order (so none
//! twice), with an admin who is not a member, with a name that is not UTF-8,
//! longer than [`MAX_NAME_BYTES`] or unsafe to display (control characters,
//! bidirectional marks, embeddings, overrides and isolates), with a previous
//! hash at version 1 or none after it, or under a hash that is not its own;
//! a message holding
//! anything but text or media; a leave with content; and bytes cut short or
//! left over. [`GroupBody::encode`] refuses the same, so whatever is read
//! encodes back to the bytes it came from.
//!
//! A kind this version does not know is not refused. It is kept unread
//! ([`GroupBody::decode`] returns `None`), as a newer media pointer is, so
//! the ratchet still advances and a later version can read it. So is a
//! message holding a body from a later version.
//!
//! Who may send what (only the admin's roster adds a member, a message
//! comes from a member) is for the engine, which knows who sealed the body.

use core::fmt;

use sha2::{Digest, Sha256};

use crate::body::{GROUP, MEDIA, OPEN, RESERVED, TYPED};
use crate::media::{MediaPointer, safe_to_display};
use crate::wire::{Reader, len_u16, len_u32, usize_from};
use crate::{Error, PeerId};

/// The most members a roster names.
pub const MAX_MEMBERS: usize = 32;
/// The longest group name, in UTF-8 bytes.
pub const MAX_NAME_BYTES: usize = 64;

const ROSTER_LABEL: &[u8] = b"hqchat/group/v1/roster";
const NO_PREVIOUS: [u8; 32] = [0; 32];
/// A roster's bytes besides its members and name: admin, count, name length,
/// previous hash.
const ROSTER_FIXED_BYTES: usize = 32 + 2 + 4 + 32;
const MESSAGE: u8 = 0;
const ROSTER: u8 = 1;
const LEAVE: u8 = 2;

/// A group's id: 32 bytes the server mints when the group is created.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct GroupId([u8; 32]);

impl GroupId {
    /// The id with these bytes.
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        GroupId(bytes)
    }

    /// The id's 32 bytes, as a body carries it.
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Display for GroupId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&hex::encode(self.0))
    }
}

impl fmt::Debug for GroupId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "GroupId({self})")
    }
}

/// Who is in a group at one version, as its admin states it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Roster {
    /// The one member who may change the roster.
    pub admin: PeerId,
    /// Every member, the admin included, in ascending order of their ids.
    pub members: Vec<PeerId>,
    /// The group's name; may be empty. Shown to every member, so it holds
    /// nothing unsafe to display. A path separator means nothing here and
    /// is allowed.
    pub name: String,
    /// The hash of the roster one version before; zeros at version 1.
    pub prev_hash: [u8; 32],
}

impl Roster {
    /// Why this roster cannot be version `version` of a group, if it cannot.
    fn fault(&self, version: u32) -> Option<&'static str> {
        if version == 0 {
            return Some("group: versions start at 1");
        }
        if self.members.is_empty() {
            return Some("group roster: no members");
        }
        if self.members.len() > MAX_MEMBERS {
            return Some("group roster: too many members");
        }
        if !self
            .members
            .is_sorted_by(|a, b| a.to_bytes() < b.to_bytes())
        {
            return Some("group roster: members out of order");
        }
        if !self.members.contains(&self.admin) {
            return Some("group roster: the admin is not a member");
        }
        if self.name.len() > MAX_NAME_BYTES {
            return Some("group roster: name too long");
        }
        if !safe_to_display(&self.name) {
            return Some("group roster: name not safe to display");
        }
        if (version == 1) != (self.prev_hash == NO_PREVIOUS) {
            return Some("group roster: only the first roster has no previous one");
        }
        None
    }

    /// `admin ‖ u16(n) ‖ members ‖ u32(len) ‖ name ‖ prevHash`: what a
    /// roster body carries and what the hash covers after the version.
    fn wire(&self) -> Result<Vec<u8>, Error> {
        let n = len_u16(self.members.len(), "group roster: too many members")?;
        let name_len = len_u32(self.name.len(), "group roster: name too long")?;
        let mut out = Vec::with_capacity(
            self.members
                .len()
                .saturating_mul(32)
                .saturating_add(self.name.len())
                .saturating_add(ROSTER_FIXED_BYTES),
        );
        out.extend_from_slice(&self.admin.to_bytes());
        out.extend_from_slice(&n.to_be_bytes());
        for member in &self.members {
            out.extend_from_slice(&member.to_bytes());
        }
        out.extend_from_slice(&name_len.to_be_bytes());
        out.extend_from_slice(self.name.as_bytes());
        out.extend_from_slice(&self.prev_hash);
        Ok(out)
    }

    /// Reads a roster to the end of `r`, refusing what [`Roster::fault`]
    /// names before it allocates for it.
    fn read(mut r: Reader<'_>, version: u32) -> Result<Self, Error> {
        let admin = PeerId::from_bytes(r.array()?);
        let n = usize::from(r.u16()?);
        if n > MAX_MEMBERS {
            return Err(Error::Malformed("group roster: too many members"));
        }
        let mut members = Vec::with_capacity(n);
        for _ in 0..n {
            members.push(PeerId::from_bytes(r.array()?));
        }
        let name_len = usize_from(r.u32()?);
        if name_len > MAX_NAME_BYTES {
            return Err(Error::Malformed("group roster: name too long"));
        }
        let name = core::str::from_utf8(r.take(name_len)?)
            .map_err(|_| Error::Malformed("group roster: name is not UTF-8"))?
            .to_owned();
        let prev_hash = *r.array::<32>()?;
        r.finish()?;
        let roster = Roster {
            admin,
            members,
            name,
            prev_hash,
        };
        match roster.fault(version) {
            Some(why) => Err(Error::Malformed(why)),
            None => Ok(roster),
        }
    }
}

/// The hash that names `roster` as version `version` of group `gid`:
/// SHA-256 over the label, the group, the version and the roster as a body
/// carries it. `Invalid` for a roster that breaks a rule, which has no hash.
pub fn roster_hash(gid: &GroupId, version: u32, roster: &Roster) -> Result<[u8; 32], Error> {
    if let Some(why) = roster.fault(version) {
        return Err(Error::Invalid(why));
    }
    Ok(hash_wire(gid, version, &roster.wire()?))
}

fn hash_wire(gid: &GroupId, version: u32, roster: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(ROSTER_LABEL);
    h.update(gid.as_bytes());
    h.update(version.to_be_bytes());
    h.update(roster);
    h.finalize().into()
}

/// What a group message says: words or a file, never anything else.
#[derive(Debug)]
pub enum GroupMessage {
    /// Words.
    Text(String),
    /// A file, named by its pointer.
    Media(MediaPointer),
}

/// What a group body is for.
#[derive(Debug)]
pub enum GroupContent {
    /// Something said to the group.
    Message(GroupMessage),
    /// The roster at this body's version, stated by its admin.
    Roster(Roster),
    /// The sender leaves the group.
    Leave,
}

/// One body sealed for one member of a group.
#[derive(Debug)]
pub struct GroupBody {
    /// The group.
    pub gid: GroupId,
    /// Which roster: the one carried, or the one the sender held. From 1.
    pub version: u32,
    /// The hash of that roster.
    pub roster_hash: [u8; 32],
    /// The sender's count of what it has sent to this group.
    pub seq: u32,
    /// The message, roster or leave.
    pub content: GroupContent,
}

impl GroupBody {
    /// A body that states `roster` as version `version` of `gid`, under the
    /// hash that roster has. `Invalid` for a roster that breaks a rule.
    pub fn of_roster(gid: GroupId, version: u32, seq: u32, roster: Roster) -> Result<Self, Error> {
        Ok(GroupBody {
            gid,
            version,
            roster_hash: roster_hash(&gid, version, &roster)?,
            seq,
            content: GroupContent::Roster(roster),
        })
    }

    /// The body's bytes after the type byte, or `Invalid` for one a reader
    /// would refuse.
    pub fn encode(&self) -> Result<Vec<u8>, Error> {
        if self.version == 0 {
            return Err(Error::Invalid("group: versions start at 1"));
        }
        let (kind, content) = match &self.content {
            GroupContent::Message(GroupMessage::Text(text)) => (MESSAGE, text.as_bytes().to_vec()),
            GroupContent::Message(GroupMessage::Media(pointer)) => {
                let p = pointer.encode()?;
                let mut inner = Vec::with_capacity(p.len().saturating_add(2));
                inner.extend_from_slice(&[TYPED, MEDIA]);
                inner.extend_from_slice(&p);
                (MESSAGE, inner)
            }
            GroupContent::Roster(roster) => {
                if let Some(why) = roster.fault(self.version) {
                    return Err(Error::Invalid(why));
                }
                let wire = roster.wire()?;
                if hash_wire(&self.gid, self.version, &wire) != self.roster_hash {
                    return Err(Error::Invalid(
                        "group roster: the hash is not this roster's",
                    ));
                }
                (ROSTER, wire)
            }
            GroupContent::Leave => (LEAVE, Vec::new()),
        };
        let mut out = Vec::with_capacity(content.len().saturating_add(HEADER_BYTES));
        out.extend_from_slice(self.gid.as_bytes());
        out.extend_from_slice(&self.version.to_be_bytes());
        out.extend_from_slice(&self.roster_hash);
        out.extend_from_slice(&self.seq.to_be_bytes());
        out.push(kind);
        out.extend_from_slice(&content);
        Ok(out)
    }

    /// Reads the bytes after the type byte. `Ok(None)` is a body from a
    /// later version, to keep as it came: a kind this version does not know,
    /// or a message holding a body it cannot read. Everything this version
    /// knows is held to its rules, and so is the version of every kind.
    pub fn decode(bytes: &[u8]) -> Result<Option<Self>, Error> {
        let mut r = Reader::new(bytes, "group: truncated");
        let gid = GroupId(*r.array()?);
        let version = r.u32()?;
        let roster_hash = *r.array::<32>()?;
        let seq = r.u32()?;
        let kind = r.u8()?;
        if version == 0 {
            return Err(Error::Malformed("group: versions start at 1"));
        }
        let content = match kind {
            MESSAGE => match read_message(r.rest())? {
                Some(message) => GroupContent::Message(message),
                None => return Ok(None),
            },
            ROSTER => {
                let carried = r.clone().rest();
                let roster = Roster::read(r, version)?;
                if hash_wire(&gid, version, carried) != roster_hash {
                    return Err(Error::Malformed(
                        "group roster: the hash is not this roster's",
                    ));
                }
                GroupContent::Roster(roster)
            }
            LEAVE => {
                if !r.is_empty() {
                    return Err(Error::Malformed("group: a leave carries nothing"));
                }
                GroupContent::Leave
            }
            _ => return Ok(None),
        };
        Ok(Some(GroupBody {
            gid,
            version,
            roster_hash,
            seq,
            content,
        }))
    }

    /// Whether `bytes` are a group body from a later version, which
    /// [`GroupBody::decode`] keeps unread.
    pub fn is_newer(bytes: &[u8]) -> bool {
        matches!(Self::decode(bytes), Ok(None))
    }
}

/// The bytes before a group body's content: group, version, hash, count, kind.
const HEADER_BYTES: usize = 32 + 4 + 32 + 4 + 1;

/// Reads what a message holds: a body as it would travel alone, but only
/// text or media. `Ok(None)` for a typed body or a pointer from a later
/// version. A group is refused by its type byte and never read, so groups
/// nested in groups cost nothing.
fn read_message(inner: &[u8]) -> Result<Option<GroupMessage>, Error> {
    if inner.first() != Some(&TYPED) {
        return core::str::from_utf8(inner)
            .map(|t| Some(GroupMessage::Text(t.to_owned())))
            .map_err(|_| Error::Malformed("group: text is not UTF-8"));
    }
    let mut r = Reader::new(inner, "group: typed without a type");
    r.u8()?;
    match r.u8()? {
        RESERVED => Err(Error::Malformed("group: reserved type")),
        OPEN => Err(Error::Malformed("group: an open is not a message")),
        GROUP => Err(Error::Malformed("group: a group inside a group")),
        MEDIA => {
            let rest = r.rest();
            if MediaPointer::is_newer(rest) {
                Ok(None)
            } else {
                MediaPointer::decode(rest).map(|p| Some(GroupMessage::Media(p)))
            }
        }
        _ => Ok(None),
    }
}
