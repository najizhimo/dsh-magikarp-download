// Bundle entry. The loader opens `<package>/index.js` directly (it does not
// follow `package.json`'s `main`/`exports`), so this file stays a stable shim
// and the implementation lives in `src/host/`.

export { apply, Config, inject } from './src/host/index.js'
