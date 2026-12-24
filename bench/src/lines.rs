use std::fmt::Write;
use std::io::{BufRead, BufReader};
fn main() {
    let path = std::env::temp_dir().join(format!("rust-bench-{}.txt", std::process::id()));
    let mut text = String::new();
    for i in 1..=1500000i64 {
        write!(text, "{} some line of a log file with words and numbers {}\n", i, i * 7919 % 100003).unwrap();
    }
    std::fs::write(&path, &text).unwrap();
    let mut total = 0;
    for _ in 0..3 {
        let file = BufReader::new(std::fs::File::open(&path).unwrap());
        for line in file.lines() {
            total += line.unwrap().len();
        }
    }
    std::fs::remove_file(&path).unwrap();
    println!("{}", total);
}
