fn main() {
    println!("cargo:rerun-if-env-changed=TAT_APP_VERSION");
    let version = std::env::var("TAT_APP_VERSION")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("v{}", env!("CARGO_PKG_VERSION")));
    println!("cargo:rustc-env=TAT_APP_VERSION={}", version);

    tauri_build::build()
}
