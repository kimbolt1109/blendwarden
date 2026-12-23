//! The promise in one property: whatever the guard lets through, the pool moves
//! the account's money only into the account's own position.

use crate::world::*;

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn pick<T: Copy>(&mut self, items: &[T]) -> T {
        items[(self.next() % items.len() as u64) as usize]
    }
}

#[test]
fn random_keeper_calls_never_move_value_out_of_the_account() {
    let mut rng = Rng(0x57E1_1A12_2026_1223);
    let (mut executed, mut refused) = (0, 0);
    for _ in 0..40 {
        let w = World::new(Rule::Guarded);
        w.e.cost_estimate().budget().reset_unlimited();
        let wealth = |w: &World| (w.net_holding(&w.xlm, 1), w.net_holding(&w.usdc, 0));
        for _ in 0..12 {
            let before = wealth(&w);
            let requests: Vec<_> = (0..1 + rng.next() % 3)
                .map(|_| {
                    // Three in four requests are ones a keeper would send.
                    if !rng.next().is_multiple_of(4) {
                        let (kind, asset) =
                            rng.pick(&[(REPAY, &w.usdc), (SUPPLY_COLLATERAL, &w.xlm), (SUPPLY_COLLATERAL, &w.usdc)]);
                        return request(kind, asset, rng.pick(&[1, 3, ONE, 7 * ONE, 20 * ONE]));
                    }
                    let kind = rng.pick(&[REPAY, SUPPLY_COLLATERAL, WITHDRAW_COLLATERAL, BORROW, SUPPLY, 1]);
                    let asset = if rng.next().is_multiple_of(2) { &w.usdc } else { &w.xlm };
                    request(kind, asset, rng.pick(&[1, ONE, 20 * ONE, USDC_CAP + 1]))
                })
                .collect();
            let to = if rng.next().is_multiple_of(8) { w.thief.clone() } else { w.account.clone() };
            if w.keeper_submit_to(&to, &requests) {
                executed += 1
            } else {
                refused += 1
            }
            let after = wealth(&w);
            // The pool rounds each request in its own favour by at most a few stroops.
            assert!(after.0 >= before.0 - 8 && after.1 >= before.1 - 8, "{before:?} -> {after:?}: {requests:?}");
            assert_eq!((w.balance(&w.xlm, &w.thief), w.balance(&w.usdc, &w.thief)), (0, 0));
        }
    }
    println!("480 random signed keeper calls: {executed} executed, {refused} refused, no value left the account");
    assert!(executed > 100 && refused > 100);
}
