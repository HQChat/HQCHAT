//! Media blobs and pointers: what a sender seals and uploads, what travels in
//! a ratchet message, and everything a receiver must refuse.

use hqchat_protocol::media::{
    self, BlobRef, FileSecret, HEADER_BYTES, MediaKind, MediaPointer, Opener, SEGMENT_BYTES,
    TAG_BYTES,
};
use hqchat_protocol::{Entropy, Error, OsEntropy};

/// Yields 0, 1, 2, … so a test's secret is known and its blob reproducible.
struct Counting(u8);

impl Entropy for Counting {
    fn fill(&mut self, buf: &mut [u8]) -> Result<(), Error> {
        for b in buf {
            *b = self.0;
            self.0 = self.0.wrapping_add(1);
        }
        Ok(())
    }
}

/// A small deterministic generator (xorshift64*), so failures reproduce.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_f491_4f6c_dd1d)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn bytes(&mut self, n: usize) -> Vec<u8> {
        (0..n).map(|_| self.next() as u8).collect()
    }
    fn some_bytes(&mut self, most: usize) -> Vec<u8> {
        let n = self.below(most);
        self.bytes(n)
    }
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).into()
}

fn blob_ref(blob: &[u8], segments: u32) -> BlobRef {
    BlobRef {
        hash: sha256(blob),
        blob_len: blob.len() as u64,
        segments,
    }
}

fn content(len: usize) -> Vec<u8> {
    Rng(len as u64 + 1).bytes(len)
}

// ---- Padmé -----------------------------------------------------------------

#[test]
fn padme_matches_reference_values() {
    for (len, padded) in [
        (0, 0),
        (1, 1),
        (2, 2),
        (3, 3),
        (5, 5),
        (9, 10),
        (1000, 1024),
        (1025, 1088),
        (65_544, 67_584),
    ] {
        assert_eq!(media::padme(len).unwrap(), padded, "padme({len})");
    }
}

#[test]
fn padme_never_shrinks_is_idempotent_and_costs_at_most_twelve_percent() {
    let mut lens: Vec<usize> = (0..20_000).collect();
    lens.extend((0..40).map(|shift| 1usize << shift));
    lens.extend((1..40).map(|shift| (1usize << shift) + 1));
    for len in lens {
        let p = media::padme(len).unwrap();
        assert!(p >= len, "padme({len}) = {p}");
        assert_eq!(media::padme(p).unwrap(), p, "padme(padme({len}))");
        assert!(
            (p - len) * 100 <= len * 12,
            "padme({len}) = {p} costs more than 12%"
        );
    }
}

#[test]
fn padme_refuses_a_length_it_cannot_round_up() {
    assert!(media::padme(usize::MAX).is_err());
}

// ---- Sealing and opening ----------------------------------------------------

#[test]
fn every_size_round_trips() {
    for len in [
        0,
        1,
        7,
        SEGMENT_BYTES - 9,
        SEGMENT_BYTES - 8,
        SEGMENT_BYTES,
        SEGMENT_BYTES + 1,
        3 * SEGMENT_BYTES + 5,
        300_000,
    ] {
        let plain = content(len);
        let (secret, sealed) = media::seal(&plain, &mut OsEntropy).unwrap();
        let opened = media::open(&sealed.blob, &secret, &sealed.blob_ref()).unwrap();
        assert_eq!(opened.as_slice(), plain.as_slice(), "len {len}");
    }
}

#[test]
fn the_blob_size_follows_from_the_padme_class() {
    for len in [0, 100, SEGMENT_BYTES, 200_000] {
        let (_, sealed) = media::seal(&content(len), &mut OsEntropy).unwrap();
        let padded = media::padme(8 + len).unwrap();
        let segments = padded.div_ceil(SEGMENT_BYTES);
        assert_eq!(sealed.segments as usize, segments, "len {len}");
        assert_eq!(
            sealed.blob.len(),
            HEADER_BYTES + padded + segments * TAG_BYTES,
            "len {len}"
        );
        assert_eq!(sealed.hash, sha256(&sealed.blob));
    }
}

