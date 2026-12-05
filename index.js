// Package entry for the Cordis loader.
//
// The loader resolves a linked plugin by its directory entry (`<dir>/index.js`),
// not through `package.json` exports, so a `link:` install needs this file to
// exist. It is a one-line shim, not legacy code: the implementation is the
// TypeScript build output in `dist/`, which `exports["."]` names as well.
export { Config, apply, inject, name } from './dist/index.js'
