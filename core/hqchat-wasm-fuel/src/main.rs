//! Meters a WebAssembly module's loops (see the `hqchat_wasm_fuel` crate).
//!
//! ```text
//! hqchat-wasm-fuel <in.wasm> <out.wasm>
//! ```

use std::io::Write;
use std::process::ExitCode;

fn main() -> ExitCode {
    match run() {
        Ok(done) => {
            let _ignored = writeln!(std::io::stdout().lock(), "{done}");
            ExitCode::SUCCESS
        }
        Err(why) => {
            let _ignored = writeln!(std::io::stderr().lock(), "{why}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<String, String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [input, output] = args.as_slice() else {
        return Err("usage: hqchat-wasm-fuel <in.wasm> <out.wasm>".into());
    };
    let wasm = std::fs::read(input).map_err(|e| format!("{input}: {e}"))?;
    let metered = hqchat_wasm_fuel::add_fuel(&wasm).map_err(|e| format!("{input}: {e}"))?;
    std::fs::write(output, &metered.wasm).map_err(|e| format!("{output}: {e}"))?;
    Ok(format!(
        "{output}: {} loops metered, fuel is global {}",
        metered.loops, metered.global
    ))
}
