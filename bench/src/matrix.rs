fn make(size: i64, seed: f64) -> Vec<Vec<f64>> {
    let mut rows = Vec::new();
    for i in 0..size {
        let mut row = Vec::new();
        for j in 0..size { row.push(seed * (i - j) as f64 * (i + j) as f64); }
        rows.push(row);
    }
    rows
}
fn times(a: &Vec<Vec<f64>>, b: &Vec<Vec<f64>>, size: i64) -> Vec<Vec<f64>> {
    let mut made = Vec::new();
    for row in a {
        let mut sums = Vec::new();
        for _ in 0..size { sums.push(0.0); }
        for (k, x) in row.iter().enumerate() {
            for (j, y) in b[k].iter().enumerate() { sums[j] += x * y; }
        }
        made.push(sums);
    }
    made
}
fn main() {
    let size = 700;
    let a = make(size, 1.0 / 490000.0);
    let b = make(size, 1.0 / 490000.0);
    let c = times(&a, &b, size);
    println!("{}", c[350][350]);
}
