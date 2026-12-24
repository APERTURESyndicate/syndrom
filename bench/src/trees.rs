struct Node { left: Option<Box<Node>>, right: Option<Box<Node>> }
fn grow(depth: i64) -> Option<Box<Node>> {
    if depth == 0 { return None; }
    Some(Box::new(Node { left: grow(depth - 1), right: grow(depth - 1) }))
}
fn weigh(node: &Option<Box<Node>>) -> i64 {
    match node { Some(inner) => 1 + weigh(&inner.left) + weigh(&inner.right), None => 0 }
}
fn main() {
    let mut total = 0;
    for _ in 1..=40 { total += weigh(&grow(20)); }
    println!("{}", total);
}
