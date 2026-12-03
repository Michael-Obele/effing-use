# DX: how the page runtime is authored

`mobile/src/runtime.ts` was measured against two alternatives, because it is the
one file in either package you cannot read, navigate or lint as it stands.
Method, numbers and caveats: [`DX-runtime.md`](DX-runtime.md). Reproduce with
`bench/dx/page.ts`, `bench/dx/checkjs.ts`, `bench/dx/domcheck.ts` and
`bench/dx/runtime.ts`.

Summary: the three forms cost the same at runtime (all differences < 1 ms,
overlapping across runs) and bundle to within 130 B of each other. The one
durable difference is that **`String.raw` cannot be type-checked under any
config** while a real `.js` file can — but only when `checkJs`/`// @ts-check` is
on, and with `"DOM"` in `lib` for a second, page-only config.

Before finishing the conversion, update the docs that state the old rule:

- `mobile/src/runtime.ts` header comment ("No template literals: …") and its
  `String.raw` — the barrier it describes disappears with the change. Keep the
  `new Function(RUNTIME)` guard, which is what catches a stray `import`.
- `docs/MOBILE.md` §3 "How it works" — the single-injected-runtime bullet.
- `mobile/CHANGELOG.md` — a behaviour-neutral refactor entry.
- `mobile/README.md` Development section if the check commands change.
