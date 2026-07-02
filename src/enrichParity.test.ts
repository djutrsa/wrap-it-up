// Parity test over the 3-symbol enricher contract (buildEnrichInput / WRAP_TOOL /
// applyEnrichmentObj) across enrich.ts, enrich.northstar.ts, enrich.writing.ts.
//
// CLAUDE.md mandates the three variants stay BYTE-PARALLEL; defects A (resurrected blank) and B
// (prompt not required) were precisely parity-DRIFT bugs that shipped because parallelism was
// enforced by memory. This test makes that bug class a red build instead of a dogfood incident.
// Locked semantics (the enrich.ts:107-126 contract, widened to null):
//   - model returned a NON-EMPTY prompt      -> use it                (provenance: model)
//   - model returned ""/null + NO current broken evidence -> honor the deliberate blank -> null
//                                                                     (provenance: placeholder)
//   - model returned ""/null + the note reports current broken evidence AND a draft prompt exists
//     -> suspicious blank: keep the draft    (provenance: blank_overridden)
//   - model OMITTED the field entirely       -> fall back to the draft (provenance:
//     local_draft_omitted; placeholder when the draft had no prompt either)
// Escalation trigger (written into ROADMAP): if a THIRD parity port is ever needed after this
// test exists, extract a shared module instead of porting again.
// Self-contained, keyless, no network. Run via `npm test`.

import * as assert from "assert";
import * as blind from "./core/enrich";
import * as northstar from "./core/enrich.northstar";
import * as writing from "./core/enrich.writing";
import { reduceEvents } from "./core/reduce";
import { WrapUp, SessionContext, WrapEvent } from "./core/types";

const VARIANTS = [
  { name: "enrich (chat-blind)", m: blind },
  { name: "enrich.northstar (chat-aware)", m: northstar },
  { name: "enrich.writing", m: writing },
] as const;

let failures = 0;
function check(name: string, fn: () => void) {
  try { fn(); console.log("  ok   " + name); }
  catch (e: any) { failures++; console.log("  FAIL " + name + "\n       " + (e && e.message)); }
}

const mkLocal = (over: Partial<WrapUp>): WrapUp => ({
  schemaVersion: 1, source: "wrap-it-up-recorder", title: "t", status: "Unknown", summary: "s",
  whatChanged: [], whatWorks: [], whatBroke: [], suggestedNextAction: "act",
  suggestedNextPrompt: null, suggestedCommitMessage: "c",
  capturedContext: { changedFiles: [], runOutput: [] }, enrichment: "pending", ...over,
});
// L1: a failure-anchored draft (current broken evidence + a draft prompt) — the resurrection shape
const L1 = mkLocal({ suggestedNextPrompt: "`npm test` is failing with exit 1: \"boom\". Fix it.", whatBroke: ["`npm test` failed (exit 1): boom"] });
// L2: a clean draft (no prompt, nothing broken) — the clean-stop shape
const L2 = mkLocal({});
// L3: a prompt without broken evidence (e.g. the changed-files review draft)
const L3 = mkLocal({ suggestedNextPrompt: "These files changed this session: a.ts. Review and continue." });
const P = (v: unknown) => ({ title: "T", status: "Working", summary: "S", whatChanged: [], whatWorks: [], whatBroke: [], suggestedNextAction: "A", suggestedNextAIPrompt: v, suggestedCommitMessage: "C" });
const OMITTED = (() => { const p: any = P("x"); delete p.suggestedNextAIPrompt; return p; })();

console.log("Enricher parity test (3-symbol contract):");

// ---- WRAP_TOOL: byte-parallel, and the prompt is REQUIRED everywhere (defect B) ----
check("WRAP_TOOL is deep-equal across all three variants", () => {
  assert.deepStrictEqual(northstar.WRAP_TOOL, blind.WRAP_TOOL, "northstar drifted from blind");
  assert.deepStrictEqual(writing.WRAP_TOOL, blind.WRAP_TOOL, "writing drifted from blind");
});
check("suggestedNextAIPrompt is a REQUIRED tool field in all three", () => {
  for (const v of VARIANTS) assert.ok((v.m.WRAP_TOOL.input_schema.required as string[]).includes("suggestedNextAIPrompt"), v.name);
});

