/**
 * The page script as text.
 *
 * Bun's text loader reads `runtime.js` off disk at runtime and inlines it during
 * a build, so `Page.addScriptToEvaluateOnNewDocument` receives the source
 * unchanged. The `@ts-ignore` is deliberate: TypeScript resolves `runtime.js` as
 * a module (whose IIFE exports nothing), so it cannot know this import yields a
 * `string`. The page-side types live in `runtime.js` itself, checked by
 * `tsconfig.runtime.json`.
 */
// @ts-ignore -- text loader: the imported value is the file contents
import RUNTIME from "./runtime.js" with { type: "text" };

export { RUNTIME };
