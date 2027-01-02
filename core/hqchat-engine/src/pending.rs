//! The room for frames kept sealed until the unlock, and who uses it.
//!
//! Nothing can be opened while locked, so a frame is counted by what its
//! topic vouches for: a frame on a conversation topic or a group's mailbox
//! is its sender's, and a first contact on the inbox, which names whoever its
//! writer chose, is counted under the name it claims. Each has a share, so
//! one sender, or one name, never takes the room of the others.
//!
//! The store is listed once to learn how many frames it holds, and counted
//! from here afterwards. The shares are known for this run only: after a
//! restart every frame already kept counts in the total and in no share.

use std::collections::HashMap;

use hqchat_protocol::PeerId;

/// Frames kept for the unlock in all, and from one sender.
pub(crate) const MAX_FRAMES: usize = 1000;
pub(crate) const MAX_FRAMES_EACH: usize = 250;
/// How many of them may be first contacts, and under one name.
pub(crate) const MAX_INITS: usize = 64;
pub(crate) const MAX_INITS_EACH: usize = 4;

/// What a frame is counted as.
pub(crate) enum Counted<'a> {
    /// A frame whose topic vouches for its sender.
    From(&'a PeerId),
    /// A first contact in this name.
    Init(&'a PeerId),
    /// A frame on a topic that names nobody.
    Unnamed,
}

/// Why a frame has no room.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Full {
    /// Too many first contacts, in all or under this name: its writer sends
    /// a first contact again, so it is dropped.
    Inits,
    /// Too many frames, in all or from this sender: a message is sent once,
    /// so the frame stays with the broker.
    Frames,
}

#[derive(Default)]
pub(crate) struct Pending {
    /// The frames in the store, once counted.
    total: Option<usize>,
    by_sender: HashMap<PeerId, usize>,
    inits: usize,
    inits_by_name: HashMap<PeerId, usize>,
    /// A frame was left with the broker for want of room.
    left: bool,
}

impl Pending {
    /// Whether the frames in the store were counted since the last drain.
    pub fn counted(&self) -> bool {
        self.total.is_some()
    }

    /// The store holds `frames` of them.
    pub fn count(&mut self, frames: usize) {
        self.total = Some(frames);
    }

    /// Whether one more frame fits, as `what`.
    pub fn room(&self, what: &Counted<'_>) -> Result<(), Full> {
        let of =
            |counts: &HashMap<PeerId, usize>, who: &PeerId| counts.get(who).copied().unwrap_or(0);
        if let Counted::Init(name) = what
            && (self.inits >= MAX_INITS || of(&self.inits_by_name, name) >= MAX_INITS_EACH)
        {
            return Err(Full::Inits);
        }
        if self.total.unwrap_or(0) >= MAX_FRAMES {
            return Err(Full::Frames);
        }
        match what {
            Counted::From(sender) if of(&self.by_sender, sender) >= MAX_FRAMES_EACH => {
                Err(Full::Frames)
            }
            _ => Ok(()),
        }
    }

    /// One more frame was kept, as `what`.
    pub fn add(&mut self, what: &Counted<'_>) {
        let one_more = |n: &mut usize| *n = n.saturating_add(1);
        one_more(self.total.get_or_insert(0));
        match what {
            Counted::From(sender) => one_more(self.by_sender.entry((*sender).clone()).or_insert(0)),
            Counted::Init(name) => {
                one_more(&mut self.inits);
                one_more(self.inits_by_name.entry((*name).clone()).or_insert(0));
            }
            Counted::Unnamed => {}
        }
    }

    /// A frame was left with the broker for want of room.
    pub fn leave(&mut self) {
        self.left = true;
    }

    /// The frames were opened, or some of them: nothing is known of the
    /// store until it is counted again. Says whether a frame was left with
    /// the broker meanwhile.
    pub fn drained(&mut self) -> bool {
        std::mem::take(self).left
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn peer(byte: &str) -> PeerId {
        PeerId::parse(&byte.repeat(32)).unwrap()
    }

    fn fill(p: &mut Pending, what: &Counted<'_>) -> usize {
        let mut kept = 0;
        while p.room(what).is_ok() {
            p.add(what);
            kept += 1;
        }
        kept
    }

    #[test]
    fn one_sender_fills_its_share_and_the_next_still_has_room() {
        let (ana, bo) = (peer("a1"), peer("b2"));
        let mut p = Pending::default();
        assert!(!p.counted());
        p.count(0);
        assert!(p.counted());
        assert_eq!(fill(&mut p, &Counted::From(&ana)), MAX_FRAMES_EACH);
        assert_eq!(p.room(&Counted::From(&ana)), Err(Full::Frames));
        assert_eq!(p.room(&Counted::From(&bo)), Ok(()));
        assert_eq!(p.room(&Counted::Unnamed), Ok(()));
        assert_eq!(p.room(&Counted::Init(&ana)), Ok(()));
    }

    #[test]
    fn the_room_in_all_is_bounded_whoever_fills_it() {
        let mut p = Pending::default();
        // What a run before this one kept counts in the total alone.
        p.count(MAX_FRAMES - 10);
        assert_eq!(fill(&mut p, &Counted::From(&peer("a1"))), 10);
        for what in [
            Counted::From(&peer("b2")),
            Counted::Unnamed,
            Counted::Init(&peer("c3")),
        ] {
            assert_eq!(p.room(&what), Err(Full::Frames));
        }
        let mut unnamed = Pending::default();
        assert_eq!(fill(&mut unnamed, &Counted::Unnamed), MAX_FRAMES);
    }

    #[test]
    fn first_contacts_are_bounded_under_one_name_and_in_all() {
        let mut p = Pending::default();
        assert_eq!(fill(&mut p, &Counted::Init(&peer("a1"))), MAX_INITS_EACH);
        assert_eq!(p.room(&Counted::Init(&peer("a1"))), Err(Full::Inits));
        // The name's own frames are another count.
        assert_eq!(p.room(&Counted::From(&peer("a1"))), Ok(()));
        let mut names = 1;
        while p
            .room(&Counted::Init(&peer(&format!("{names:02x}"))))
            .is_ok()
        {
            fill(&mut p, &Counted::Init(&peer(&format!("{names:02x}"))));
            names += 1;
        }
        assert_eq!(names, MAX_INITS / MAX_INITS_EACH);
        assert_eq!(p.room(&Counted::Init(&peer("ff"))), Err(Full::Inits));
    }

    #[test]
    fn a_drain_forgets_the_counts_and_says_whether_a_frame_was_left() {
        let ana = peer("a1");
        let mut p = Pending::default();
        fill(&mut p, &Counted::From(&ana));
        assert!(!p.drained(), "nothing was left");
        assert!(!p.counted());
        assert_eq!(p.room(&Counted::From(&ana)), Ok(()));
        p.leave();
        assert!(p.drained());
        assert!(!p.drained());
    }
}
