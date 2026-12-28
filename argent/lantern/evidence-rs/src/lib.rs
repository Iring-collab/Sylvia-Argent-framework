//! Pure, request-scoped evidence checks. The host owns access and retrieval.
use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};

mod attribution;
mod conditions;
mod delivery;
mod inquiries;
mod route;

pub type Result<T> = std::result::Result<T, &'static str>;

fn s<'a>(v: &'a V, name: &str) -> &'a str {
    v.get(name).and_then(V::as_str).unwrap_or("")
}
fn yes(v: &V, name: &str) -> bool {
    v.get(name).and_then(V::as_bool) == Some(true)
}
fn list<'a>(v: &'a V, key: &str, limit: usize) -> Result<&'a [V]> {
    let a = v[key].as_array().ok_or("array_required")?;
    if a.len() > limit {
        return Err("limit");
    }
    Ok(a)
}
fn id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 512
        && !id.chars().any(|c| {
            c.is_control() || c.is_whitespace() || "<>\u{202e}\u{2066}\u{2069}".contains(c)
        })
}
fn fingerprint(v: &V) -> String {
    // JSON arrays make the domain and field boundaries unambiguous.
    format!("{:x}", Sha256::digest(v.to_string().as_bytes()))
}
fn units(s: &str) -> usize {
    s.encode_utf16().count()
}

pub fn run(op: &str, args: &V) -> Result<V> {
    if !args.is_object() {
        return Err("invalid_request");
    }
    match op {
        "route" => route::gate(args),
        "pack" => route::pack(args),
        "plan" => delivery::plan(args),
        "confirm" => delivery::confirm(args),
        "feedback" => delivery::feedback(args),
        "checkpoint" => conditions::checkpoint(args),
        "seal" => conditions::seal(args),
        "restore" => conditions::restore(args),
        "quote" => conditions::quote(args),
        "attribute" => attribution::attribute(args),
        "decisions" => attribution::decisions(args),
        "choice" => attribution::choice(args),
        "inquiries" => inquiries::carry(args),
        _ => Err("unknown_operation"),
    }
}

// The ABI never owns host pointers. Each synchronous transaction uses one
// bounded byte buffer in an import-free Wasm instance. No filesystem or clock.
#[cfg(target_arch = "wasm32")]
mod abi {
    use super::*;
    use std::cell::RefCell;
    const MAX: usize = 4 * 1024 * 1024;
    thread_local! { static BYTES: RefCell<Vec<u8>> = const {RefCell::new(Vec::new())}; }
    #[no_mangle]
    pub extern "C" fn reserve(size: usize) -> *mut u8 {
        BYTES.with(|buf| {
            let mut b = buf.borrow_mut();
            b.fill(0);
            b.clear();
            if size == 0 || size > MAX {
                return std::ptr::null_mut();
            }
            b.resize(size, 0);
            b.as_mut_ptr()
        })
    }
    #[no_mangle]
    pub extern "C" fn dispatch() -> usize {
        BYTES.with(|buf| {
            let mut b = buf.borrow_mut();
            let outcome = serde_json::from_slice::<V>(&b)
                .map_err(|_| "json")
                .and_then(|v| {
                    if v["version"] != 1 {
                        Err("version")
                    } else {
                        run(s(&v, "op"), &v["args"])
                    }
                });
            b.fill(0);
            b.clear();
            let result = match outcome {
                Ok(v) => json!({"value":v}),
                Err(reason) => json!({"error":reason}),
            };
            if serde_json::to_writer(&mut *b, &result).is_err() || b.len() > MAX {
                b.fill(0);
                b.clear();
            }
            b.len()
        })
    }
    #[no_mangle]
    pub extern "C" fn output() -> *const u8 {
        BYTES.with(|buf| buf.borrow().as_ptr())
    }
}
