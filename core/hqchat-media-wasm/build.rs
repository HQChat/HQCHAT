//! Caps the module's memory, which the translated module then cannot grow
//! past: 768 MiB, the video jobs' address space on the other platforms.

fn main() {
    if std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32") {
        println!("cargo:rustc-link-arg-bins=--max-memory=805306368");
    }
}