#[test]
fn lengths_in_one_padme_class_give_blobs_of_one_size() {
    let (_, a) = media::seal(&content(1000), &mut OsEntropy).unwrap();
    let (_, b) = media::seal(&content(1010), &mut OsEntropy).unwrap();
    assert_eq!(a.blob.len(), b.blob.len());
}

#[test]
fn each_seal_draws_a_fresh_secret() {
    let plain = content(500);
    let (s1, a) = media::seal(&plain, &mut OsEntropy).unwrap();
    let (s2, b) = media::seal(&plain, &mut OsEntropy).unwrap();
    assert_ne!(s1.as_bytes(), s2.as_bytes());
    assert_ne!(a.blob, b.blob);
}

#[test]
fn a_seal_is_reproducible_from_its_entropy() {
    let plain = content(70_000);
    let (s1, a) = media::seal(&plain, &mut Counting(0)).unwrap();
    let (s2, b) = media::seal(&plain, &mut Counting(0)).unwrap();
    assert_eq!(s1.as_bytes(), s2.as_bytes());
    assert_eq!(a.blob, b.blob);
}

#[test]
fn the_wrong_secret_is_refused() {
    let (_, sealed) = media::seal(&content(1000), &mut OsEntropy).unwrap();
    let other = FileSecret::from_bytes([7; 32]);
    assert_eq!(
        media::open(&sealed.blob, &other, &sealed.blob_ref()).err(),
        Some(Error::Authentication)
    );
}

#[test]
fn any_changed_byte_is_refused() {
    let (secret, sealed) = media::seal(&content(300), &mut OsEntropy).unwrap();
    for i in 0..sealed.blob.len() {
        let mut blob = sealed.blob.clone();
        blob[i] ^= 0x01;
        assert!(
            media::open(&blob, &secret, &sealed.blob_ref()).is_err(),
            "a flip at byte {i} was accepted"
        );
        // The same flip still fails when the pointer is made to match the
        // tampered bytes: the AEAD, the header or the commitment catches it.
        assert!(
            media::open(&blob, &secret, &blob_ref(&blob, sealed.segments)).is_err(),
            "a flip at byte {i} passed with a matching hash"
        );
    }
}

#[test]
fn a_length_that_differs_from_the_pointer_is_refused() {
    let (secret, sealed) = media::seal(&content(300), &mut OsEntropy).unwrap();
    let mut longer = sealed.blob.clone();
    longer.push(0);
    assert!(media::open(&longer, &secret, &sealed.blob_ref()).is_err());
    assert!(media::open(&longer, &secret, &blob_ref(&longer, sealed.segments)).is_err());
    let shorter = &sealed.blob[..sealed.blob.len() - 1];
    assert!(media::open(shorter, &secret, &blob_ref(shorter, sealed.segments)).is_err());
}

/// The blob split into its header and sealed segments.
fn split(blob: &[u8], segments: u32) -> (Vec<u8>, Vec<Vec<u8>>) {
    let header = blob[..HEADER_BYTES].to_vec();
    let body = &blob[HEADER_BYTES..];
    let full = SEGMENT_BYTES + TAG_BYTES;
    let mut out = Vec::new();
    for i in 0..segments as usize {
        let start = i * full;
        let end = (start + full).min(body.len());
        out.push(body[start..end].to_vec());
    }
    (header, out)
}

fn join(header: &[u8], segments: &[Vec<u8>]) -> Vec<u8> {
    let mut blob = header.to_vec();
    for s in segments {
        blob.extend_from_slice(s);
    }
    blob
}

#[test]
fn reordered_dropped_or_relabelled_segments_are_refused() {
    let (secret, sealed) = media::seal(&content(3 * SEGMENT_BYTES), &mut OsEntropy).unwrap();
    assert_eq!(sealed.segments, 4);
    let (header, segs) = split(&sealed.blob, sealed.segments);

    let mut swapped = segs.clone();
    swapped.swap(0, 1);
    let blob = join(&header, &swapped);
    assert!(
        media::open(&blob, &secret, &blob_ref(&blob, 4)).is_err(),
        "swapped"
    );

    // Drop the last segment and shorten the header's stream length to match:
    // the header is every segment's AAD, so the edit fails the first segment.
    let mut header3 = header.clone();
    header3[5..13].copy_from_slice(&(3 * SEGMENT_BYTES as u64).to_be_bytes());
    let blob = join(&header3, &segs[..3]);
    assert!(
        media::open(&blob, &secret, &blob_ref(&blob, 3)).is_err(),
        "dropped"
    );

    // A full middle segment cannot pass as the last: the last-segment flag
    // is in the nonce.
    let opener = Opener::new(&header, &secret).unwrap();
    assert!(opener.open_segment(3, &segs[2]).is_err(), "relabelled");
    assert!(opener.open_segment(1, &segs[0]).is_err(), "moved");
}

