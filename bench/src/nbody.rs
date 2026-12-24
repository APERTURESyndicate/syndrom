#[derive(Clone, Copy)]
struct Body { x: f64, y: f64, z: f64, vx: f64, vy: f64, vz: f64, mass: f64 }
fn body(v: [f64; 7]) -> Body { Body { x: v[0], y: v[1], z: v[2], vx: v[3], vy: v[4], vz: v[5], mass: v[6] } }
fn energy(bodies: &Vec<Body>) -> f64 {
    let mut sum = 0.0;
    for (i, a) in bodies.iter().enumerate() {
        sum += 0.5 * a.mass * (a.vx * a.vx + a.vy * a.vy + a.vz * a.vz);
        for (j, b) in bodies.iter().enumerate() {
            if j > i {
                let (dx, dy, dz) = (a.x - b.x, a.y - b.y, a.z - b.z);
                sum -= a.mass * b.mass / (dx * dx + dy * dy + dz * dz).sqrt();
            }
        }
    }
    sum
}
fn step(bodies: &mut Vec<Body>, dt: f64) {
    let size = bodies.len();
    let mut i = 0;
    while i < size {
        let mut a = bodies[i];
        let mut j = i + 1;
        while j < size {
            let mut b = bodies[j];
            let (dx, dy, dz) = (a.x - b.x, a.y - b.y, a.z - b.z);
            let square = dx * dx + dy * dy + dz * dz;
            let mag = dt / (square * square.sqrt());
            a.vx -= dx * b.mass * mag; a.vy -= dy * b.mass * mag; a.vz -= dz * b.mass * mag;
            b.vx += dx * a.mass * mag; b.vy += dy * a.mass * mag; b.vz += dz * a.mass * mag;
            bodies[j] = b;
            j += 1;
        }
        bodies[i] = a;
        i += 1;
    }
    for b in bodies.iter_mut() { b.x += dt * b.vx; b.y += dt * b.vy; b.z += dt * b.vz; }
}
fn main() {
    let mut bodies = Vec::new();
    bodies.push(body([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 39.47841760435743]));
    bodies.push(body([4.841431442464721, -1.1603200440274284, -0.10362204447112311, 0.606326392995832, 2.81198684491626, -0.02521836165988763, 0.03769367487038949]));
    bodies.push(body([8.34336671824458, 4.124798564124305, -0.4035234171143214, -1.0107743461787924, 1.8256623712304119, 0.008415761376584154, 0.011286326131968767]));
    bodies.push(body([12.894369562139131, -15.111151401698631, -0.22330757889265573, 1.0827910064415354, 0.8687130181696082, -0.010832637401363636, 0.0017237240570597112]));
    bodies.push(body([15.379697114850917, -25.919314609987964, 0.17925877295037118, 0.979090732243898, 0.5946989986476762, -0.034755955504078104, 0.0020336868699246304]));
    println!("{}", energy(&bodies));
    for _ in 1..=5000000 { step(&mut bodies, 0.01); }
    println!("{}", energy(&bodies));
}
