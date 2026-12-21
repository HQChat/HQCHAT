//! Compiles the translated media worker (see `generate.sh`) with the host
//! shim `csrc/host.c`, when `HQCHAT_MEDIA_WASM` names the generated
//! directory. Without it the crate builds a stub that refuses every job,
//! except for iOS, which has no other sandbox: there the build fails.
//!
//! The runtime is configured for an in-process sandbox that needs no signal
//! handler: every memory access is bounds-checked, and call depth is counted
//! (a trap at 500, the default) rather than caught on a guard page.

// A build script fails the build by panicking: that is its error channel.
#![allow(clippy::panic, clippy::expect_used)]

use std::env;
use std::path::PathBuf;

const SOURCES: [&str; 4] = [
    "media.c",
    "wasm-rt-impl.c",
    "wasm-rt-mem-impl.c",
    "wasm-rt-exceptions-impl.c",
];

fn main() {
    println!("cargo:rerun-if-env-changed=HQCHAT_MEDIA_WASM");
    println!("cargo:rerun-if-changed=csrc/host.c");
    println!("cargo::rustc-check-cfg=cfg(hq_media_wasm)");
    let ios = env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios");
    let Some(dir) = env::var_os("HQCHAT_MEDIA_WASM").map(PathBuf::from) else {
        assert!(
            !ios,
            "HQCHAT_MEDIA_WASM is not set: iOS needs the media sandbox \
             (core/hqchat-media-wasm-host/generate.sh, run by build-apple.sh)"
        );
        return;
    };
    for f in SOURCES {
        let path = dir.join(f);
        assert!(
            path.is_file(),
            "{} is missing: run generate.sh",
            path.display()
        );
        println!("cargo:rerun-if-changed={}", path.display());
    }
    let mut build = cc::Build::new();
    build
        .include(&dir)
        .define("WASM_RT_MEMCHECK_BOUNDS_CHECK", "1")
        .define("WASM_RT_USE_STACK_DEPTH_COUNT", "1")
        .opt_level(2)
        // Generated code and wasm2c's runtime, compiled as they come.
        .warnings(false)
        .flag_if_supported("-fstack-protector-strong")
        .file("csrc/host.c");
    for f in SOURCES {
        build.file(dir.join(f));
    }
    build.compile("hqchat_media_wasm");
    println!("cargo:rustc-cfg=hq_media_wasm");
}
