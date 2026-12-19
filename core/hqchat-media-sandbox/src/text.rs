//! Text files (txt, md, csv, json, code) are shown as plain text. Cleaning
//! takes out what could make the displayed text differ from what it reads
//! as: controls that move the cursor or the reading direction, and
//! characters that hide or annotate text.
//!
//! - The input must be UTF-8; anything else is refused, not repaired.
//! - Line ends become `\n`: CR LF, a lone CR, U+0085, U+2028 and U+2029.
//! - Removed: C0 controls other than tab and line feed, DEL, C1 controls,
//!   the bidirectional controls (U+061C, U+200E, U+200F, U+202A–U+202E,
//!   U+2066–U+2069), U+FEFF (a byte order mark anywhere), and the
//!   interlinear annotation characters (U+FFF9–U+FFFB).
//!
//! Zero-width joiners and non-joiners stay: emoji sequences and several
//! scripts need them.

/// Why text was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextError {
    /// Not UTF-8.
    NotUtf8,
}

/// The cleaned text, never longer than the input.
pub fn clean(input: &[u8]) -> Result<String, TextError> {
    let text = std::str::from_utf8(input).map_err(|_| TextError::NotUtf8)?;
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\u{85}' | '\u{2028}' | '\u{2029}' => out.push('\n'),
            c if removed(c) => {}
            c => out.push(c),
        }
    }
    Ok(out)
}

/// Whether `bytes` are text that [`clean`] would leave as it is. The app
/// checks a worker's answer with this.
pub fn is_clean(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes).is_ok_and(|text| {
        text.chars()
            .all(|c| !removed(c) && !matches!(c, '\r' | '\u{85}' | '\u{2028}' | '\u{2029}'))
    })
}

fn removed(c: char) -> bool {
    matches!(c,
        '\u{0}'..='\u{8}'
        | '\u{b}'..='\u{c}'
        | '\u{e}'..='\u{1f}'
        | '\u{7f}'..='\u{84}'
        | '\u{86}'..='\u{9f}'
        | '\u{61c}'
        | '\u{200e}'
        | '\u{200f}'
        | '\u{202a}'..='\u{202e}'
        | '\u{2066}'..='\u{2069}'
        | '\u{feff}'
        | '\u{fff9}'..='\u{fffb}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_text_is_unchanged() {
        let text = "Hello, world\n\tindented\n日本語 👩‍👩‍👧 ‌ok";
        assert_eq!(clean(text.as_bytes()).unwrap(), text);
        assert!(is_clean(text.as_bytes()));
    }

    #[test]
    fn line_ends_become_line_feeds() {
        assert_eq!(clean(b"a\r\nb\rc\nd").unwrap(), "a\nb\nc\nd");
        assert_eq!(
            clean("a\u{2028}b\u{2029}c\u{85}d".as_bytes()).unwrap(),
            "a\nb\nc\nd"
        );
        assert_eq!(clean(b"\r\r\n").unwrap(), "\n\n");
    }

    #[test]
    fn controls_and_direction_overrides_are_removed() {
        // "evil\u{202e}gpj.exe" displays as "evilexe.jpg".
        assert_eq!(
            clean("evil\u{202e}gpj.exe".as_bytes()).unwrap(),
            "evilgpj.exe"
        );
        assert_eq!(clean(b"a\x1b[31mb\x07c\x00").unwrap(), "a[31mbc");
        assert_eq!(
            clean("\u{feff}a\u{feff}b\u{200e}\u{2067}c\u{fffa}".as_bytes()).unwrap(),
            "abc"
        );
        assert_eq!(clean("\u{9b}x\u{7f}".as_bytes()).unwrap(), "x");
    }

    #[test]
    fn non_utf8_is_refused() {
        assert_eq!(clean(b"\xff\xfe"), Err(TextError::NotUtf8));
        assert_eq!(clean(b"ok\xc3"), Err(TextError::NotUtf8));
    }

    #[test]
    fn is_clean_matches_clean() {
        for input in [
            &b"a\rb"[..],
            b"\x1b",
            "\u{202e}".as_bytes(),
            "\u{2028}".as_bytes(),
            b"\xff",
        ] {
            assert!(!is_clean(input), "{input:?}");
            if let Ok(cleaned) = clean(input) {
                assert!(is_clean(cleaned.as_bytes()), "{input:?}");
            }
        }
    }

    #[test]
    fn every_byte_pair_cleans_to_clean_text() {
        for a in 0..=255u8 {
            for b in 0..=255u8 {
                if let Ok(cleaned) = clean(&[a, b]) {
                    assert!(is_clean(cleaned.as_bytes()), "{a:#x} {b:#x}");
                    assert!(cleaned.len() <= 2);
                }
            }
        }
    }
}
