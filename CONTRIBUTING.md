# Contributing

Thanks for looking under the hood. Wrap It Up is early and maintained by one person — which means your issue genuinely changes what gets built next.

## The easiest way to help

**Open an issue.** Bug reports, confusing moments, "the note got this wrong", feature ideas — all welcome, no template required. Two things make a report instantly useful:

- what you expected the note (or widget) to do, and what it did instead
- which AI tool you were wrapping (Claude Code or Kiro, CLI or IDE) and your OS

I aim to respond within **24 hours**. [Discussions](https://github.com/djutrsa/wrap-it-up/discussions) are open too, for anything that isn't a bug.

**A note on honesty bugs:** if a wrap ever *claims* something that didn't happen — says a test passed that failed, invents a next move — that's the highest-priority kind of bug this project has. Please report it.

## Running it locally

```bash
npm install
npm run dev        # builds the engine, watches it, launches the desktop widget
```

Other useful commands:

```bash
npm test           # compiles + runs the adapter/staleness tests
npm run selftest   # engine self-check (the coding path must stay byte-stable)
npm start          # launch the widget without the watch build
node out/cli.js wrap --source auto --cwd <folder>   # headless wrap, no widget
```

Prefer the in-editor button? Open the folder in VS Code / Cursor and press **F5**.

## Sending a change

Small, focused PRs are easiest to land. Before opening one:

1. `npm test` should be green.
2. `npm run selftest` should pass — the coding-path output is deliberately byte-stable, so if your change moves it, say so in the PR and why.
3. If you touched a session parser (`src/claudeCode.ts`, `src/kiro.ts`, `src/kiroIde.ts`), include a test built from a *real* transcript sample — format guesses have shipped real bugs here before.

If you're unsure whether an idea fits, open an issue first and ask — it'll save you the work if the answer is "that's deliberately out of scope" (auto-triggers and background magic usually are: the deliberate click is the feature).
