// Independent, exhaustive reference for synthetic inputs only. No database,
// network, permissions or production dispatch. One batch row per portfolio.
use std::io::{self, BufRead};
use std::time::Instant;

#[derive(Clone, Copy)]
struct Item {
    value: i128,
    cash: i128,
    // Symmetric conflict relation. Missing dependencies point past the end.
    excludes: u32,
    needs: u32,
}

#[derive(Clone, Copy, Default)]
struct Plan {
    value: i128,
    cash: i128,
    mask: u32,
}

impl Plan {
    fn better(self, other: Plan) -> bool {
        // Prefer the earlier canonical key at the first difference.
        (self.value, -self.cash, 32 - self.mask.count_ones(), self.mask.reverse_bits())
            > (other.value, -other.cash, 32 - other.mask.count_ones(), other.mask.reverse_bits())
    }
}

fn solve(items: &[Item], cap: i128) -> (Plan, Vec<Plan>, Vec<Option<i128>>) {
    let n = items.len();
    let mut best = Plan::default();
    let mut without = vec![best; n];
    let mut forced = vec![None; n];
    'plans: for mask in 1..(1u32 << n) {
        let mut p = Plan { mask, ..Plan::default() };
        let mut left = mask;
        while left != 0 {
            let item = items[left.trailing_zeros() as usize];
            if mask & item.excludes != 0 || mask & item.needs != item.needs {
                continue 'plans;
            }
            p.cash += item.cash;
            if p.cash > cap {
                continue 'plans;
            }
            p.value += item.value;
            left &= left - 1;
        }
        if p.better(best) {
            best = p;
        }
        for i in 0..n {
            if mask & (1 << i) == 0 {
                if p.better(without[i]) {
                    without[i] = p;
                }
            } else {
                forced[i] = Some(p.value.max(forced[i].unwrap_or(i128::MIN)));
            }
        }
    }
    (best, without, forced)
}

fn main() {
    for line in io::stdin().lock().lines() {
        let line = line.expect("input");
        let mut fields = line.split_whitespace();
        let cap: i128 = fields.next().unwrap().parse().unwrap();
        let mut items = vec![];
        for cell in fields {
            let mut parts = cell.split(',');
            let item = Item {
                value: parts.next().unwrap().parse().unwrap(),
                cash: parts.next().unwrap().parse().unwrap(),
                excludes: parts.next().unwrap().parse().unwrap(),
                needs: parts.next().unwrap().parse().unwrap(),
            };
            assert!(parts.next().is_none() && item.cash >= 0);
            items.push(item);
        }
        assert!((1..=16).contains(&items.len()) && cap >= 0);
        let start = Instant::now();
        let (best, alternatives, forced) = solve(&items, cap);
        let elapsed = start.elapsed().as_nanos();
        print!("{} {} {}", elapsed, best.mask, best.value);
        for (alt, value) in alternatives.iter().zip(forced) {
            print!(" {},{},{}", alt.mask, alt.value, value.map_or("-".into(), |v| v.to_string()));
        }
        println!();
    }
}
