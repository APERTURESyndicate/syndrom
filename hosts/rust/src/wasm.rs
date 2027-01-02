//! Modules written by hand, for the tests of what the compiler never makes.

pub const HEAD: &[u8] = b"\0asm\x01\0\0\0";

/// A number as WebAssembly writes it.
pub fn number(mut value: usize) -> Vec<u8> {
    let mut made = Vec::new();
    while value > 127 {
        made.push(value as u8 | 128);
        value >>= 7;
    }
    made.push(value as u8);
    made
}

pub fn section(kind: u8, body: &[u8]) -> Vec<u8> {
    [&[kind], &number(body.len())[..], body].concat()
}

/// A section that is a list: how many there are, and each of them.
pub fn list(kind: u8, all: &[impl AsRef<[u8]>]) -> Vec<u8> {
    let body: Vec<u8> = all.iter().flat_map(|one| one.as_ref().iter().copied()).collect();
    section(kind, &[number(all.len()), body].concat())
}

/// A text or a name.
pub fn text(own: &str) -> Vec<u8> {
    [number(own.len()), own.as_bytes().to_vec()].concat()
}

/// A function without variables of its own.
pub fn code(own: &[u8]) -> Vec<u8> {
    [number(own.len() + 2), vec![0], own.to_vec(), vec![0x0b]].concat()
}

/// An imported function, and a function that is exported.
pub fn import(from: &str, name: &str, kind: u8) -> Vec<u8> {
    [text(from), text(name), vec![0, kind]].concat()
}

pub fn export(name: &str, function: usize) -> Vec<u8> {
    [text(name), vec![0], number(function)].concat()
}
