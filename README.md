# Wrap It Up

**One click turns a messy AI coding session into a note you can trust — what changed, what actually works, what broke, and the exact prompt to resume. One click brings you back.**

*A tiny always-on-top desktop widget for Claude Code and Kiro (CLI or IDE) — with a lighter VS Code / Cursor button too.*

<img src="media/wrap-it-up-widget.png" alt="The Wrap It Up widget — one calm button, always on top" width="307">

When you step away from a Claude Code or Kiro session, git keeps your *files* — but the *story* evaporates: what you changed, what's working, what's broken, what you were about to do next. Wrap It Up writes the story down: a short, trustworthy note plus a **paste-ready prompt** you can hand straight back to your AI, saved as plain markdown on your machine.

## Try it in one command

```bash
npx wrap-it-up
```

A small floating widget appears, already pointed at your current folder — nothing added to your project — on macOS / Windows / Linux. Click **Wrap it up** when you stop. Click **Where was I?** when you're back: your note reopens and the paste-ready prompt is already on your clipboard.

*Early and experimental. Runs on your machine. No tracking by default.*

## What's in the note

- **▶ Here is where to pick up** — your one next move, in plain language
- **A paste-ready prompt** you can hand straight back to your AI to keep going
- **What changed · what's working · what's broken** — based on what actually happened, not guesses
- a quick status and a draft commit message

Come back later, tap **Where was I?**, and it reopens your files and hands you the note. You're back in the flow before the coffee's poured.

## Where it lives

Mainly as a small **floating widget** on your desktop — always on top, never in the way, and it works whether you code in **Claude Code** or **Kiro** (CLI *or* IDE). One calm little pill:

