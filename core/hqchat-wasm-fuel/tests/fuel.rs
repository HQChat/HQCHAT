//! The meter on small modules: where it goes, and what it refuses.

use hqchat_wasm_fuel::{FUEL_EXPORT, FuelError, add_fuel};
use wasmparser::{ExternalKind, Operator, Parser, Payload};

fn module(body: &str) -> Vec<u8> {
    wat::parse_str(format!(
        r#"(module
             (global $sp (mut i32) (i32.const 0))
             (func (export "run") (param i32) (result i32) {body})
           )"#
    ))
    .unwrap()
}

const COUNT_DOWN: &str = r#"
    (block $done
      (loop $again
        (br_if $done (i32.eqz (local.get 0)))
        (local.set 0 (i32.sub (local.get 0) (i32.const 1)))
        (br $again)))
    (local.get 0)"#;

#[test]
fn every_loop_burns_fuel_from_an_exported_global() {
    let two = format!("{COUNT_DOWN} drop {COUNT_DOWN}");
    let metered = add_fuel(&module(&two)).unwrap();
    assert_eq!(metered.loops, 2);
    assert_eq!(metered.global, 1, "after the module's own global");
    let mut exported = None;
    let mut gets = 0;
    for payload in Parser::new(0).parse_all(&metered.wasm) {
        match payload.unwrap() {
            Payload::ExportSection(r) => {
                for e in r {
                    let e = e.unwrap();
                    if e.name == FUEL_EXPORT {
                        assert_eq!(e.kind, ExternalKind::Global);
                        exported = Some(e.index);
                    }
                }
            }
            Payload::CodeSectionEntry(body) => {
                for op in body.get_operators_reader().unwrap() {
                    if let Operator::GlobalSet { global_index } = op.unwrap() {
                        assert_eq!(global_index, 1);
                        gets += 1;
                    }
                }
            }
            _ => {}
        }
    }
    assert_eq!(exported, Some(1));
    assert_eq!(gets, 2, "one burn per loop");
}

#[test]
fn a_metered_module_is_refused_a_second_time() {
    let once = add_fuel(&module(COUNT_DOWN)).unwrap();
    assert!(matches!(
        add_fuel(&once.wasm),
        Err(FuelError::AlreadyMetered)
    ));
}

#[test]
fn modules_it_cannot_meter_safely_are_refused() {
    assert!(matches!(add_fuel(b"not wasm"), Err(FuelError::Invalid(_))));
    assert!(matches!(
        add_fuel(&module("(local.get 0)")),
        Err(FuelError::NoLoops)
    ));
    let no_globals = wat::parse_str(r#"(module (func (export "run") (loop $l (br $l))))"#).unwrap();
    assert!(matches!(add_fuel(&no_globals), Err(FuelError::NoGlobals)));
}