#[test]
fn a_header_from_another_secret_is_refused_before_any_segment() {
    let (_, a) = media::seal(&content(100), &mut OsEntropy).unwrap();
    let (secret_b, _) = media::seal(&content(100), &mut OsEntropy).unwrap();
    assert_eq!(
        Opener::new(&a.blob[..HEADER_BYTES], &secret_b).err(),
        Some(Error::Authentication),
        "the commitment must not match another file's secret"
    );
}

#[test]
fn segments_open_one_by_one_like_the_whole_blob() {
    let plain = content(2 * SEGMENT_BYTES + 1234);
    let (secret, sealed) = media::seal(&plain, &mut OsEntropy).unwrap();
    let opener = Opener::new(&sealed.blob, &secret).unwrap();
    assert_eq!(opener.segments(), sealed.segments);
    let mut padded = Vec::new();
    for i in 0..opener.segments() {
        let (start, len) = opener.sealed_segment_range(i).unwrap();
        let start = start as usize;
        let seg = &sealed.blob[start..start + len];
        padded.extend_from_slice(&opener.open_segment(i, seg).unwrap());
    }
    assert!(opener.sealed_segment_range(opener.segments()).is_err());
    let len = u64::from_be_bytes(padded[..8].try_into().unwrap()) as usize;
    assert_eq!(len, plain.len());
    assert_eq!(&padded[8..8 + len], plain.as_slice());
    assert!(padded[8 + len..].iter().all(|&b| b == 0));
}

#[test]
fn random_and_mutated_blobs_never_panic_and_never_open() {
    let (secret, sealed) = media::seal(&content(SEGMENT_BYTES + 77), &mut OsEntropy).unwrap();
    let mut rng = Rng(0x5eed);
    for _ in 0..3_000 {
        let mut blob = sealed.blob.clone();
        match rng.below(4) {
            0 => {
                let i = rng.below(blob.len());
                blob[i] ^= 1 << rng.below(8);
            }
            1 => blob.truncate(rng.below(blob.len() + 1)),
            2 => blob.extend(rng.some_bytes(64)),
            _ => blob = rng.some_bytes(512),
        }
        let segments = rng.below(4) as u32;
        let r = blob_ref(&blob, segments);
        if blob != sealed.blob {
            assert!(media::open(&blob, &secret, &r).is_err());
        }
        let _ = Opener::new(&blob, &secret);
    }
}

// ---- Pointers ---------------------------------------------------------------

fn pointer() -> MediaPointer {
    let (secret, sealed) = media::seal(&content(5000), &mut Counting(9)).unwrap();
    MediaPointer {
        kind: MediaKind::Image,
        blob_id: [0x11; 32],
        secret,
        blob: sealed.blob_ref(),
        delete_token: [0x22; 32].into(),
        width: 1600,
        height: 1200,
        duration_ms: 0,
        preview: vec![1, 2, 3, 4, 5],
        name: "holiday.jpg".to_owned(),
    }
}

#[test]
fn a_pointer_round_trips() {
    let p = pointer();
    let bytes = p.encode().unwrap();
    let q = MediaPointer::decode(&bytes).unwrap();
    assert_eq!(q.kind, p.kind);
    assert_eq!(q.blob_id, p.blob_id);
    assert_eq!(q.secret.as_bytes(), p.secret.as_bytes());
    assert_eq!(q.blob, p.blob);
    assert_eq!(*q.delete_token, *p.delete_token);
    assert_eq!((q.width, q.height, q.duration_ms), (1600, 1200, 0));
    assert_eq!(q.preview, p.preview);
    assert_eq!(q.name, p.name);
    assert_eq!(q.encode().unwrap(), bytes);
}

