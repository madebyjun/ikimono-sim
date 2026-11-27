#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rng {
    s: [u32; 4],
}

impl Rng {
    pub fn new(seed: u32) -> Self {
        let mut rng = Rng { s: [0x9e37_79b9, 0x243f_6a88, 0xb7e1_5162, seed] };
        for _ in 0..16 {
            rng.next_u32();
        }
        rng
    }

    pub fn from_state(s: [u32; 4]) -> Self {
        Rng { s }
    }

    pub fn state(&self) -> [u32; 4] {
        self.s
    }

    pub fn next_u32(&mut self) -> u32 {
        let [a, b, c, d] = self.s;
        let t = a.wrapping_add(b).wrapping_add(d);
        let d = d.wrapping_add(1);
        let a = b ^ (b >> 9);
        let b = c.wrapping_add(c << 3);
        let c = c.rotate_left(21).wrapping_add(t);
        self.s = [a, b, c, d];
        t
    }

    pub fn next_f64(&mut self) -> f64 {
        self.next_u32() as f64 / 4_294_967_296.0
    }

    pub fn range(&mut self, min: f64, max: f64) -> f64 {
        min + (max - min) * self.next_f64()
    }

    pub fn below(&mut self, n: u32) -> u32 {
        ((self.next_u32() as u64 * n as u64) >> 32) as u32
    }

    // Why not Box–Muller: it needs ln/cos, whose results differ between native libm and wasm.
    pub fn normal(&mut self) -> f64 {
        (self.next_f64() + self.next_f64() + self.next_f64() + self.next_f64() - 2.0) * 1.732_050_807_568_877_2
    }
}
