#[cfg(any(target_os = "linux", target_os = "android"))]
use std::os::unix::process::CommandExt;
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
use std::{
    fs, io::{self, BufRead, BufReader},
    net::{Ipv4Addr, SocketAddrV4},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU8, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

/// Arti's own bootstrap report, read from its `arti_client::status` lines.
/// Nothing here is estimated: the percent is the one Arti emits.
#[derive(Default)]
pub struct Progress {
    percent: AtomicU8,
    stage: Mutex<String>,
    functional: AtomicBool,
}

impl Progress {
    fn observe(&self, line: &str) {
        let plain = strip_ansi(line);
        if let Some((percent, stage)) = bootstrap_status(&plain) {
            self.percent.store(percent, Ordering::Release);
            *self.stage.lock().unwrap() = stage.to_owned();
        } else if plain.contains("proxy now functional") {
            self.percent.store(100, Ordering::Release);
            self.functional.store(true, Ordering::Release);
        }
    }

    pub fn get(&self) -> (u8, String, bool) {
        (
            self.percent.load(Ordering::Acquire),
            self.stage.lock().unwrap().clone(),
            self.functional.load(Ordering::Acquire),
        )
    }
}

// Status lines look like `2026-..Z DEBUG arti_client::status: 45%: connecting
// successfully; directory is fetching authority certificates (8/8)`.
fn bootstrap_status(line: &str) -> Option<(u8, &str)> {
    let rest = line.split_once("arti_client::status: ")?.1.trim();
    let rest = rest.strip_prefix("Stuck at ").unwrap_or(rest);
    let (percent, stage) = rest.split_once("%: ")?;
    let percent: u8 = percent.trim().parse().ok()?;
    Some((percent.min(100), stage.trim()))
}

fn strip_ansi(line: &str) -> String {
    let mut plain = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            plain.push(c);
            continue;
        }
        for e in chars.by_ref() {
            if e.is_ascii_alphabetic() {
                break;
            }
        }
    }
    plain
}

pub struct TorProxy {
    child: Child,
    port_info: PathBuf,
    progress: Arc<Progress>,
}

impl Drop for TorProxy {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_file(&self.port_info);
    }
}

impl TorProxy {
    pub fn progress(&self) -> Arc<Progress> {
        Arc::clone(&self.progress)
    }

