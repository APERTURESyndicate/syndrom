use std::collections::HashMap;
fn main() {
    let mut counts: HashMap<String, i64> = HashMap::new();
    let mut state = 42i64;
    let mut i = 0;
    while i < 4000000 {
        state = (state * 1103515245 + 12345) % 2147483648;
        let word = format!("w{}", state % 200000);
        *counts.entry(word).or_insert(0) += 1;
        i += 1;
    }
    let best = counts.values().max().copied().unwrap_or(0);
    println!("{} {}", counts.len(), best);
}
