#[cfg(target_os = "android")]
fn main() {}

#[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
#[path = "linux.rs"]
mod desktop;

#[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
fn main() {
    desktop::run();
}
