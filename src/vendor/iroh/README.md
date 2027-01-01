Built from `iroh/`. Rebuild:

```sh
cd iroh
cargo build --release --target wasm32-unknown-unknown   # needs clang
wasm-bindgen --target web --no-typescript --out-dir ../src/vendor/iroh target/wasm32-unknown-unknown/release/iroh_media.wasm
```
