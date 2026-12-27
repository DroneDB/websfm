/// Run as wasm (wasm-test.mjs), a test says why it failed through this import; its own
/// output goes nowhere there.
pub(crate) fn report_panics() {
    #[cfg(target_arch = "wasm32")]
    std::panic::set_hook(Box::new(|info| {
        #[link(wasm_import_module = "env")]
        extern "C" {
            fn report(at: *const u8, length: usize);
        }
        let text = info.to_string();
        // SAFETY: the runner reads `length` bytes at `at` before it returns.
        unsafe { report(text.as_ptr(), text.len()) }
    }));
}
