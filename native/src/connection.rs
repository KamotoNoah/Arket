#[cfg(unix)]
use std::{fs::File, os::unix::fs::OpenOptionsExt};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
};

pub fn save_choice(directory: &Path, choice: &str) -> io::Result<()> {
    let pending = directory.join("connection.pending");
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .write(true)
        .create(true)
        .truncate(true)
        .open(&pending)?;
    writeln!(file, "{choice}")?;
    file.sync_all()?;
    drop(file);
    fs::rename(pending, directory.join("connection"))?;
    #[cfg(unix)]
    File::open(directory)?.sync_all()?;
    Ok(())
}
