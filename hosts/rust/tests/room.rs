//! How much memory bytes from a stranger may ask for. The allocator counts, so this stands in a program of its own.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

use syndrom_rules::{Bytes, Wrong};

struct Counting;

static LARGEST: AtomicUsize = AtomicUsize::new(0);

// safety: everything is done by the allocator of the system.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LARGEST.fetch_max(layout.size(), Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        unsafe { System.dealloc(at, layout) }
    }
}

#[global_allocator]
static ALL: Counting = Counting;

#[test]
fn a_number_of_items_asks_for_no_more_than_there_are_bytes() {
    // A million items of half a kilobyte each are announced, and the first one is broken already.
    let mut data = vec![2u8; 1_000_004];
    data[..4].copy_from_slice(&1_000_000u32.to_le_bytes());
    LARGEST.store(0, Ordering::Relaxed);
    let made = Bytes::whole::<Vec<Option<[i64; 64]>>>(&data);
    assert_eq!(made, Err(Wrong::Bytes("a `bool` is 0 or 1, not 2".into())));
    assert!(LARGEST.load(Ordering::Relaxed) <= data.len());
}
