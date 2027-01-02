//! Where each chat's messages are kept, remembered while the process runs.
//!
//! A message is one key of the store, `msg/<chat>/<time>/<message tag>`, and
//! the store can only list keys by prefix. A listing walks every message of
//! the chat, so the engine lists a chat once, on the first question about
//! it, and answers the rest from here: which slot a message id has, the
//! slots in order, a page of them. Every message the engine keeps or removes
//! afterwards is noted here too, so the store is never listed for that chat
//! again. Only the engine writes these keys.
//!
//! Nothing here is secret beyond the keys themselves, which the store shows
//! to whoever can list it: a key holds a time and two keyed tags.

use std::collections::{BTreeSet, HashMap};

/// The slots of one chat.
#[derive(Default)]
pub(crate) struct ChatSlots {
    /// Every slot, in the store's order: by time, then tag.
    ordered: BTreeSet<String>,
    /// Message tag to slot. A message kept under two times has two slots,
    /// and is found at the earlier one, as a search of the listing finds it.
    by_tag: HashMap<String, String>,
}

/// The tag a slot ends with: what follows its last `/`.
fn tag_of(slot: &str) -> &str {
    slot.rsplit_once('/').map_or(slot, |(_, tag)| tag)
}

impl ChatSlots {
    /// From a listing of the chat's prefix.
    pub fn of(listed: Vec<String>) -> Self {
        let mut slots = Self::default();
        for slot in listed {
            slots.add(slot);
        }
        slots
    }

    /// Notes a slot that now holds a message.
    pub fn add(&mut self, slot: String) {
        let earlier = self
            .by_tag
            .get(tag_of(&slot))
            .is_some_and(|held| *held <= slot);
        if !earlier {
            self.by_tag.insert(tag_of(&slot).to_owned(), slot.clone());
        }
        self.ordered.insert(slot);
    }

    /// Notes a slot that holds nothing any more.
    pub fn remove(&mut self, slot: &str) {
        if !self.ordered.remove(slot) {
            return;
        }
        let tag = tag_of(slot);
        if self.by_tag.get(tag).is_some_and(|held| held == slot) {
            // Another slot of the same message, if there is one, takes its place.
            match self.ordered.iter().find(|other| tag_of(other) == tag) {
                Some(other) => self.by_tag.insert(tag.to_owned(), other.clone()),
                None => self.by_tag.remove(tag),
            };
        }
    }

    /// The slot of the message with this tag.
    pub fn slot_of(&self, tag: &str) -> Option<&String> {
        self.by_tag.get(tag)
    }

    /// Every slot, oldest first.
    pub fn all(&self) -> Vec<String> {
        self.ordered.iter().cloned().collect()
    }

    /// The `limit` latest slots that sort before `cut`, oldest first; all of
    /// the chat counts when there is no cut.
    pub fn page(&self, cut: Option<&str>, limit: usize) -> Vec<String> {
        let mut page: Vec<String> = match cut {
            Some(cut) => self
                .ordered
                .iter()
                .rev()
                .skip_while(|slot| slot.as_str() >= cut)
                .take(limit)
                .cloned()
                .collect(),
            None => self.ordered.iter().rev().take(limit).cloned().collect(),
        };
        page.reverse();
        page
    }
}

/// The chats listed so far, by the prefix of their slots.
#[derive(Default)]
pub(crate) struct Slots {
    chats: HashMap<String, ChatSlots>,
}

impl Slots {
    /// The slots under `prefix`, listed with `list` the first time only.
    pub fn chat(&mut self, prefix: &str, list: impl FnOnce() -> Vec<String>) -> &mut ChatSlots {
        self.chats
            .entry(prefix.to_owned())
            .or_insert_with(|| ChatSlots::of(list()))
    }

    /// The slots under `prefix` when the chat was listed already: a chat
    /// nobody asked about yet is listed later, with whatever it holds then.
    pub fn listed(&mut self, prefix: &str) -> Option<&mut ChatSlots> {
        self.chats.get_mut(prefix)
    }

    /// Forgets a chat whose slots were all removed.
    pub fn forget(&mut self, prefix: &str) {
        self.chats.remove(prefix);
    }

    /// Forgets every chat: the store was emptied, or is read under other names.
    pub fn clear(&mut self) {
        self.chats.clear();
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn slot(at: u32, tag: &str) -> String {
        format!("msg/chat/{at:020}/{tag}")
    }

    #[test]
    fn slots_stay_in_the_stores_order_and_are_found_by_tag() {
        let mut chat = ChatSlots::of(vec![slot(10, "b"), slot(20, "a")]);
        chat.add(slot(5, "c"));
        chat.add(slot(20, "a"));
        assert_eq!(chat.all(), vec![slot(5, "c"), slot(10, "b"), slot(20, "a")]);
        assert_eq!(chat.slot_of("a"), Some(&slot(20, "a")));
        assert_eq!(chat.slot_of("missing"), None);
    }

    #[test]
    fn a_page_is_the_latest_before_the_cut_oldest_first() {
        let chat = ChatSlots::of((1..=5).map(|at| slot(at, "t")).collect());
        let cut = slot(4, "");
        assert_eq!(chat.page(Some(&cut), 2), vec![slot(2, "t"), slot(3, "t")]);
        assert_eq!(chat.page(None, 2), vec![slot(4, "t"), slot(5, "t")]);
        assert_eq!(chat.page(None, 50).len(), 5);
        assert!(chat.page(Some(&slot(1, "")), 50).is_empty());
        assert!(chat.page(None, 0).is_empty());
    }

    #[test]
    fn a_message_with_two_slots_is_found_at_the_earlier_and_then_at_the_one_left() {
        let mut chat = ChatSlots::of(vec![slot(30, "m")]);
        chat.add(slot(10, "m"));
        chat.add(slot(20, "m"));
        assert_eq!(chat.slot_of("m"), Some(&slot(10, "m")));
        chat.remove(&slot(10, "m"));
        assert_eq!(chat.slot_of("m"), Some(&slot(20, "m")));
        chat.remove(&slot(30, "m"));
        assert_eq!(chat.slot_of("m"), Some(&slot(20, "m")));
        chat.remove(&slot(20, "m"));
        chat.remove(&slot(20, "m"));
        assert_eq!(chat.slot_of("m"), None);
        assert!(chat.all().is_empty());
    }

    #[test]
    fn a_chat_is_listed_the_first_time_only() {
        let mut slots = Slots::default();
        assert!(slots.listed("msg/chat/").is_none());
        assert_eq!(
            slots.chat("msg/chat/", || vec![slot(1, "a")]).all().len(),
            1
        );
        assert_eq!(slots.chat("msg/chat/", Vec::new).all().len(), 1);
        slots.listed("msg/chat/").unwrap().add(slot(2, "b"));
        assert_eq!(slots.chat("msg/chat/", Vec::new).all().len(), 2);
        slots.forget("msg/chat/");
        assert!(slots.chat("msg/chat/", Vec::new).all().is_empty());
        slots.chat("msg/other/", || vec![slot(1, "a")]);
        slots.clear();
        assert!(slots.listed("msg/other/").is_none());
    }
}