- **Wrap it up** saves your place.
- **Where was I?** appears once you have something to come back to. Tap it and you're back — your paste-ready prompt is copied and your note reopens. Once you've returned, it tucks itself away, so the widget rests at a single calm button until your next wrap.
- **Drag** it anywhere by the grip on the left. **Right-click the widget — or its system-tray icon —** for everything else: **auto-wrap on session end** (a wrap saves itself when a Claude Code session ends there), which AI session it reads (Claude Code or Kiro), a Claude API key, start-at-login, whether pick-up reopens the note in your editor, and quit.
- Once installed, it **starts with your computer** and waits quietly in the **system tray** — close the little widget and it just tucks away there, ready when you need it (it only quits when you tell it to).
- When you come back, it quietly asks whether the note actually got you back in. Your answer stays on your machine (shared only if you've turned on "Share anonymous usage data") — it just helps the notes get better over time.

Prefer to stay inside your IDE? There's also a lighter **button for VS Code / Cursor** — convenient if you never leave the editor, though it only sees what happens there. The widget does more (see below).

## Why you can trust it

It only tells you things it actually saw. When it isn't sure, it *says so* — the status literally reads **Unknown** — an honest "not sure" beats a confident wrong guess that marches you down the wrong path. And it does **nothing** on your behalf: it never commits, pushes, or sends your work off somewhere. It just writes you a note.

## Private by default

- Your notes, session data, and settings live **on your machine** — plain local markdown in a `.wrap-it-up/` folder, no account, no cloud copy.
- It scrubs obvious secrets — keys, tokens, passwords — before writing anything down (best-effort, not a guarantee).
- **Telemetry is off by default.** There's an optional "Share anonymous usage data" toggle; turn it on and it sends only anonymous metadata (your rating, a "what was off" tag, coarse timings, version numbers, a random install id) — **never your code, prompts, or the wrap text**.
- The only things that ever leave your computer: the optional, consented AI request — a redacted digest of your session (skippable; the plain note always works) — and, **only if you opt in**, the anonymous usage metadata above. Nothing else.

## On a remote dev box (SSH)

Code on a devbox or Codespace through Claude Code or Kiro in the terminal? The note-writing engine runs right there — where your repo and your AI session's transcript actually live. No display needed, nothing heavy downloaded. One command does the right thing:

```bash
npx wrap-it-up         # no screen? wraps this folder right now, shows your note,
                       # and offers to make it automatic (one y/N, exact change shown first)
npx wrap-it-up wrap    # just wrap: → .wrap-it-up/wrapups/<timestamp>.md
npx wrap-it-up show    # prints your latest note
```

Want the loop to close itself? Install the hand-off hooks once per project:

```bash
npm i -g wrap-it-up                     # or stay on `npx wrap-it-up …` — either works
wrap-it-up hooks install                # Claude Code: end a session → a wrap is saved;
                                        #              start one → it opens with your latest hand-off
wrap-it-up hooks install --agent kiro   # Kiro: keeps a small steering file carrying your latest hand-off
```

It shows you the exact change before writing anything and asks first; `wrap-it-up hooks uninstall` removes exactly what it added. The installer proves the hook actually fires before writing it (and refuses if it can't), so the safety net you think you have is the one you have. Killed the terminal instead of ending the session? The next session start notices, wraps the dead session from its transcript, and hands you *that* note. The AI-polished wording works through your existing `claude` login, an `ANTHROPIC_API_KEY`, or your Kiro login — and without any of those you still get the plain, grounded note.

Using VS Code over Remote-SSH? The in-editor button runs on the remote host too (it's a workspace extension), so the recorder, your repo, and your notes stay together on the box.

**And your laptop widget can watch that box.** Right-click the widget (or its tray icon) → **Add remote project (SSH)…**, give it `user@devbox:/path/to/repo`, and the Wrap button now reaches over your own SSH keys, wraps on the devbox, and brings just the note home — "Where was I?" works before you've even SSH'd back in. It never stores a password, and if the box is unreachable it says *couldn't reach* honestly instead of showing you something stale.

## How it works — and why

A few deliberate choices under the hood:

- **It watches as you go; it doesn't reconstruct at the last second.** A lightweight recorder logs what actually happens — edits, errors that appear and clear, command results — and grounds the note in that. The **desktop widget** is the fuller experience: **with your okay, it also reads your AI session's transcript — a local file on your machine, never a running app** — so the note knows what you were *trying* to do — whether you code in **Claude Code** or **Kiro** (CLI or IDE). The in-editor button is lighter — it reads only editor evidence, not your AI chat.
- **The button waits; it never guesses you're back.** Wrapping up sets a quiet marker, and "Where was I?" lights up beside it — there's no fragile "are they back yet?" detection to get wrong. The marker clears only when *you* act (pick it up, wrap again, or dismiss), never on a stray keystroke — because mis-guessing "was that a real edit?" is exactly how a safety net vanishes at the worst moment. ("Where was I?" also stays hidden until there's actually something to return to.)
- **The truth comes from artifacts, not vibes.** Status and "what works / what broke" are grounded in real captured signals — a passed or failed run, an error that appeared or cleared, a diff hunk — so the note can't claim something the work doesn't back up. No signal? It says "Unknown" instead of bluffing — an honest blank beats a confident wrong turn.

## "Why not just `claude --resume`?"

Use both — they do different jobs. `--resume` re-opens the conversation on the same machine so you can keep typing; it hands back the scrollback, not the state of the work. A chat recap has the same limit: it repeats what the model *said* it did, which after a messy session isn't always what happened. Wrap It Up writes down what the captured evidence shows — run results, errors, diffs — in a plain markdown file that outlives the session, works for Kiro too, and can be handed to a teammate or a fresh agent. Wrap when you leave; resume if you want the chat back.

## Install it as a real app

Run it like any other desktop app — **auto-starting on login, living in your system tray, no terminal needed.**

**Windows — just download it:** grab the latest **installer `.exe`** (or the no-install **portable `.exe`**) from the [**Releases page**](https://github.com/djutrsa/wrap-it-up/releases/latest) and run it.

**macOS / Linux — no packaged download yet: build it yourself (two commands below), or just keep using `npx wrap-it-up`:**

```bash
npm run dist:win    # on Windows → dist/ : an installer .exe and a portable .exe
npm run dist:mac    # on macOS   → dist/ : a .dmg
```

Install it and it stays out of your way: it comes up quietly in the tray when you log in, and a single running copy is enough no matter how many times you launch it. No `claude` CLI? Right-click the tray → **Set Claude API key…** and the AI wraps work from your key alone (stored locally, encrypted when your OS supports it; the plain, no-AI wrap always works too). **Already using Kiro? You don't even need a key — the AI wraps run through your existing Kiro login.**

These builds aren't code-signed yet, so your OS warns you once on first run:

- **Windows:** *"Windows protected your PC"* → **More info → Run anyway**.
- **macOS:** right-click the app → **Open → Open** (or *System Settings → Privacy & Security → Open Anyway*). If it's flagged as "damaged," clear the download flag once: `xattr -dr com.apple.quarantine "/Applications/Wrap It Up.app"`.

## Run it from source

```bash
npm install
npm run dev
```

`npm run dev` builds the engine, watches it for changes, and launches the **desktop widget** (the main surface). Right-click the widget — or its tray icon — to choose which project it watches (it also asks the first time you wrap). Your notes land in a local `.wrap-it-up/` folder.

Prefer the in-editor button? Open the folder in VS Code / Cursor and press **F5**, then click **Wrap it up**.

## License

MIT — see [LICENSE](LICENSE).
