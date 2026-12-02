import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { Config } from "../config.js";

export async function saveText(
  config: Config,
  filename: string,
  text: string,
): Promise<string> {
  await mkdir(config.outputDir, { recursive: true });
  const path = join(config.outputDir, filename);
  await writeFile(path, text, "utf-8");
  return path;
}

export function cap(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text:
      text.slice(0, maxChars) +
      `\n…[truncated ${text.length - maxChars} chars, see file]`,
    truncated: true,
  };
}

export function stamp(prefix: string, ext: string): string {
  return `${prefix}-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`;
}

/** The artifact root as an absolute path. */
export function artifactRoot(config: Config): string {
  return resolve(config.outputDir);
}

/**
 * Resolve where an artifact (screenshot, PDF, trace) should be written, and
 * create its parent directory. Returns an ABSOLUTE path.
 *
 * The caller steers it three ways, most specific first:
 *   path      the exact target file
 *   dir       a directory to write into
 *   filename  a name inside that directory
 *
 * A relative `path` or `dir` resolves against `OUTPUT_DIR`, never against the
 * server's working directory. That distinction is the whole point: Playwright
 * resolves a relative `path` against `process.cwd()` on its own, which under
 * Docker is a path inside the container, so the file the caller was told
 * about could not be opened. Absolute wins for the same reason: no guessing.
 */
export async function resolveArtifactPath(
  config: Config,
  opts: {
    path?: string;
    dir?: string;
    filename?: string;
    prefix: string;
    ext: string;
  },
): Promise<string> {
  const root = artifactRoot(config);
  const under = (p: string) => (isAbsolute(p) ? p : resolve(root, p));
  const withExt = (p: string) => (extname(p) ? p : `${p}.${opts.ext}`);

  let target: string;
  if (opts.path) {
    target = withExt(under(opts.path));
  } else {
    const dir = opts.dir ? under(opts.dir) : root;
    target = join(dir, withExt(opts.filename ?? stamp(opts.prefix, opts.ext)));
  }
  await mkdir(dirname(target), { recursive: true });
  return target;
}

export interface ArtifactEntry {
  path: string;
  name: string;
  bytes: number;
  modifiedAt: string;
}

const SKIP_DIRS = new Set(["node_modules", ".git"]);

/**
 * Newest-first listing of files under `OUTPUT_DIR`.
 *
 * Writing an artifact is only half of it: the next call has to be able to find
 * what the previous one wrote. Without this the caller has to remember a
 * timestamped filename, which an agent will not do.
 *
 * Recursive but shallow (depth 4) and capped, so a runaway journal directory
 * cannot flatten the response.
 */
export async function listArtifacts(
  config: Config,
  opts: { filter?: string; limit?: number } = {},
): Promise<{ root: string; entries: ArtifactEntry[]; total: number }> {
  const root = artifactRoot(config);
  const needle = opts.filter?.toLowerCase();
  const found: ArtifactEntry[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    // encoding:"utf8" keeps Dirent names as strings; without it the overload
    // resolves to Buffer names and every join() below fails to type-check.
    const items = await readdir(dir, {
      withFileTypes: true,
      encoding: "utf8",
    }).catch(() => null);
    if (!items) return; // missing or unreadable directory: nothing to list
    for (const item of items) {
      const full = join(dir, item.name);
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!item.isFile()) continue;
      if (needle && !full.toLowerCase().includes(needle)) continue;
      const s = await stat(full).catch(() => null);
      if (!s) continue;
      found.push({
        path: full,
        name: item.name,
        bytes: s.size,
        modifiedAt: s.mtime.toISOString(),
      });
    }
  };

  await walk(root, 0);
  found.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
  return { root, entries: found.slice(0, limit), total: found.length };
}
