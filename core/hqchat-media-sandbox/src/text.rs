//! Text files (txt, md, csv, json, code) are shown as plain text. Cleaning
//! takes out what could make the displayed text differ from what it reads
//! as: controls that move the cursor or the reading direction, characters
//! that hide or annotate text, and runs that stall a text renderer.
//!
//! - The input must be UTF-8; anything else is refused, not repaired.
//! - Line ends become `\n`: CR LF, a lone CR, U+0085, U+2028 and U+2029.
//! - Removed: C0 controls other than tab and line feed, DEL, C1 controls,
//!   the bidirectional controls (U+061C, U+200E, U+200F, U+202A–U+202E,
//!   U+2066–U+2069), U+FEFF (a byte order mark anywhere), and the
//!   interlinear annotation characters (U+FFF9–U+FFFB).
//! - Combining diacritics (U+0300–U+036F, U+1AB0–U+1AFF, U+1DC0–U+1DFF,
//!   U+20D0–U+20FF, U+FE20–U+FE2F) stack at most [`MAX_MARKS`] on one
//!   character; the rest of a run is removed. Other scripts' marks are left
//!   alone.
//! - A line holds at most [`MAX_LINE_CHARS`] characters (diacritics not
//!   counted); a longer one is broken with a line feed.
//! - The cleaned text is at most [`MAX_TEXT_BYTES`].
//!
//! Zero-width joiners and non-joiners stay: emoji sequences and several
//! scripts need them.

/// The largest text file sent or shown, after cleaning.
pub const MAX_TEXT_BYTES: usize = 1024 * 1024;

/// The most combining diacritics kept on one character.
pub const MAX_MARKS: usize = 4;

/// The most characters on one line, diacritics not counted.
pub const MAX_LINE_CHARS: usize = 10_000;

/// Why text was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextError {
    /// Not UTF-8.
    NotUtf8,
    /// Over [`MAX_TEXT_BYTES`] once cleaned, or far over it to begin with.
    TooLarge,
}

impl From<TextError> for crate::frame::JobError {
    fn from(e: TextError) -> Self {
        match e {
            TextError::NotUtf8 => Self::Corrupt,
            TextError::TooLarge => Self::TooLarge,
        }
    }
}

/// The cleaned text.
pub fn clean(input: &[u8]) -> Result<String, TextError> {
    // Line ends can halve in cleaning, but nothing shrinks more than that
    // in text anyone sends.
    if input.len() > MAX_TEXT_BYTES.saturating_mul(2) {
        return Err(TextError::TooLarge);
    }
    let text = std::str::from_utf8(input).map_err(|_| TextError::NotUtf8)?;
    let mut out = String::with_capacity(text.len());
    let mut line = Line::default();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        let c = match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                '\n'
            }
            '\u{85}' | '\u{2028}' | '\u{2029}' => '\n',
            c if removed(c) => continue,
            c => c,
        };
        match line.admit(c) {
            Admit::Keep => out.push(c),
            Admit::BreakFirst => {
                out.push('\n');
                out.push(c);
            }
            Admit::Drop => {}
        }
    }
    if out.len() > MAX_TEXT_BYTES {
        return Err(TextError::TooLarge);
    }
    Ok(out)
}

/// The longest [`clean`] can make text of `input_len` bytes: the line
/// breaks it adds, one per [`MAX_LINE_CHARS`] characters at most.
pub fn max_cleaned_len(input_len: usize) -> usize {
    input_len
        .saturating_add(input_len.checked_div(MAX_LINE_CHARS).unwrap_or(0))
        .saturating_add(1)
}

/// Whether `bytes` are text that [`clean`] would leave as it is. The app
/// checks a worker's answer with this.
pub fn is_clean(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let mut line = Line::default();
    bytes.len() <= MAX_TEXT_BYTES
        && text.chars().all(|c| {
            !removed(c)
                && !matches!(c, '\r' | '\u{85}' | '\u{2028}' | '\u{2029}')
                && line.admit(c) == Admit::Keep
        })
}

/// The current line, as far as the caps are concerned.
#[derive(Default)]
struct Line {
    chars: usize,
    marks: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Admit {
    Keep,
    BreakFirst,
    Drop,
}

impl Line {
    fn admit(&mut self, c: char) -> Admit {
        if c == '\n' {
            *self = Self::default();
            return Admit::Keep;
        }
        if diacritic(c) {
            if self.marks >= MAX_MARKS {
                return Admit::Drop;
            }
            self.marks = self.marks.saturating_add(1);
            return Admit::Keep;
        }
        self.marks = 0;
        if self.chars >= MAX_LINE_CHARS {
            self.chars = 1;
            return Admit::BreakFirst;
        }
        self.chars = self.chars.saturating_add(1);
        Admit::Keep
    }
}

fn diacritic(c: char) -> bool {
    matches!(c,
        '\u{300}'..='\u{36f}'
        | '\u{1ab0}'..='\u{1aff}'
        | '\u{1dc0}'..='\u{1dff}'
        | '\u{20d0}'..='\u{20ff}'
        | '\u{fe20}'..='\u{fe2f}'
    )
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
    fn stacked_diacritics_are_capped() {
        let zalgo = format!("a{}b", "\u{301}".repeat(40));
        let want = format!("a{}b", "\u{301}".repeat(MAX_MARKS));
        assert_eq!(clean(zalgo.as_bytes()).unwrap(), want);
        assert!(!is_clean(zalgo.as_bytes()));
        assert!(is_clean(want.as_bytes()));
        // Vietnamese stacks two; Devanagari vowel signs are not diacritics here.
        for kept in [
            "e\u{302}\u{301}",
            "\u{915}\u{93f}\u{902}\u{94d}\u{94d}\u{94d}\u{94d}\u{94d}",
        ] {
            assert_eq!(clean(kept.as_bytes()).unwrap(), kept);
        }
    }

    #[test]
    fn long_lines_are_broken() {
        let long = "x".repeat(MAX_LINE_CHARS * 2 + 5);
        let cleaned = clean(long.as_bytes()).unwrap();
        let lines: Vec<_> = cleaned.split('\n').map(str::len).collect();
        assert_eq!(lines, [MAX_LINE_CHARS, MAX_LINE_CHARS, 5]);
        assert!(is_clean(cleaned.as_bytes()));
        assert!(!is_clean(long.as_bytes()));
        assert!(cleaned.len() <= max_cleaned_len(long.len()));
        // Diacritics do not count toward the line and never start one.
        let marked = format!("{}\u{301}", "x".repeat(MAX_LINE_CHARS));
        assert_eq!(clean(marked.as_bytes()).unwrap(), marked);
    }

    #[test]
    fn text_over_the_cap_is_refused() {
        // Lines of 100 bytes, to exactly the cap, then one byte more.
        let mut line = b"a".repeat(99);
        line.push(b'\n');
        let full = line.repeat(MAX_TEXT_BYTES / 100 + 1)[..MAX_TEXT_BYTES].to_vec();
        assert!(clean(&full).is_ok());
        assert_eq!(clean(&[&full[..], b"a"].concat()), Err(TextError::TooLarge));
        assert_eq!(
            clean(&vec![0; MAX_TEXT_BYTES * 2 + 1]),
            Err(TextError::TooLarge)
        );
        // CR LF halves into the cap.
        assert!(clean(&b"\r\n".repeat(MAX_TEXT_BYTES / 2)).is_ok());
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
