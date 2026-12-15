use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

// Keep notification text in one packaged allowlist, shared with iPhone.
// The wallet may select a category, never supply remote message text.
pub fn content(kind: &str) -> Option<(&'static str, &'static str)> {
    static STRINGS: LazyLock<HashMap<&str, (&str, &str)>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../notice-content.json"))
            .expect("invalid trade notice catalog")
    });
    STRINGS.get(kind).copied()
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Reminder {
    pub tag: String,
    pub kind: String,
    pub at: u64,
    pub until: u64,
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn validate(items: &[Reminder]) -> Result<(), &'static str> {
    let latest = now() + 366 * 86400;
    if items.len() > 48
        || items.iter().enumerate().any(|(i, item)| {
            item.tag.len() != 64
                || !item
                    .tag
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                || items[..i].iter().any(|other| other.tag == item.tag)
                || !matches!(
                    item.kind.as_str(),
                    "funding_due"
                        | "payment_due"
                        | "statement_due"
                        | "offer_due"
                        | "recover_due"
                        | "escrow_due"
                        | "private"
                )
                || item.at == 0
                || item.at >= item.until
                || item.until > latest
        })
    {
        return Err("Invalid reminder schedule.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reminders_accept_only_bounded_local_categories_and_one_use_tags() {
        let item = Reminder {
            tag: "a".repeat(64),
            kind: "offer_due".into(),
            at: now() + 60,
            until: now() + 120,
        };
        assert!(validate(std::slice::from_ref(&item)).is_ok());
        assert!(validate(&[item.clone(), item.clone()]).is_err());
        assert!(validate(&[Reminder {
            kind: "message".into(),
            ..item.clone()
        }])
        .is_err());
        assert!(validate(&[Reminder {
            until: item.at,
            ..item.clone()
        }])
        .is_err());
        assert!(validate(&[Reminder {
            tag: "trade-id".into(),
            ..item
        }])
        .is_err());
        for kind in [
            "funding_due",
            "payment_due",
            "statement_due",
            "offer_due",
            "recover_due",
            "escrow_due",
            "private",
        ] {
            assert!(content(kind).is_some());
        }
        assert!(content("arbitrary").is_none());
    }
}
