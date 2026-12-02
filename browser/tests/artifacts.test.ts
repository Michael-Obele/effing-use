import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { Config } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import {
  artifactRoot,
  listArtifacts,
  resolveArtifactPath,
} from "../src/browser/output.js";

// A config whose OUTPUT_DIR is a throwaway temp dir, so nothing this file
// writes can escape into the repo.
function makeConfig(outputDir: string): Config {
  return { ...loadConfig(), outputDir };
}

describe("resolveArtifactPath()", () => {
  test("a relative path resolves against OUTPUT_DIR, never the CWD", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-art-"));
    try {
      const config = makeConfig(dir);
      const p = await resolveArtifactPath(config, {
        path: "shots/hero.png",
        prefix: "shot",
        ext: "png",
      });
      expect(p).toBe(join(dir, "shots", "hero.png"));
      expect(p.startsWith(sep)).toBe(true); // absolute
      // The CWD is the repo, not the temp dir. If the implementation used
      // process.cwd() this would fail, which is the Docker bug being pinned.
      expect(p.startsWith(process.cwd())).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an absolute path is preserved", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-art-"));
    const other = await mkdtemp(join(tmpdir(), "effing-other-"));
    try {
      const config = makeConfig(dir);
      const target = join(other, "deep", "abs.png");
      const p = await resolveArtifactPath(config, {
        path: target,
        prefix: "shot",
        ext: "png",
      });
      expect(p).toBe(target);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });

  test("adds the extension when the caller leaves it off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-art-"));
    try {
      const config = makeConfig(dir);
      const p = await resolveArtifactPath(config, {
        path: "checkout",
        prefix: "shot",
        ext: "png",
      });
      expect(p.endsWith("checkout.png")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("keeps an extension the caller supplied", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-art-"));
    try {
      const config = makeConfig(dir);
      const p = await resolveArtifactPath(config, {
        path: "a.webp",
        prefix: "shot",
        ext: "png",
      });
      // Verbatim: the caller asked for webp and Playwright infers type from it.
      expect(p.endsWith("a.webp")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("dir + filename compose inside OUTPUT_DIR", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-art-"));
    try {
      const config = makeConfig(dir);
      const p = await resolveArtifactPath(config, {
        dir: "thrift-and-credit",
        filename: "reports-746.png",
        prefix: "shot",
        ext: "png",
      });
      expect(p).toBe(join(dir, "thrift-and-credit", "reports-746.png"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("with no hints it timestamps into OUTPUT_DIR", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-art-"));
    try {
      const config = makeConfig(dir);
      const p = await resolveArtifactPath(config, {
        prefix: "shot",
        ext: "png",
      });
      expect(p.startsWith(dir + sep)).toBe(true);
      expect(p).toContain("shot-");
      expect(p.endsWith(".png")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("creates the parent directory so the write cannot fail on ENOENT", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-art-"));
    try {
      const config = makeConfig(dir);
      const p = await resolveArtifactPath(config, {
        path: "a/b/c/d.png",
        prefix: "shot",
        ext: "png",
      });
      // Writing proves the mkdir happened; a missing parent would throw.
      await writeFile(p, "x");
      const listed = await listArtifacts(config, { filter: "d.png" });
      expect(listed.total).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("listArtifacts()", () => {
  test("newest first, with byte counts and absolute paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-list-"));
    try {
      const config = makeConfig(dir);
      await writeFile(join(dir, "older.png"), "1");
      await new Promise((r) => setTimeout(r, 12)); // mtime resolution
      await writeFile(join(dir, "newer.png"), "22");

      const out = await listArtifacts(config);
      expect(out.root).toBe(dir);
      expect(out.total).toBe(2);
      expect(out.entries[0].name).toBe("newer.png");
      expect(out.entries[0].bytes).toBe(2);
      expect(out.entries[0].path.startsWith(sep)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("filter matches on the full path, case-insensitively", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-list-"));
    try {
      const config = makeConfig(dir);
      await mkdir(join(dir, "Thrift-and-Credit"), { recursive: true });
      await writeFile(join(dir, "Thrift-and-Credit", "reports.png"), "x");
      await writeFile(join(dir, "other.png"), "x");

      const out = await listArtifacts(config, { filter: "thrift" });
      expect(out.total).toBe(1);
      expect(out.entries[0].name).toBe("reports.png");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("limit caps the page but total reports the truth", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-list-"));
    try {
      const config = makeConfig(dir);
      for (let i = 0; i < 5; i++) {
        await writeFile(join(dir, `f${i}.png`), "x");
      }
      const out = await listArtifacts(config, { limit: 2 });
      expect(out.entries.length).toBe(2);
      expect(out.total).toBe(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a missing OUTPUT_DIR lists nothing instead of throwing", async () => {
    const dir = join(tmpdir(), `effing-missing-${Date.now()}`);
    const config = makeConfig(dir);
    const out = await listArtifacts(config);
    expect(out.total).toBe(0);
    expect(out.entries).toEqual([]);
  });

  test("skips node_modules so a stray install cannot flood the listing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effing-list-"));
    try {
      const config = makeConfig(dir);
      await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(dir, "node_modules", "pkg", "noise.png"), "x");
      await writeFile(join(dir, "keep.png"), "x");

      const out = await listArtifacts(config);
      expect(out.total).toBe(1);
      expect(out.entries[0].name).toBe("keep.png");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("artifactRoot()", () => {
  test("is absolute even when OUTPUT_DIR is relative", async () => {
    const config = makeConfig(".browser-use");
    expect(artifactRoot(config)).toBe(join(process.cwd(), ".browser-use"));
  });
});
