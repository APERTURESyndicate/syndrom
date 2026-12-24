fn main() {
    let mut nums: Vec<i64> = Vec::new();
    let mut state = 42i64;
    for _ in 1..=5000000 {
        state = (state * 1103515245 + 12345) % 2147483648;
        nums.push(state);
    }
    nums.sort();
    let mut total = 0i64;
    for x in nums.iter() { total = (total * 31 + x) % 1000000007; }
    println!("{}", total);
}