#[test]
fn every_kind_round_trips() {
    for kind in [
        MediaKind::Image,
        MediaKind::Video,
        MediaKind::Audio,
        MediaKind::Document,
        MediaKind::Text,
    ] {
        let mut p = pointer();
        p.kind = kind;
        let q = MediaPointer::decode(&p.encode().unwrap()).unwrap();
        assert_eq!(q.kind, kind);
    }
}

#[test]
fn a_pointer_that_cannot_be_encoded_is_refused() {
    let mut p = pointer();
    p.preview = vec![0; media::MAX_PREVIEW_BYTES + 1];
    assert!(p.encode().is_err(), "preview too long");

    let mut p = pointer();
    p.name = "n".repeat(media::MAX_NAME_BYTES + 1);
    assert!(p.encode().is_err(), "name too long");

    for name in ["a/b.jpg", "a\\b.jpg", "gpj\u{202e}.exe", "tab\there"] {
        let mut p = pointer();
        p.name = name.to_owned();
        assert!(p.encode().is_err(), "name {name:?}");
    }

    let mut p = pointer();
    p.width = media::MAX_DIMENSION + 1;
    assert!(p.encode().is_err(), "too wide");

    let mut p = pointer();
    p.blob.segments = 0;
    assert!(p.encode().is_err(), "no segments");

    let mut p = pointer();
    p.blob.blob_len += 1;
    assert!(
        p.encode().is_err(),
        "a length no blob of that many segments has"
    );
}

#[test]
fn a_malformed_pointer_is_refused() {
    let good = pointer().encode().unwrap();

    let mut b = good.clone();
    b[0] = 2;
    assert!(MediaPointer::decode(&b).is_err(), "unknown version");

    let mut b = good.clone();
    b[1] = 0;
    assert!(MediaPointer::decode(&b).is_err(), "unknown kind");

    let mut b = good.clone();
    b.push(0);
    assert!(MediaPointer::decode(&b).is_err(), "trailing byte");

    let mut b = good.clone();
    let name_at = b.len() - "holiday.jpg".len();
    b[name_at] = 0xff;
    assert!(
        MediaPointer::decode(&b).is_err(),
        "a name that is not UTF-8"
    );

    for cut in 0..good.len() {
        assert!(MediaPointer::decode(&good[..cut]).is_err(), "cut at {cut}");
    }
}

#[test]
fn mutated_pointers_never_panic_and_reencode_to_what_they_read() {
    let good = pointer().encode().unwrap();
    let mut rng = Rng(0xfeed);
    for _ in 0..5_000 {
        let mut b = good.clone();
        match rng.below(4) {
            0 => {
                let i = rng.below(b.len());
                b[i] ^= 1 << rng.below(8);
            }
            1 => b.truncate(rng.below(b.len() + 1)),
            2 => b.extend(rng.some_bytes(16)),
            _ => b = rng.some_bytes(300),
        }
        if let Ok(p) = MediaPointer::decode(&b) {
            assert_eq!(p.encode().unwrap(), b);
        }
    }
}

#[test]
fn debug_output_never_shows_the_secret_or_the_delete_token() {
    let p = pointer();
    let shown = format!("{p:?}");
    assert!(!shown.contains(&hex::encode(p.secret.as_bytes())));
    assert!(!shown.contains(&format!("{:?}", p.secret.as_bytes())));
    assert!(!shown.contains(&hex::encode(*p.delete_token)));
    assert!(!format!("{:?}", p.secret).contains(&hex::encode(p.secret.as_bytes())));
}

#[test]
fn a_pointer_opens_its_blob() {
    let plain = content(9000);
    let (secret, sealed) = media::seal(&plain, &mut OsEntropy).unwrap();
    let p = MediaPointer {
        secret,
        blob: sealed.blob_ref(),
        ..pointer()
    };
    let q = MediaPointer::decode(&p.encode().unwrap()).unwrap();
    let opened = media::open(&sealed.blob, &q.secret, &q.blob).unwrap();
    assert_eq!(opened.as_slice(), plain.as_slice());
}
