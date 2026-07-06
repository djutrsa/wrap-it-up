# Wrap It Up on a remote dev box (SSH)

Code on a devbox or Codespace through Claude Code or Kiro in the terminal? The note-writing engine runs right there — where your repo and your AI session's transcript actually live. No display needed, nothing heavy downloaded. One command does the right thing:

```bash
npx wrap-it-up         # no screen? wraps this folder right now, shows your note,
                       # and offers to make it automatic (one y/N, exact change shown first)
npx wrap-it-up wrap    # just wrap: → .wrap-it-up/wrapups/<timestamp>.md
npx wrap-it-up show    # prints your latest note
```

## Hand-off hooks: let the loop close itself

Install the hooks once per project:

```bash
npm i -g wrap-it-up                     # or stay on `npx wrap-it-up …` — either works
wrap-it-up hooks install                # Claude Code: end a session → a wrap is saved;
                                        #              start one → it opens with your latest hand-off
wrap-it-up hooks install --agent kiro   # Kiro: keeps a small steering file carrying your latest hand-off
```

It shows you the exact change before writing anything and asks first; `wrap-it-up hooks uninstall` removes exactly what it added. The installer proves the hook actually fires before writing it (and refuses if it can't), so the safety net you think you have is the one you have. Killed the terminal instead of ending the session? The next session start notices, wraps the dead session from its transcript, and hands you *that* note. The AI-polished wording works through your existing `claude` login, an `ANTHROPIC_API_KEY`, or your Kiro login — and without any of those you still get the plain, grounded note.

## VS Code over Remote-SSH

The in-editor button runs on the remote host too (it's a workspace extension), so the recorder, your repo, and your notes stay together on the box.

## Your laptop widget can watch that box

Right-click the widget (or its tray icon) → **Add remote project (SSH)…**, give it `user@devbox:/path/to/repo`, and the Wrap button now reaches over your own SSH keys, wraps on the devbox, and brings just the note home — "Where was I?" works before you've even SSH'd back in. It never stores a password, and if the box is unreachable it says *couldn't reach* honestly instead of showing you something stale.
