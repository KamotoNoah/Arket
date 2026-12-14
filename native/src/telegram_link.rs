// Validate the exact bytes passed to the external handler. URL normalization
// must never turn an unexpected scheme, host, path or parameter into a match.
pub fn valid(link: &str) -> bool {
    let Some((name, token)) = link
        .strip_prefix("https://t.me/")
        .and_then(|path| path.split_once("?start="))
    else {
        return false;
    };
    (5..=32).contains(&name.len())
        && name.as_bytes()[0].is_ascii_alphabetic()
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        && token.len() == 43
        && token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::valid;

    #[test]
    fn accepts_only_a_single_telegram_start_link() {
        let token = format!("_-9{}", "z".repeat(40));
        for name in ["A_0bc", &"Z".repeat(32)] {
            assert!(valid(&format!("https://t.me/{name}?start={token}")));
        }
        for name in [
            "",
            "abcd",
            &"Z".repeat(33),
            "1abcd",
            "_abcd",
            "Årket",
            "a-bot",
        ] {
            assert!(!valid(&format!("https://t.me/{name}?start={token}")));
        }
        let url = format!("https://t.me/ArketBot?start={token}");
        for bad in [
            url.replace("https:", "http:"),
            url.replace("t.me", "t.me.invalid"),
            url.replace("t.me", "x@t.me"),
            url.replace("t.me", "t.me:443"),
            url.replace("ArketBot", "../ArketBot"),
            url.replace("start=", "foo=&start="),
            url.replace("_-9", "%39"),
            url.replace("_-9", "_ 9"),
            url.replace("_-9", "a;b"),
            url.replace("_-9", "a\0b"),
            url[..url.len() - 1].to_owned(),
            format!("{url}a"),
            format!("{url}\n"),
            format!("{url}#"),
            format!("{url}&start={token}"),
        ] {
            assert!(!valid(&bad), "{bad:?}");
        }
    }
}
