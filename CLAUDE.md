# Maxela design rules (apply to all UI work)

- NO emojis anywhere in the UI (admin, guest page, any page). Use icons (the Lucide/featherIcon icons the pages already use) or plain words.
- NO blue anywhere. Colors: ink/greys, green, amber, red, as defined in the :root variables.
- Every button must set its own text color (iPhone Safari paints buttons blue by default).
- Plain language, no ALL CAPS shouting labels.
- Anything added to the More menu goes into the shared destinations list in checkin-admin.html, so it is also offered in Tab bar layout.

# Git safety (before every commit)

- Run `git status` and look at the staged changes before every commit. If the commit would delete files you did not mean to delete, or deletes a large number of files, stop: fix the index with `git reset` (it leaves the files on disk) and never commit it.
- Clear a stale `.git/index.lock` only after checking that no git process is running (`pgrep -fl git`). Then run `git reset` and check `git status` again before committing.

Read first: docs/GUEST_ADMIN_PLAN.md, docs/AGENT_HANDOFF.md, docs/OPERATIONS.md. Every push to main deploys the website live (Firebase Hosting); never run `firebase deploy` by hand for Hosting. Cloud Functions are not deployed by a push: the WhatsApp bot functions are deployed by hand with `firebase deploy --only functions:whatsapp --project sleepy-5c962`, which is OK. Before any functions deploy, merge the latest `origin/main` into your copy: the deploy is refused otherwise (`scripts/require-latest-main.js`, see docs/OPERATIONS.md). Never deploy from an outdated copy or branch.

# How we work (every time, without being asked)

1. New feature or bigger change: run /grill-with-docs first (questions one by one, plain words, written for a phone), then write a short spec and wait for the owner's OK before building.
2. Big direction decision (2+ real options with tradeoffs): run the Council. Give the verdict, the minority view and your recommendation.
3. Building: superpowers test-driven-development. Bugs: superpowers systematic-debugging; find the root cause before fixing.
4. Before editing engine or page code: GitNexus impact (section below). If `.gitnexus/run.cjs` is missing, fix that first with `bunx gitnexus@latest analyze --index-only` (not npx) and confirm `impact` runs.
5. Library or Firebase questions: context7, not memory.
6. Before going live: code-review on the change, then Playwright plus gstack /qa on pricing-v2 at 390 wide, tested like a normal non-technical user. UI work also gets the gstack design review.
7. Weekly: gstack /retro alongside the weekly pricing report.
8. Page text: plain language (copy-editing skill).
9. Not now: Strix (only before selling the PMS) and Supabase (we stay on Firebase).

If a skill named here is not installed in the session, say so in one line and do that step by hand. Never skip a step silently.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **app** (2368 symbols, 4841 relationships, 169 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Always Do

- **MUST run impact before editing.** Use `impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`; report callers, processes, and risk. Never substitute grep for graph analysis.
- **MUST analyze graph changes before committing.** Use `detect_changes({scope: "all"})` (MCP) or `node .gitnexus/run.cjs detect-changes --scope all --repo .` (CLI fallback). `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review: `detect_changes({scope: "compare", base_ref: "main"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "main" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

## Never Do

- NEVER edit a function, class, or method before MCP/CLI impact analysis.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` which understands the call graph.
- NEVER commit before MCP/CLI graph change analysis.

## Resources

| Resource | Use for |
| --- | --- |
| `gitnexus://repo/app/context` | Codebase overview, check index freshness |
| `gitnexus://repo/app/clusters` | All functional areas |
| `gitnexus://repo/app/processes` | All execution flows |
| `gitnexus://repo/app/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
| --- | --- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
