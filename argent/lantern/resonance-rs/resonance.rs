//! Stable rank and two-hop adjacency plan for the LANTERN resonance bridge.
//! The host owns normalization, degree policy, seed exclusions and user state.
//! All IDs are dense, ephemeral indices. There are no imports, allocations or IO.
#![cfg_attr(not(test), no_std)]

const EDGES: usize = 512;
const ARCS: usize = EDGES * 2;
const FRONTIER: usize = 6;
const BAD: u32 = u32::MAX;

#[repr(C)]
struct Frame {
    weight: [f64; ARCS],
    pair: [u32; EDGES], // low = subject, high = object
    first: [u32; ARCS], // edge index * 2 + reverse
    order: [u32; ARCS], // permutation of first, ties retain input order
    joins: [u32; ARCS], // sorted parent position << 16 | directed edge
    work: [u32; ARCS],
}

impl Frame {
    const EMPTY: Self = Self {
        weight: [0.; ARCS],
        pair: [0; EDGES],
        first: [0; ARCS],
        order: [0; ARCS],
        joins: [0; ARCS],
        work: [0; ARCS],
    };

    fn rank(&mut self, n: usize) {
        // Merge existing ordinals. Equal weights take the left item, including +/-0.
        let mut width = 1;
        let mut a = &mut self.order;
        let mut b = &mut self.work;
        let mut reversed = false;
        while width < n {
            let mut lo = 0;
            while lo < n {
                let mid = (lo + width).min(n);
                let end = (mid + width).min(n);
                let (mut i, mut j) = (lo, mid);
                for out in &mut b[lo..end] {
                    if j >= end
                        || (i < mid && self.weight[a[i] as usize] >= self.weight[a[j] as usize])
                    {
                        *out = a[i];
                        i += 1;
                    } else {
                        *out = a[j];
                        j += 1;
                    }
                }
                lo = end;
            }
            core::mem::swap(&mut a, &mut b);
            reversed = !reversed;
            width *= 2;
        }
        if reversed {
            b[..n].copy_from_slice(&a[..n]);
        }
    }

    fn plan(&mut self, m: usize, n: usize, expand: bool) -> u32 {
        if m > EDGES || n > m * 2 {
            return BAD;
        }
        for &p in &self.pair[..m] {
            if (p & 65535) as usize >= ARCS || (p >> 16) as usize >= ARCS {
                return BAD;
            }
        }
        let mut sorted = true;
        for i in 0..n {
            if self.first[i] as usize >= m * 2 || !self.weight[i].is_finite() {
                return BAD;
            }
            self.order[i] = i as u32;
            if i > 0 && self.weight[i] > self.weight[i - 1] {
                sorted = false;
            }
        }
        if !sorted {
            self.rank(n);
        }
        if !expand {
            return 0;
        }
        let mut heads = [0; FRONTIER];
        let mut used = 0;
        let mut size = 0;
        for pos in 0..n {
            let arc = self.first[self.order[pos] as usize] as usize;
            let p = self.pair[arc >> 1];
            let dest = if arc & 1 == 0 { p >> 16 } else { p & 65535 };
            if heads[..used].contains(&dest) {
                continue;
            }
            heads[used] = dest;
            used += 1;
            // Iteration order is that of input edges, independent of degree.
            // A self-loop contributes two degrees but just one outgoing edge.
            for (i, &item) in self.pair[..m].iter().enumerate() {
                let rev = if item & 65535 == dest {
                    0
                } else if item >> 16 == dest {
                    1
                } else {
                    continue;
                };
                self.joins[size] = ((pos as u32) << 16) | ((i as u32) << 1) | rev;
                size += 1;
            }
            if used == FRONTIER {
                break;
            }
        }
        size as u32
    }
}

#[cfg(target_arch = "wasm32")]
static mut FRAME: Frame = Frame::EMPTY;

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn frame_ptr() -> usize {
    core::ptr::addr_of_mut!(FRAME) as usize
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn frame_size() -> usize {
    core::mem::size_of::<Frame>()
}

#[cfg(target_arch = "wasm32")]
#[no_mangle]
pub extern "C" fn plan(m: usize, n: usize, expand: u32) -> u32 {
    // One synchronous, unshared instance with no imports or reentry.
    unsafe { (&mut *core::ptr::addr_of_mut!(FRAME)).plan(m, n, expand != 0) }
}

#[cfg(all(not(test), target_arch = "wasm32"))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pair(a: u32, b: u32) -> u32 {
        a | (b << 16)
    }
    #[test]
    fn isolated_and_invalid() {
        let mut f = Frame::EMPTY;
        assert_eq!(core::mem::size_of::<Frame>(), 26624);
        assert_eq!(f.plan(0, 0, true), 0);
        assert_eq!(f.plan(513, 1, true), BAD);
        assert_eq!(f.plan(1, 3, true), BAD);
        f.first[0] = 2;
        assert_eq!(f.plan(1, 1, false), BAD);
        f.first[0] = 0;
        f.weight[0] = f64::NAN;
        assert_eq!(f.plan(1, 1, true), BAD);
        f.weight[0] = 1.;
        f.pair[0] = pair(1024, 0);
        assert_eq!(f.plan(1, 1, true), BAD);
        f.pair[0] = pair(1, 1024);
        assert_eq!(f.plan(1, 1, true), BAD);
    }
    #[test]
    fn ranked_links_follow_stable_parents() {
        let mut f = Frame::EMPTY;
        f.pair[..5].copy_from_slice(&[pair(3, 4), pair(4, 4), pair(4, 2), pair(7, 2), pair(3, 4)]);
        f.first[..4].copy_from_slice(&[0, 2, 4, 9]);
        f.weight[..4].copy_from_slice(&[0.6, 0.6, 0.9, 0.3]);
        assert_eq!(f.plan(5, 4, true), 8);
        assert_eq!(f.order[..4], [2, 0, 1, 3]);
        assert_eq!(
            f.joins[..8],
            [5, 7, 65537, 65538, 65540, 65545, 196608, 196616]
        );
        assert_eq!(f.plan(5, 4, false), 0);
    }
    #[test]
    fn maximum_multigraph() {
        let mut f = Frame::EMPTY;
        for j in 0..EDGES {
            f.pair[j] = pair(0, 1);
        }
        for j in 0..ARCS {
            f.first[j] = j as u32;
            f.weight[j] = if j % 2 == 0 { -0.0 } else { 0.0 };
        }
        assert_eq!(f.plan(512, 1024, true), 1024);
        for j in 0..512 {
            assert_eq!(f.joins[j], (2 * j + 1) as u32);
            assert_eq!(f.joins[j + 512], 65536 + (2 * j) as u32);
        }
    }
    #[test]
    fn stable_order_and_six_distinct_heads() {
        let mut f = Frame::EMPTY;
        let mut seed = 323u32;
        for n in 1..=1024 {
            let m = (n + 1) / 2;
            for j in 0..m {
                f.pair[j] = pair((2 * j) as u32, (2 * j + 1) as u32);
            }
            for j in 0..n {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                f.weight[j] = ((seed >> 24) % 13) as f64;
                f.first[j] = j as u32;
            }
            let mut expected: Vec<_> = (0..n as u32).collect();
            expected.sort_by(|a, b| {
                f.weight[*b as usize]
                    .partial_cmp(&f.weight[*a as usize])
                    .unwrap()
            });
            assert_eq!(f.plan(m, n, true), n.min(6) as u32);
            assert_eq!(f.order[..n], expected);
            for k in 0..n.min(6) {
                assert_eq!(f.joins[k], ((k as u32) << 16) | (expected[k] ^ 1));
            }
        }
    }
}
