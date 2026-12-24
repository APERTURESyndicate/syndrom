use std::fmt::Write;
fn main() {
    let mut text = String::new();
    let mut state: i64 = 42;
    let mut total: i64 = 0;
    for _ in 1..=200 {
        text.clear();
        for j in 1..=20000i64 {
            state = (state * 1103515245 + 12345) % 2147483648;
            write!(text, "{} ", state * j).unwrap();
        }
        for word in text.split(" ") { total += word.parse::<i64>().unwrap_or(0); }
        total %= 1000000007;
    }
    println!("{}", total);
}
