fn count(size: i64) -> i64 {
    let mut flags: Vec<bool> = Vec::new();
    for _ in 0..=size { flags.push(true); }
    let mut found = 0i64;
    let mut i = 2i64;
    while i <= size {
        if flags.get(i as usize).copied().unwrap_or(false) {
            found += 1;
            let mut j = i * i;
            while j <= size {
                flags[j as usize] = false;
                j += i;
            }
        }
        i += 1;
    }
    found
}
fn main() {
    let mut total = 0;
    for i in 1..=5 { total += count(20000000 + i); }
    println!("{}", total);
}
