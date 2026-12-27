// The cargo runner for tests that have to run as wasm32-unknown-unknown, the target of the
// app: a SIMD path does not exist in a native build, and another wasm target links other
// libm routines. There is no output but what a test reports; a failure is a trap.
//
//   CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUNNER="node $PWD/crates/wasm-test.mjs" \
//   cargo test --manifest-path crates/Cargo.toml -p sift -p matching --release --lib --target wasm32-unknown-unknown
import { readFile } from 'node:fs/promises'
import process from 'node:process'

const module = await WebAssembly.compile(await readFile(process.argv[2]))
let memory
const report = (at, length) =>
  console.error(new TextDecoder().decode(new Uint8Array(memory.buffer, at, length)))
const imports = { env: { report } }
// The bindings' imports are for a page; no test calls one.
for (const { module: from, name, kind } of WebAssembly.Module.imports(module))
  if (kind === 'function' && !imports[from]?.[name])
    (imports[from] ??= {})[name] = () => {
      throw new Error(`${from}.${name} is not there in a test`)
    }
const instance = await WebAssembly.instantiate(module, imports)
memory = instance.exports.memory
try {
  instance.exports.main(0, 0)
  console.log('wasm tests passed')
} catch (e) {
  console.error(`wasm tests failed: ${e.message}`)
  process.exitCode = 1
}
