pub struct Grid {
    cols: usize,
    rows: usize,
    cell_w: f64,
    cell_h: f64,
    start: Vec<u32>,
    items: Vec<u32>,
    cell_of: Vec<u32>,
}

impl Grid {
    pub fn new(width: f64, height: f64, target: f64) -> Grid {
        let cols = ((width / target).floor() as usize).max(1);
        let rows = ((height / target).floor() as usize).max(1);
        Grid {
            cols,
            rows,
            cell_w: width / cols as f64,
            cell_h: height / rows as f64,
            start: Vec::new(),
            items: Vec::new(),
            cell_of: Vec::new(),
        }
    }

    pub fn build(&mut self, positions: impl Iterator<Item = (f64, f64)>) {
        self.cell_of.clear();
        self.start.clear();
        self.start.resize(self.cols * self.rows + 1, 0);
        for (x, y) in positions {
            let col = ((x / self.cell_w) as usize).min(self.cols - 1);
            let row = ((y / self.cell_h) as usize).min(self.rows - 1);
            let cell = row * self.cols + col;
            self.cell_of.push(cell as u32);
            self.start[cell + 1] += 1;
        }
        for i in 1..self.start.len() {
            self.start[i] += self.start[i - 1];
        }
        self.items.clear();
        self.items.resize(self.cell_of.len(), 0);
        let mut cursor = self.start.clone();
        for (i, cell) in self.cell_of.iter().enumerate() {
            let slot = &mut cursor[*cell as usize];
            self.items[*slot as usize] = i as u32;
            *slot += 1;
        }
    }

    fn ring(&self, of: usize, k: i64, mut visit: impl FnMut(usize)) {
        let cell = self.cell_of[of] as usize;
        let (col, row) = ((cell % self.cols) as i64, (cell / self.cols) as i64);
        let (cols, rows) = (self.cols as i64, self.rows as i64);
        let mut cell_at = |dx: i64, dy: i64| {
            let c = ((row + dy).rem_euclid(rows) * cols + (col + dx).rem_euclid(cols)) as usize;
            for item in &self.items[self.start[c] as usize..self.start[c + 1] as usize] {
                visit(*item as usize);
            }
        };
        for dy in -k..=k {
            if dy.abs() == k {
                for dx in -k..=k {
                    cell_at(dx, dy);
                }
            } else {
                cell_at(-k, dy);
                cell_at(k, dy);
            }
        }
    }

    fn max_ring(&self) -> i64 {
        (self.cols.max(self.rows) / 2 + 1) as i64
    }

    pub fn for_each_near(&self, of: usize, rings: i64, mut visit: impl FnMut(usize)) {
        for k in 0..=rings.min(self.max_ring()) {
            self.ring(of, k, &mut visit);
        }
    }

    pub fn nearest(&self, of: usize, range: f64, distance2: impl Fn(usize) -> f64) -> Option<usize> {
        let cell = self.cell_w.min(self.cell_h);
        let last = ((range / cell).ceil() as i64).min(self.max_ring());
        let mut best: Option<(f64, usize)> = None;
        for k in 0..=last {
            self.ring(of, k, |j| {
                if j == of {
                    return;
                }
                let d2 = distance2(j);
                // Why not keep the first hit on a tie: inspect scans linearly and must pick the same neighbour.
                if d2 <= range * range && best.is_none_or(|b| (d2, j) < b) {
                    best = Some((d2, j));
                }
            });
            let reach = k as f64 * cell;
            if best.is_some_and(|(d2, _)| d2 < reach * reach) {
                break;
            }
        }
        best.map(|b| b.1)
    }
}
