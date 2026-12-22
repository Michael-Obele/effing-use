import { defineTool } from "tmcp/tool";
import { tool } from "tmcp/utils";
import * as v from "valibot";
import { loadConfig } from "../config.js";
import {
  getPage,
  recordCall,
  touchSession,
  WINDOW_PARAM_DESCRIPTION,
} from "../browser/session.js";
import { doObserve } from "../browser/engine.js";
import { EngineError } from "../browser/refs.js";
import { appendCall, journalPath } from "../browser/journal.js";
import { listArtifacts } from "../browser/output.js";

type ObserveArgs = {
  kind: string;
  target?: string;
  limit?: number;
  sessionId?: string;
  window?: string;
  inline?: boolean;
  mode?: "full" | "delta";
  scope?: string;
  since?: string;
  filter?: string;
  level?: string;
  offset?: number;
  path?: string;
  dir?: string;
  filename?: string;
};

async function runObserve(
  args: ObserveArgs,
  config: ReturnType<typeof loadConfig>,
): Promise<Record<string, unknown>> {
  const {
    kind,
    target,
    limit,
    sessionId,
    window,
    mode,
    scope,
    since,
    filter,
    level,
    offset,
    path,
    dir,
    filename,
  } = args;
  const sid = sessionId ?? "default";
  // Echoed in every envelope so the agent can see what it targeted.
  const echoed = window !== undefined ? { window } : {};
  try {
    // A filesystem read must not launch or touch a browser, so it is answered
    // before getPage(). `filter` narrows the listing; `limit` caps it.
    if (kind === "artifacts") {
      if (window !== undefined) {
        return {
          ok: false,
          code: "E_BAD_INPUT",
          message:
            "window cannot be used with kind=artifacts: it reads files, not a browser window.",
          hint: "Drop window, or use a browser-backed kind.",
          ...echoed,
          journal: journalPath(config, sid),
        };
      }
      const listed = await listArtifacts(config, {
        filter,
        limit: limit ?? 50,
      });
      return { ok: true, kind, ...listed };
    }
    const page = await getPage(config, sid, window);
    const result = await doObserve(page, config, kind, target, limit, {
      sessionId: sid,
      mode: mode as "full" | "delta" | undefined,
      scope,
      since,
      filter,
      level,
      offset,
      path,
      dir,
      filename,
    });
    return { ok: true, kind, ...echoed, ...result };
  } catch (e) {
    if (e instanceof EngineError)
      return {
        ok: false,
        code: e.code,
        message: e.message,
        hint: e.hint,
        ...echoed,
        journal: journalPath(config, sid),
      };
    return {
      ok: false,
      code: "E_BAD_INPUT",
      message: e instanceof Error ? e.message : String(e),
      hint: "Retry the observe call.",
      ...echoed,
      journal: journalPath(config, sid),
    };
  }
}

export const observeTool = defineTool(
  {
    name: "browser_observe",
    description:
      'Read browser state without changing it: snapshot (element refs), screenshot (viewport by default, target "full" for full-page), url, title, console logs, network requests, error summaries, tab list, focused element, artifacts (files already written under OUTPUT_DIR, newest first). Screenshots accept path, dir or filename to choose where the file lands; a relative path resolves against OUTPUT_DIR and the reply always carries an absolute path. Console/network read the persisted session journal; use since/filter/level/offset to narrow. Snapshots are capped; full content is saved to a file path. Call snapshot before act to get refs.',
    schema: v.object({
      kind: v.picklist([
        "snapshot",
        "screenshot",
        "url",
        "title",
        "errors",
        "console",
        "network",
        "tabs",
        "focused",
        "artifacts",
      ]),
      target: v.optional(v.string()),
      limit: v.optional(v.number()),
      sessionId: v.optional(v.string()),
      window: v.optional(
        v.pipe(v.string(), v.description(WINDOW_PARAM_DESCRIPTION)),
      ),
      inline: v.optional(v.boolean()),
      mode: v.optional(v.picklist(["full", "delta"])),
      scope: v.optional(v.string()),
      since: v.optional(v.string()),
      filter: v.optional(v.string()),
      level: v.optional(v.string()),
      offset: v.optional(v.number()),
      path: v.optional(v.string()),
      dir: v.optional(v.string()),
      filename: v.optional(v.string()),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async (args) => {
    // Telemetry in `finally` so success, expected errors, and throws are all
    // timed without touching the handler's control flow.
    const t0 = Date.now();
    const sid = (args as ObserveArgs).sessionId ?? "default";
    const key = String((args as ObserveArgs).kind ?? "unknown");
    try {
      const config = loadConfig();
      const result = await runObserve(args as ObserveArgs, config);
      await journalCall(config, sid, "observe", key, Date.now() - t0, result);
      return tool.text(JSON.stringify(result));
    } finally {
      recordCall("observe", key, Date.now() - t0, sid);
      touchSession(sid);
    }
  },
);

// Journal the call after the result is known. Journal I/O must never fail a tool
// call, so errors are swallowed.
async function journalCall(
  config: ReturnType<typeof loadConfig>,
  sid: string,
  toolName: "observe" | "extract",
  key: string,
  durationMs: number,
  result: Record<string, unknown>,
): Promise<void> {
  try {
    const ok = result.ok === true;
    const code = typeof result.code === "string" ? result.code : undefined;
    const url = typeof result.url === "string" ? result.url : undefined;
    const path = typeof result.path === "string" ? result.path : undefined;
    await appendCall(config, sid, {
      tool: toolName,
      key,
      durationMs,
      ok,
      ...(code ? { code } : {}),
      ...(url ? { url } : {}),
      ...(path ? { path } : {}),
    });
  } catch {
    // swallow: journaling never breaks a tool call
  }
}
