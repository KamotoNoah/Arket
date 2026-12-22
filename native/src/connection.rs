#[cfg(unix)]
use std::{fs::File, os::unix::fs::OpenOptionsExt};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatus {
    pub saved: Option<Choice>,
    pub status: &'static str,
    pub tor_available: bool,
    pub direct_available: bool,
    // Changing this route requires restarting the installed app. It can
    // outlive the user's saved choice when a phone WebView stays open.
    pub process_route: Option<Choice>,
}

#[derive(Clone, Copy, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    Direct = 1,
    Tor = 2,
}

impl Choice {
    fn parse(value: &str) -> Result<Self, &'static str> {
        match value {
            "direct" => Ok(Self::Direct),
            "tor" => Ok(Self::Tor),
            _ => Err("Invalid connection preference."),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::Tor => "tor",
        }
    }
}

pub struct Routes {
    pub direct: bool,
    pub tor: bool,
}

impl Routes {
    pub fn from_descriptor(bytes: &[u8]) -> serde_json::Result<Self> {
        #[derive(Default, serde::Deserialize)]
        #[serde(default, rename_all = "camelCase")]
        struct Descriptor {
            relays: Vec<String>,
            tor_relays: Vec<String>,
        }
        let descriptor: Descriptor = serde_json::from_slice(bytes)?;
        let configured = |routes: &[String]| {
            !routes.is_empty() && routes.iter().all(|route| !route.is_empty())
        };
        Ok(Self {
            direct: configured(&descriptor.relays),
            tor: configured(&descriptor.tor_relays),
        })
    }

    fn allows(&self, choice: Choice) -> bool {
        match choice {
            Choice::Direct => self.direct,
            Choice::Tor => self.tor,
        }
    }

    pub fn select(&self, value: &str) -> Result<Choice, &'static str> {
        let choice = Choice::parse(value)?;
        self.allows(choice)
            .then_some(choice)
            .ok_or("Invalid connection choice.")
    }

    pub fn saved_choice(&self, directory: &Path) -> io::Result<Option<Choice>> {
        // A new build can remove a route. Ask again even if only one remains.
        match fs::read_to_string(directory.join("connection")) {
            Ok(value) => {
                let choice = Choice::parse(value.trim()).map_err(io::Error::other)?;
                Ok(self.allows(choice).then_some(choice))
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err),
        }
    }
}

pub fn clear_choice(directory: &Path) -> Result<(), &'static str> {
    match fs::remove_file(directory.join("connection")) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err("Could not clear the saved connection preference."),
    }
}

pub fn save_choice(directory: &Path, choice: Choice) -> io::Result<()> {
    let pending = directory.join("connection.pending");
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .write(true)
        .create(true)
        .truncate(true)
        .open(&pending)?;
    writeln!(file, "{}", choice.name())?;
    file.sync_all()?;
    drop(file);
    fs::rename(pending, directory.join("connection"))?;
    #[cfg(unix)]
    File::open(directory)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_has_no_implicit_direct_default() {
        assert!(Choice::parse("").is_err());
        assert!(Choice::parse("fallback").is_err());
        assert!(Choice::parse("tor").unwrap() == Choice::Tor);
        assert!(Choice::parse("direct").unwrap() == Choice::Direct);
    }

    #[test]
    fn logout_reports_the_process_route_without_a_saved_choice() {
        let status = ConnectionStatus {
            saved: None,
            status: "first",
            tor_available: true,
            direct_available: false,
            process_route: Some(Choice::Tor),
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({
                "saved": null, "status": "first", "torAvailable": true,
                "directAvailable": false, "processRoute": "tor"
            })
        );
    }

    #[test]
    fn a_removed_route_cannot_be_selected_or_silently_replaced() {
        let directory = std::env::temp_dir().join(format!("arket-routes-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        let direct = Routes::from_descriptor(br#"{"relays":["wss://relay.test/"]}"#).unwrap();
        let tor =
            Routes::from_descriptor(br#"{"relays":[],"torRelays":["wss://relay.test/"]}"#).unwrap();
        for (route, available, unavailable) in [
            (Choice::Direct, &direct, &tor),
            (Choice::Tor, &tor, &direct),
        ] {
            assert!(available.select(route.name()).unwrap() == route);
            assert!(unavailable.select(route.name()).is_err());
            save_choice(&directory, route).unwrap();
            assert!(unavailable.saved_choice(&directory).unwrap().is_none());
            assert!(available.saved_choice(&directory).unwrap() == Some(route));
        }
        clear_choice(&directory).unwrap();
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn saved_preference_round_trips_and_clears() {
        let routes = Routes {
            direct: true,
            tor: true,
        };
        let directory = std::env::temp_dir().join(format!("arket-choice-{}", std::process::id()));
        fs::create_dir(&directory).unwrap();
        assert!(routes.saved_choice(&directory).unwrap().is_none());
        for route in [Choice::Tor, Choice::Direct] {
            save_choice(&directory, route).unwrap();
            assert!(routes.saved_choice(&directory).unwrap() == Some(route));
        }
        fs::write(directory.join("connection"), "unknown").unwrap();
        assert!(routes.saved_choice(&directory).is_err());
        clear_choice(&directory).unwrap();
        clear_choice(&directory).unwrap();
        assert!(routes.saved_choice(&directory).unwrap().is_none());
        fs::remove_dir(directory).unwrap();
    }
}
