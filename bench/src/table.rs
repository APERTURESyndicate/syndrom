use std::collections::HashMap;
fn main() {
    let mut seen: HashMap<i64, i64> = HashMap::new();
    let mut state: i64 = 42;
    let mut total: i64 = 0;
    for i in 1..=6000000i64 {
        state = (state * 1103515245 + 12345) % 2147483648;
        let key = state % 500000;
        match seen.get_mut(&key) { Some(c) => *c += 1, None => { seen.insert(key, 1); } }
        if i % 7 == 0 { seen.remove(&(key / 2)); }
    }
    for (k, c) in &seen { total += k * c; }
    println!("{} {}", seen.len(), total % 1000007);
}
