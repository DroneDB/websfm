//! Two doubles side by side: the SIMD lanes of the app's target, and the same arithmetic
//! one by one elsewhere (native tests). Every operation is the scalar one in each lane, so
//! a kernel written over them gives the bits of one written over `f64`.

#[cfg(target_arch = "wasm32")]
pub use simd::*;
#[cfg(not(target_arch = "wasm32"))]
pub use scalar::*;

#[cfg(target_arch = "wasm32")]
mod simd {
    use core::arch::wasm32::*;

    #[derive(Clone, Copy)]
    pub struct Two(v128);
    /// A lane each of a comparison.
    #[derive(Clone, Copy)]
    pub struct Mask(v128);

    #[inline(always)]
    pub fn two(a: f64, b: f64) -> Two {
        Two(f64x2(a, b))
    }
    #[inline(always)]
    pub fn splat(a: f64) -> Two {
        Two(f64x2_splat(a))
    }
    /// The two f32 at `p`.
    #[inline(always)]
    pub unsafe fn load(p: *const f32) -> Two {
        Two(f64x2_promote_low_f32x4(v128_load64_zero(p as *const u64)))
    }
    /// Rounded to f32, at `p`.
    #[inline(always)]
    pub unsafe fn store(p: *mut f32, v: Two) {
        v128_store64_lane::<0>(f32x4_demote_f64x2_zero(v.0), p as *mut u64);
    }

    impl Two {
        #[inline(always)]
        pub fn lanes(self) -> [f64; 2] {
            [f64x2_extract_lane::<0>(self.0), f64x2_extract_lane::<1>(self.0)]
        }
        #[inline(always)]
        pub fn sqrt(self) -> Two {
            Two(f64x2_sqrt(self.0))
        }
        #[inline(always)]
        pub fn floor(self) -> Two {
            Two(f64x2_floor(self.0))
        }
        #[inline(always)]
        pub fn gt(self, o: Two) -> Mask {
            Mask(f64x2_gt(self.0, o.0))
        }
        #[inline(always)]
        pub fn ge(self, o: Two) -> Mask {
            Mask(f64x2_ge(self.0, o.0))
        }
        #[inline(always)]
        pub fn lt(self, o: Two) -> Mask {
            Mask(f64x2_lt(self.0, o.0))
        }
    }

    impl core::ops::Add for Two {
        type Output = Two;
        #[inline(always)]
        fn add(self, o: Two) -> Two {
            Two(f64x2_add(self.0, o.0))
        }
    }
    impl core::ops::Sub for Two {
        type Output = Two;
        #[inline(always)]
        fn sub(self, o: Two) -> Two {
            Two(f64x2_sub(self.0, o.0))
        }
    }
    impl core::ops::Mul for Two {
        type Output = Two;
        #[inline(always)]
        fn mul(self, o: Two) -> Two {
            Two(f64x2_mul(self.0, o.0))
        }
    }
    impl core::ops::Div for Two {
        type Output = Two;
        #[inline(always)]
        fn div(self, o: Two) -> Two {
            Two(f64x2_div(self.0, o.0))
        }
    }

    impl Mask {
        #[inline(always)]
        pub fn and(self, o: Mask) -> Mask {
            Mask(v128_and(self.0, o.0))
        }
        #[inline(always)]
        pub fn or(self, o: Mask) -> Mask {
            Mask(v128_or(self.0, o.0))
        }
        #[inline(always)]
        pub fn not(self) -> Mask {
            Mask(v128_not(self.0))
        }
        /// `a` where the lane is set, else `b`.
        #[inline(always)]
        pub fn pick(self, a: Two, b: Two) -> Two {
            Two(v128_bitselect(a.0, b.0, self.0))
        }
        #[inline(always)]
        pub fn lanes(self) -> [bool; 2] {
            let bits = i64x2_bitmask(self.0);
            [bits & 1 != 0, bits & 2 != 0]
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod scalar {
    #[derive(Clone, Copy)]
    pub struct Two([f64; 2]);
    #[derive(Clone, Copy)]
    pub struct Mask([bool; 2]);

    pub fn two(a: f64, b: f64) -> Two {
        Two([a, b])
    }
    pub fn splat(a: f64) -> Two {
        Two([a, a])
    }
    pub unsafe fn load(p: *const f32) -> Two {
        Two([*p as f64, *p.add(1) as f64])
    }
    pub unsafe fn store(p: *mut f32, v: Two) {
        *p = v.0[0] as f32;
        *p.add(1) = v.0[1] as f32;
    }
    fn zip(a: Two, b: Two, f: impl Fn(f64, f64) -> f64) -> Two {
        Two([f(a.0[0], b.0[0]), f(a.0[1], b.0[1])])
    }
    fn compare(a: Two, b: Two, f: impl Fn(f64, f64) -> bool) -> Mask {
        Mask([f(a.0[0], b.0[0]), f(a.0[1], b.0[1])])
    }
    impl Two {
        pub fn lanes(self) -> [f64; 2] {
            self.0
        }
        pub fn sqrt(self) -> Two {
            Two([self.0[0].sqrt(), self.0[1].sqrt()])
        }
        pub fn floor(self) -> Two {
            Two([self.0[0].floor(), self.0[1].floor()])
        }
        pub fn gt(self, o: Two) -> Mask {
            compare(self, o, |a, b| a > b)
        }
        pub fn ge(self, o: Two) -> Mask {
            compare(self, o, |a, b| a >= b)
        }
        pub fn lt(self, o: Two) -> Mask {
            compare(self, o, |a, b| a < b)
        }
    }
    impl core::ops::Add for Two {
        type Output = Two;
        fn add(self, o: Two) -> Two {
            zip(self, o, |a, b| a + b)
        }
    }
    impl core::ops::Sub for Two {
        type Output = Two;
        fn sub(self, o: Two) -> Two {
            zip(self, o, |a, b| a - b)
        }
    }
    impl core::ops::Mul for Two {
        type Output = Two;
        fn mul(self, o: Two) -> Two {
            zip(self, o, |a, b| a * b)
        }
    }
    impl core::ops::Div for Two {
        type Output = Two;
        fn div(self, o: Two) -> Two {
            zip(self, o, |a, b| a / b)
        }
    }
    impl Mask {
        pub fn and(self, o: Mask) -> Mask {
            Mask([self.0[0] && o.0[0], self.0[1] && o.0[1]])
        }
        pub fn or(self, o: Mask) -> Mask {
            Mask([self.0[0] || o.0[0], self.0[1] || o.0[1]])
        }
        pub fn not(self) -> Mask {
            Mask([!self.0[0], !self.0[1]])
        }
        pub fn pick(self, a: Two, b: Two) -> Two {
            Two([
                if self.0[0] { a.0[0] } else { b.0[0] },
                if self.0[1] { a.0[1] } else { b.0[1] },
            ])
        }
        pub fn lanes(self) -> [bool; 2] {
            self.0
        }
    }
}
