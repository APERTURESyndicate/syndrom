use std::fmt::Write;
fn main() {
    let mut text = String::new();
    for i in 1..=200000 { write!(text, "the line {} has some words in it, and the end\n", i).unwrap(); }
    let mut total = 0;
    for _ in 1..=20 {
        if text.contains("line 199999 has") { total += 1; }
        total += text.replace("words", "letters").len();
        total += text.split("\n").map(|s| s.to_string()).collect::<Vec<_>>().len();
    }
    println!("{}", total);
}
