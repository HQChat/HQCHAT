//! Adds a fuel counter to a WebAssembly module.
//!
//! iOS runs the media worker as WebAssembly translated to C, in the app's own
//! process, where nothing can kill a job that runs too long the way Android
//! and the desktop kill a worker process. So the module meters itself: a new
//! mutable `i64` global, exported as [`FUEL_EXPORT`], loses one unit at the
//! top of every loop iteration, and an iteration that finds it at zero traps.
//! The host sets the fuel before each job; a job that runs out stops with a
//! trap, like any other fault in the module.
//!
//! Loops are the only way a WebAssembly function runs without bound; calls
//! are bounded by the runtime's call depth. So a module that meters every
//! loop runs at most `fuel × (longest loop-free path)` instructions.

use wasm_encoder::reencode::{Error as ReencodeError, Reencode, utils};
use wasm_encoder::{
    ConstExpr, ExportKind, ExportSection, GlobalSection, GlobalType, Instruction, Module, ValType,
};
use wasmparser::{FunctionBody, Operator, Parser, Payload, TypeRef, Validator, WasmFeatures};

/// The name the fuel global is exported under.
pub const FUEL_EXPORT: &str = "hq_fuel";

/// Why a module could not be metered.
#[derive(Debug, thiserror::Error)]
pub enum FuelError {
    /// The input is not a valid module.
    #[error("the module is not valid WebAssembly: {0}")]
    Invalid(String),
    /// The input already exports [`FUEL_EXPORT`].
    #[error("the module already exports {FUEL_EXPORT}")]
    AlreadyMetered,
    /// The module has no global section, so no index is safe to append at.
    #[error("the module defines no globals")]
    NoGlobals,
    /// The module has no export section to export the fuel from.
    #[error("the module exports nothing")]
    NoExports,
    /// The module has no loop: nothing to meter, which is almost surely the
    /// wrong input.
    #[error("the module has no loop")]
    NoLoops,
    /// The module has more globals than an index can name.
    #[error("the module has too many globals")]
    TooManyGlobals,
    /// Re-encoding failed.
    #[error("the module could not be re-encoded: {0}")]
    Reencode(String),
    /// The metered module did not validate: a bug here, never shipped.
    #[error("the metered module is not valid: {0}")]
    Output(String),
}

/// What [`add_fuel`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Metered {
    /// The metered module.
    pub wasm: Vec<u8>,
    /// The index of the fuel global.
    pub global: u32,
    /// How many loops now burn fuel.
    pub loops: u64,
}

/// The features the media worker is built with (Rust's defaults for
/// `wasm32-wasip1`) and the translator accepts.
fn features() -> WasmFeatures {
    WasmFeatures::WASM2 | WasmFeatures::MUTABLE_GLOBAL | WasmFeatures::SATURATING_FLOAT_TO_INT
}

/// Meters every loop of `wasm` (see the crate docs).
pub fn add_fuel(wasm: &[u8]) -> Result<Metered, FuelError> {
    let mut validator = Validator::new_with_features(features());
    validator
        .validate_all(wasm)
        .map_err(|e| FuelError::Invalid(e.to_string()))?;
    let global = fuel_index(wasm)?;
    let mut meter = Meter { global, loops: 0 };
    let mut module = Module::new();
    meter
        .parse_core_module(&mut module, Parser::new(0), wasm)
        .map_err(|e| FuelError::Reencode(format!("{e:?}")))?;
    if meter.loops == 0 {
        return Err(FuelError::NoLoops);
    }
    let out = module.finish();
    Validator::new_with_features(features())
        .validate_all(&out)
        .map_err(|e| FuelError::Output(e.to_string()))?;
    Ok(Metered {
        wasm: out,
        global,
        loops: meter.loops,
    })
}

/// The index the new global gets: after every imported and defined global.
fn fuel_index(wasm: &[u8]) -> Result<u32, FuelError> {
    let mut imported: u32 = 0;
    let mut defined: Option<u32> = None;
    let mut exports = false;
    for payload in Parser::new(0).parse_all(wasm) {
        match payload.map_err(|e| FuelError::Invalid(e.to_string()))? {
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    let import = import.map_err(|e| FuelError::Invalid(e.to_string()))?;
                    if matches!(import.ty, TypeRef::Global(_)) {
                        imported = imported.checked_add(1).ok_or(FuelError::TooManyGlobals)?;
                    }
                }
            }
            Payload::GlobalSection(reader) => defined = Some(reader.count()),
            Payload::ExportSection(reader) => {
                exports = true;
                for export in reader {
                    let export = export.map_err(|e| FuelError::Invalid(e.to_string()))?;
                    if export.name == FUEL_EXPORT {
                        return Err(FuelError::AlreadyMetered);
                    }
                }
            }
            _ => {}
        }
    }
    let defined = defined.ok_or(FuelError::NoGlobals)?;
    if !exports {
        return Err(FuelError::NoExports);
    }
    imported
        .checked_add(defined)
        .ok_or(FuelError::TooManyGlobals)
}

/// The re-encoder: a round trip, plus the global, its export, and the meter
/// at the top of every loop.
struct Meter {
    global: u32,
    loops: u64,
}

impl Meter {
    /// Traps when the fuel is gone, then burns one unit.
    fn burn(&self) -> [Instruction<'static>; 9] {
        [
            Instruction::GlobalGet(self.global),
            Instruction::I64Eqz,
            Instruction::If(wasm_encoder::BlockType::Empty),
            Instruction::Unreachable,
            Instruction::End,
            Instruction::GlobalGet(self.global),
            Instruction::I64Const(1),
            Instruction::I64Sub,
            Instruction::GlobalSet(self.global),
        ]
    }
}

impl Reencode for Meter {
    type Error = std::convert::Infallible;

    fn parse_global_section(
        &mut self,
        globals: &mut GlobalSection,
        section: wasmparser::GlobalSectionReader<'_>,
    ) -> Result<(), ReencodeError<Self::Error>> {
        utils::parse_global_section(self, globals, section)?;
        globals.global(
            GlobalType {
                val_type: ValType::I64,
                mutable: true,
                shared: false,
            },
            &ConstExpr::i64_const(0),
        );
        Ok(())
    }

    fn parse_export_section(
        &mut self,
        exports: &mut ExportSection,
        section: wasmparser::ExportSectionReader<'_>,
    ) -> Result<(), ReencodeError<Self::Error>> {
        utils::parse_export_section(self, exports, section)?;
        exports.export(FUEL_EXPORT, ExportKind::Global, self.global);
        Ok(())
    }

    fn parse_function_body(
        &mut self,
        code: &mut wasm_encoder::CodeSection,
        func: FunctionBody<'_>,
    ) -> Result<(), ReencodeError<Self::Error>> {
        let mut f = self.new_function_with_parsed_locals(&func)?;
        let mut reader = func.get_operators_reader()?;
        while !reader.eof() {
            let op = reader.read()?;
            let is_loop = matches!(op, Operator::Loop { .. });
            f.instruction(&self.instruction(op)?);
            if is_loop {
                for i in self.burn() {
                    f.instruction(&i);
                }
                self.loops = self.loops.saturating_add(1);
            }
        }
        code.function(&f);
        Ok(())
    }
}