    /// Debug output is read for status lines only. Every other line, including
    /// relay and connection details, is dropped unread and never leaves this process.
    pub fn start(
        executable: &Path,
        directory: &Path,
        progress: Arc<Progress>,
    ) -> io::Result<(Self, SocketAddrV4)> {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        builder.mode(0o700);
        builder.recursive(true).create(directory)?;
        let directory = directory.canonicalize()?;
        let port_info = directory.join("ports.json");
        match fs::remove_file(&port_info) {
            Ok(()) => (),
            Err(err) if err.kind() == io::ErrorKind::NotFound => (),
            Err(err) => return Err(err),
        }
        let quote =
            |path: &Path| serde_json::Value::String(path.to_string_lossy().into()).to_string();
        let config = directory.join("arti.toml");
        fs::write(&config, "# Arket owns the Arti configuration.\n")?;
        let mut command = Command::new(executable);
        command
            .args([
                "proxy",
                "-l",
                "warn,arti_client::status=debug,arti::subcommands::proxy=info",
                "-c",
            ])
            .arg(config)
            .args(["-o", "proxy.socks_listen=\"127.0.0.1:auto\""]);
        #[cfg(target_os = "linux")]
        command.args(["-d", "0"]);
        command
            .arg("-o")
            .arg(format!(
                "storage.cache_dir={}",
                quote(&directory.join("cache"))
            ))
            .arg("-o")
            .arg(format!(
                "storage.state_dir={}",
                quote(&directory.join("state"))
            ))
            .arg("-o")
            .arg(format!("storage.port_info_file={}", quote(&port_info)))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let parent = std::process::id() as libc::pid_t;
        // A forcibly terminated shell must not leave an Arti process using its
        // private cache or holding a stale port. The PID check covers the fork race.
        #[cfg(any(target_os = "linux", target_os = "android"))]
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM, 0, 0, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                if libc::getppid() != parent {
                    return Err(io::Error::from(io::ErrorKind::Interrupted));
                }
                Ok(())
            });
        }
        let mut proxy = Self {
            child: command.spawn()?,
            port_info,
            progress,
        };
        if let Some(stderr) = proxy.child.stderr.take() {
            let progress = proxy.progress();
            // The pipe must keep draining for Arti to run; its lifetime is the child's.
            let _ = thread::Builder::new().name("arket-tor-status".into()).spawn(move || {
                for line in BufReader::new(stderr).lines() {
                    let Ok(line) = line else { break };
                    progress.observe(&line);
                }
            });
        }
        let deadline = Instant::now() + Duration::from_secs(4);
        // This waits for the app's own listener, not for a Tor circuit. It
        // never substitutes a direct WebView if Arti exits or times out.
        loop {
            if proxy.child.try_wait()?.is_some() || Instant::now() >= deadline {
                return Err(io::Error::other("Arti did not open a local proxy"));
            }
            if let Ok(raw) = fs::read(&proxy.port_info) {
                if let Some(endpoint) = socks_endpoint(&raw) {
                    return Ok((proxy, endpoint));
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
    }
}

fn socks_endpoint(raw: &[u8]) -> Option<SocketAddrV4> {
    let report: serde_json::Value = serde_json::from_slice(raw).ok()?;
    let mut endpoints = report["ports"].as_array()?.iter().filter_map(|row| {
        (row["protocol"].as_str()? == "socks").then_some(())?;
        let endpoint: SocketAddrV4 = row["address"]
            .as_str()?
            .strip_prefix("inet:")?
            .parse()
            .ok()?;
        (*endpoint.ip() == Ipv4Addr::LOCALHOST && endpoint.port() != 0).then_some(endpoint)
    });
    let endpoint = endpoints.next()?;
    endpoints.next().is_none().then_some(endpoint)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_arti_bootstrap_status_lines() {
        let progress = Progress::default();
        progress.observe("\x1b[2mtor_config::load\x1b[0m\x1b[2m:\x1b[0m unrecognized key");
        progress.observe("2026-11-28T12:29:10Z DEBUG tor_guardmgr::guard: guard $ABC is usable");
        assert_eq!(progress.get(), (0, String::new(), false));
        progress.observe("2026-11-28T12:29:10Z DEBUG arti_client::status: 45%: connecting successfully; directory is fetching authority certificates (8/8)");
        assert_eq!(progress.get(), (45, "connecting successfully; directory is fetching authority certificates (8/8)".into(), false));
        progress.observe("2026-11-28T12:29:11Z DEBUG arti_client::status: Stuck at 36%: waiting for directory");
        assert_eq!(progress.get(), (36, "waiting for directory".into(), false));
        progress.observe("2026-11-28T12:29:10Z DEBUG arti_client::status: 250%: broken");
        assert_eq!(progress.get().0, 100);
        progress.observe("2026-11-28T12:29:10Z  INFO arti::subcommands::proxy: Sufficiently bootstrapped; proxy now functional.");
        assert!(progress.get().2);
    }

    #[test]
    fn binds_only_the_reported_local_socks_listener() {
        assert_eq!(
            socks_endpoint(br#"{"ports":[{"protocol":"socks","address":"inet:127.0.0.1:8400"}]}"#)
                .unwrap()
                .port(),
            8400
        );
        for invalid in [
            r#"{"ports":[{"protocol":"http","address":"inet:127.0.0.1:8400"}]}"#,
            r#"{"ports":[{"protocol":"socks","address":"inet:0.0.0.0:8400"}]}"#,
            r#"{"ports":[{"protocol":"socks","address":"inet:127.0.0.1:0"}]}"#,
            r#"{"ports":[{"protocol":"socks","address":"inet:127.0.0.1:8400"},{"protocol":"socks","address":"inet:127.0.0.1:8401"}]}"#,
        ] {
            assert!(socks_endpoint(invalid.as_bytes()).is_none());
        }
    }
}