// ---- merge semantics matrix: identical outcomes across the three variants (defect A) ----
type Case = { label: string; local: WrapUp; payload: any; wantPrompt: string | null; wantProv: string };
const CASES: Case[] = [
  { label: "non-empty prompt is used", local: L1, payload: P("do the thing"), wantPrompt: "do the thing", wantProv: "model" },
  { label: "deliberate \"\" on a clean stop -> null (never resurrect)", local: L2, payload: P(""), wantPrompt: null, wantProv: "placeholder" },
  { label: "deliberate null on a clean stop -> null (raw-JSON transport)", local: L2, payload: P(null), wantPrompt: null, wantProv: "placeholder" },
  { label: "whitespace-only counts as blank", local: L2, payload: P("   "), wantPrompt: null, wantProv: "placeholder" },
  { label: "\"\" with NO broken evidence -> blank honored even over a draft", local: L3, payload: P(""), wantPrompt: null, wantProv: "placeholder" },
  { label: "\"\" while broken evidence exists -> suspicious: keep the draft", local: L1, payload: P(""), wantPrompt: L1.suggestedNextPrompt, wantProv: "blank_overridden" },
  { label: "null while broken evidence exists -> suspicious: keep the draft", local: L1, payload: P(null), wantPrompt: L1.suggestedNextPrompt, wantProv: "blank_overridden" },
  { label: "field OMITTED -> fall back to the draft", local: L1, payload: OMITTED, wantPrompt: L1.suggestedNextPrompt, wantProv: "local_draft_omitted" },
  { label: "field OMITTED with no draft -> null placeholder", local: L2, payload: OMITTED, wantPrompt: null, wantProv: "placeholder" },
];
for (const c of CASES) {
  check("merge: " + c.label, () => {
    for (const v of VARIANTS) {
      const w = v.m.applyEnrichmentObj(c.local, c.payload);
      assert.strictEqual(w.suggestedNextPrompt, c.wantPrompt, `${v.name}: prompt`);
      assert.strictEqual(w.promptProvenance, c.wantProv, `${v.name}: provenance`);
    }
  });
}

// ---- the DETERMINISTIC DRAFT block each buildEnrichInput embeds carries identical keys ----
check("deterministic-draft JSON keys identical across variants", () => {
  const events: WrapEvent[] = [{ t: 1, kind: "doc.change", uri: "a.md", lang: "md", churn: 1, dirty: false }];
  const ctx: SessionContext = {
    events, derived: reduceEvents(events), workspaceName: "parity", dirtyBuffers: [],
    changedFileContents: [], span: { start: 1, end: 1 },
  };
  const keysOf = (user: string): string[] => {
    const m = user.match(/DETERMINISTIC DRAFT[^\n]*\n(\{[\s\S]*\})/);
    assert.ok(m, "draft block missing");
    return Object.keys(JSON.parse(m![1]));
  };
  const ref = keysOf(blind.buildEnrichInput(ctx, L1).user);
  assert.deepStrictEqual(keysOf(northstar.buildEnrichInput(ctx, L1).user), ref, "northstar keys");
  assert.deepStrictEqual(keysOf(writing.buildEnrichInput(ctx, L1).user), ref, "writing keys");
});

// ---- null-vs-empty instruction coherence: no variant may tell the model "set it to null" while
// its tool schema declares a string (a literal null violates the tool type on the API path) ----
check("no SYSTEM prompt instructs a null that the tool schema forbids", () => {
  const events: WrapEvent[] = [];
  const ctx: SessionContext = { events, derived: reduceEvents(events), workspaceName: "p", dirtyBuffers: [], changedFileContents: [], span: { start: 1, end: 1 } };
  for (const v of VARIANTS) {
    const sys = v.m.buildEnrichInput(ctx, L2).system;
    assert.ok(!/set it to null/i.test(sys), `${v.name}: SYSTEM says "set it to null" but the tool schema types the field as string`);
  }
});

if (failures) { console.log(`enricher parity test: ${failures} FAILED`); process.exit(1); }
console.log("enricher parity test: all passed");
