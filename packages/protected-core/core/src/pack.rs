//! The MLS library keeps bytes as lists of numbers in JSON, close to four signs for each. The tree of a
//! full group is 14 MB and becomes 50, with each change. A record holds such lists as bytes again.
//! What comes back is the same text, sign for sign.

use crate::error::Result;
use crate::wire::{add, Reader, Writer};
use zeroize::Zeroizing;

const SIGNS: u8 = 0;
const NUMBERS: u8 = 1;
/// Shorter lists stay as they are.
const LEAST: usize = 8;

/// The bytes of a list that begins here, and where it ends. Only what is written back the same counts.
fn numbers(text: &[u8]) -> Option<(Zeroizing<Vec<u8>>, usize)> {
    let mut found = Zeroizing::new(Vec::new());
    let mut at = 0;
    loop {
        let digits = text[at..].iter().take_while(|b| b.is_ascii_digit());
        let digits = &text[at..at + digits.take(4).count()];
        if digits.is_empty() || (digits.len() > 1 && digits[0] == b'0') {
            return None;
        }
        add(
            &mut found,
            &[std::str::from_utf8(digits).ok()?.parse::<u8>().ok()?],
        );
        at += digits.len();
        match text.get(at) {
            Some(b',') => at += 1,
            Some(b']') => return (found.len() >= LEAST).then_some((found, at)),
            _ => return None,
        }
    }
}

pub fn pack(text: &[u8]) -> Zeroizing<Vec<u8>> {
    let mut out = Writer::default();
    let (mut from, mut at) = (0, 0);
    while at < text.len() {
        at += 1;
        if text[at - 1] != b'[' {
            continue;
        }
        if let Some((list, len)) = numbers(&text[at..]) {
            out = out.u8(SIGNS).vec(&text[from..at]).u8(NUMBERS).vec(&list);
            at += len;
            from = at;
        }
    }
    Zeroizing::new(out.u8(SIGNS).vec(&text[from..]).done())
}

pub fn unpack(packed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    // JSON begins with neither of the two: it was stored as it is.
    if packed.first().is_none_or(|first| *first > NUMBERS) {
        return Ok(Zeroizing::new(packed.to_vec()));
    }
    let mut r = Reader::plain(packed);
    // No byte becomes more than four signs, so this room is enough.
    let mut out = Zeroizing::new(Vec::with_capacity(4 * packed.len()));
    while !r.is_empty() {
        let is_list = r.u8()? == NUMBERS;
        let part = r.vec()?;
        if !is_list {
            out.extend_from_slice(part);
            continue;
        }
        for (at, byte) in part.iter().enumerate() {
            if at > 0 {
                out.push(b',');
            }
            if *byte >= 100 {
                out.push(b'0' + byte / 100);
            }
            if *byte >= 10 {
                out.push(b'0' + byte / 10 % 10);
            }
            out.push(b'0' + byte % 10);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn any_text_comes_back_sign_for_sign() {
        let all: Vec<String> = (0..=255).map(|n| n.to_string()).collect();
        let all = all.join(",");
        let texts = [
            String::new(),
            "[".into(),
            "[]".into(),
            "[[1,2,3],[4]]".into(),
            format!("[{all}]"),
            format!("{{\"a\":[{all}],\"b\":[[{all}],[{all}]]}}"),
            // No list of bytes, though it looks like one.
            format!("[{all}"),
            format!("[{all},]"),
            format!("[{all},256]"),
            format!("[{all},07]"),
            format!("[{all},-1]"),
            format!("[{all}, 1]"),
            format!("[{all},1.5]"),
            format!("[{all},99999999999999999999]"),
            format!("\"[{all}] in words \u{1f600}\""),
        ];
        for text in texts {
            let packed = pack(text.as_bytes());
            assert_eq!(*unpack(&packed).unwrap(), text.as_bytes(), "{text}");
        }
        let long = format!("[{}]", vec!["200"; 10_000].join(","));
        assert!(pack(long.as_bytes()).len() < 10_020);
        // A record from before.
        assert_eq!(*unpack(b"{\"a\":1}").unwrap(), b"{\"a\":1}");
        assert!(unpack(&[1, 9, 0]).is_err());
    }
}
