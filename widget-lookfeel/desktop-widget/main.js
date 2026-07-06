const { app, BrowserWindow, ipcMain, globalShortcut, powerMonitor, screen, dialog, shell, clipboard, Menu, Tray, nativeImage, safeStorage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

// The looprec launch-asset recorder renders at 3x so captured frames stay crisp through GIF
// scaling; a device-scale switch only takes effect before app ready, hence here, not in runSmoke.
if (process.argv.some((a) => a.startsWith('--smoke=looprec') || a.startsWith('--smoke=polishwatch'))) app.commandLine.appendSwitch('force-device-scale-factor', '3');

// Pin the app identity BEFORE the single-instance lock or any getPath('userData') read, so every
// launch method — installed app, `npm start`, and `npx wrap-it-up` — shares ONE userData dir + lock.
// The installed app already resolves to 'wrap-it-up' (root package name); this just makes it explicit
// and stops dev/npx from splintering into separate wrap-it-up-widget / Electron config profiles.
app.setName('wrap-it-up');

// Single instance: a second launch (e.g. the login-item AND a manual click) must NOT open a second
// widget — it just reveals the one already running. requestSingleInstanceLock() returns false in the
// second process; quit it immediately. Top-level return is legal in a CommonJS main module.
if (!app.requestSingleInstanceLock()) {
  if (process.argv.some((a) => a.startsWith('--smoke'))) { try { process.stdout.write('\n' + JSON.stringify({ ok: true, check: 'second-instance-exits', pid: process.pid }) + '\n'); } catch { /* ignore */ } }
  app.quit();
  return;
}
app.on('second-instance', (_e, argv) => { seedProjectFromArgv(argv); revealWidget(); });

// Distinguishes "user hid the widget" (keep running in the tray) from "user really wants to quit".
// Without it, the first window close would end the app.
app.isQuitting = false;

// recorder_version = the ENGINE version (the thing that produces the wrap), not the widget shell —
// that's the version contrast that makes "are new notes better?" meaningful. Root package.json is
// two levels up from this widget folder. Best-effort current version (the wrap doesn't yet stamp its own).
const APP_VERSION = (() => {
  try {
    // Packaged: the app's own version (canonical API). Dev (`electron <path>`): app.getVersion()
    // can report Electron's version, so read the repo package.json to keep the real product version.
    return app.isPackaged ? app.getVersion() : require(path.join(__dirname, '..', '..', 'package.json')).version;
  } catch { try { return app.getVersion(); } catch { return null; } }
})();

let win;
let didFinishCount = 0;   // increments on each widget did-finish-load (used by the crash-recreate smoke)

// ---- feedback card: a passive, PERSISTENT re-entry card ----
// One at a time. The card STAYS until you vote or close it — no auto-dismiss (it must never vanish
// before you can answer). main writes exactly one feedback row per press via the engine.
let card = null;            // the card BrowserWindow
let cardCtx = null;         // { folder, wrapId, eventId, pressTs, prevEventId }
let cardResolved = false;   // Clock-1 row is written exactly once
let cardX = 0, cardBottomY = 0;   // bottom-anchored so height changes grow the card upward
const CARD_W = 360, CARD_H0 = 150;

function createWindow() {
  const W = 300, H = 184;                       // window includes a transparent margin for the soft shadow
  const area = screen.getPrimaryDisplay().workAreaSize;

  win = new BrowserWindow({
    width: W,
    height: H,
    x: Math.round(area.width - W - 40),         // start bottom-right, above the taskbar
    y: Math.round(area.height - H - 56),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,                           // the widget draws its own warm shadow
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    show: false,                                // shown explicitly after load (unless launched --hidden)
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });

  win.setAlwaysOnTop(true, 'screen-saver');     // float above normal app windows
  win.loadFile(path.join(__dirname, 'widget.html')); // robust regardless of launch cwd

  // Start fully click-through; the renderer flips this on/off as the cursor enters/leaves the widget,
  // so the transparent area around the widget never blocks clicks to the apps underneath.
  win.setIgnoreMouseEvents(true, { forward: true });

  // Rehydrate "Where was I?" from disk once the UI is ready: if the remembered project
  // already has a wrap, enable the resume button on launch instead of only after a fresh
  // wrap this session.
  win.webContents.on('did-finish-load', () => {
    didFinishCount++;
    if (!launchedHidden()) win.show();          // reveal now; a login-launch with --hidden stays in the tray
    const t = wrapTarget();
    // Show "Where was I?" on launch only if there's a wrap AND it hasn't already been resumed
    // (reentryConsumed). A consumed re-entry stays collapsed across relaunch until the next wrap.
    // No project chosen yet → rest the pill on a single "Choose folder" button (onboarding). The
    // installed/login launch hits this until a folder is picked; the terminal (npx --project) seeds one.
    // A remote entry counts by its LOCAL note namespace (that's where its wraps land).
    if (!t) win.webContents.send('hydrate', { noFolder: true, theme: readCfg().colorTheme || 'honey' });
    else {
      // polishing must hydrate even when the re-entry was consumed (wrap → resume → quit →
      // relaunch mid-polish), so the send condition is hasSave OR polishing, not hasSave alone.
      const polishing = resumePolishState();
      const hasSave = hasExistingWrap(t.dir) && !readCfg().reentryConsumed;
      if (hasSave || polishing) win.webContents.send('hydrate', { hasSave, polishing, theme: readCfg().colorTheme || 'honey' });
    }
    win.webContents.send('set-theme', readCfg().colorTheme || 'honey');
  });

  // Right-click on the body flows through the renderer ('contextmenu' → 'show-menu'). The grip is the
  // one -webkit-app-region:drag surface (a window caption), so a right-click THERE is a non-client
  // click the renderer never sees — this catches it and shows the same menu. Covers both surfaces.
  win.on('system-context-menu', (e) => { e.preventDefault(); popupWidgetMenu(); });

  // Keep the feedback card pinned to the widget as it moves (incl. native-grip drag) so it never
  // drifts away, and so a card that opened clipped at a screen edge follows the widget back into
  // view. No-op when no card is open. 'move' fires continuously during the OS drag.
  win.on('move', () => { placeCard(); signalCardMoving(); });

  // Closing the widget (✕ / Esc / OS) HIDES it — the app keeps running in the tray. Only an explicit
  // quit (quitApp) lets the window actually close. Without this, the first close would end the app.
  win.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); hideWidget(); } });
}

// ---- headless lifecycle smoke (no clicking; driven by lifecycle-smoke.js). Each sub-check prints a
// single last-line JSON object — same discipline as the engine — so the driver can parse it. ----
function smokeMode() { const a = process.argv.find((x) => x.startsWith('--smoke')); return a ? (a.split('=')[1] || 'boot') : null; }
function smokeLog(o) { try { process.stdout.write('\n' + JSON.stringify(o) + '\n'); } catch { /* ignore */ } }
function runSmoke(mode) {
  if (mode === 'hold') { smokeLog({ ok: true, check: 'hold', pid: process.pid }); return; }   // stay alive; the driver kills us
  if (mode === 'trayprobe') {
    // Verify the tray icon actually decodes to a non-empty image (this Electron's PNG codec is broken,
    // so trayImage() uses raw-pixel createFromBitmap). Writes to a file so a Start-Process launch can read it.
    let result;
    try { const im = trayImage(); result = { ok: !im.isEmpty(), check: 'trayprobe', empty: im.isEmpty(), size: im.getSize() }; }
    catch (e) { result = { ok: false, check: 'trayprobe', err: String((e && e.message) || e) }; }
    try { fs.writeFileSync(path.join(app.getPath('temp'), 'wiu-trayprobe.json'), JSON.stringify(result)); } catch { /* ignore */ }
    smokeLog(result);
    quitApp();
    return;
  }
  if (mode === 'menudump') {
    // Headless check of the right-click / tray menu: dump each item's label + checkbox state AND prove
    // Electron accepts the template — so a driver can assert the toggles (e.g. "Open wrap-up in editor")
    // are present and well-formed without a human right-clicking. Writes to a file like trayprobe does.
    let result;
    try {
      const items = buildMenuTemplate().map((i) => ({ label: i.label, type: i.type || 'normal', checked: i.checked }));
      Menu.buildFromTemplate(buildMenuTemplate());
      result = { ok: true, check: 'menudump', items };
    } catch (e) { result = { ok: false, check: 'menudump', err: String((e && e.message) || e) }; }
    try { fs.writeFileSync(path.join(app.getPath('temp'), 'wiu-menudump.json'), JSON.stringify(result)); } catch { /* ignore */ }
    smokeLog(result);
    quitApp();
    return;
  }
  if (mode === 'hookstoggle') {
    // Headless drive of the menu checkbox's REAL path (dialog skipped — the smoke driver is the
    // consent): install the auto-wrap hooks into the watched project through the frozen engine
    // (incl. its armed-net dry-run), verify from the settings file on disk, then uninstall and
    // verify the byte-clean restore. Proves widget → engine → hooks wiring without a click.
    (async () => {
      const folder = targetFolder();
      if (!folder) { smokeLog({ ok: false, check: 'hookstoggle', err: 'no folder' }); quitApp(); return; }
      const r1 = await applyAutoWrapHooks(folder, true);
      const on = hasAutoWrapHooks(folder);
      const r2 = await applyAutoWrapHooks(folder, false);
      const off = hasAutoWrapHooks(folder);
      smokeLog({ ok: on && !off, check: 'hookstoggle', on, off, installErr: String(r1.err || '').slice(-200), uninstallErr: String(r2.err || '').slice(-200) });
      quitApp();
    })();
    return;
  }
  if (mode === 'udpath') {
    // Headless probe for the npx tests: report the resolved userData dir (identity parity) and the
    // currently-watched folder (proves --project seeding wrote it, or that nothing wrote without it).
    smokeLog({ ok: true, check: 'udpath', name: app.getName(), userData: app.getPath('userData'), folder: readCfg().folder || null });
    quitApp();
    return;
  }
  if (mode === 'telemetry') {
    // Verify the opt-in pipe resolves a collector when consent is on (built-in default unless the user
    // set their own url/key). Reads back what telemetryBlock() would attach to a feedback event.
    const b = telemetryBlock();
    smokeLog({ ok: true, check: 'telemetry', consent: !!readCfg().telemetryConsent, hasBlock: !!b, usesDefault: !!(b && b.url === DEFAULT_TELEMETRY_URL) });
    quitApp();
    return;
  }
  if (mode === 'remotewrap') {
    // Headless drive of the FULL remote-wrap path (config pre-seeded with a remote entry by the
    // driver; ssh faked via WRAPITUP_SSH_BIN) — proves ssh spawn → JSON parse → local persist →
    // honest failure states without a network or a click. Same doWrapPress the button uses.
    doWrapPress().then((r) => { smokeLog({ check: 'remotewrap', ...r }); quitApp(); })
      .catch((e) => { smokeLog({ ok: false, check: 'remotewrap', err: String((e && e.message) || e) }); quitApp(); });
    return;
  }
  if (mode === 'cardstack') {
    // Regression probe for the orphaned-card race (2026-07-03, caught in the Mac validation):
    // an old card's async 'closed' event nulled the CURRENT card's reference, leaving zombie
    // cards that swallowed votes while claiming "feedback logged". Repro the race headlessly:
    // open → close → immediately reopen (the old window's 'closed' lands AFTER the new card
    // exists), then assert exactly ONE card window survives and the live reference tracks it.
    const probe = () => setTimeout(() => {
      openCard({ nextMove: 'probe A' }, { folder: process.cwd(), wrapId: 'a', eventId: 'a', pressTs: '' });
      setTimeout(() => {
        closeCard();
        openCard({ nextMove: 'probe B' }, { folder: process.cwd(), wrapId: 'b', eventId: 'b', pressTs: '' });
        setTimeout(() => {
          const cards = BrowserWindow.getAllWindows().filter((w) => w !== win);
          const refAlive = !!card && !card.isDestroyed();
          smokeLog({ ok: cards.length === 1 && refAlive, check: 'cardstack', cardWindows: cards.length, refAlive });
          quitApp();
        }, 800);
      }, 600);
    }, 250);
    if (win && win.webContents.isLoading()) win.webContents.once('did-finish-load', probe); else probe();
    return;
  }
  if (mode === 'cardshot') {
    // Launch-asset renderer: drive the REAL card.html through openCard with authored payloads and
    // capture a PNG per shot — "screenshot card.html itself, not a mockup" (roadmap 07-03), headless.
    // Spec via --shots=<json path>: { shots: [{ out, theme, expanded, payload: { nextMove, copied } }] }.
    (async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let spec;
      try {
        const arg = process.argv.find((x) => x.startsWith('--shots='));
        spec = JSON.parse(fs.readFileSync(arg.slice('--shots='.length), 'utf8'));
      } catch (e) { smokeLog({ ok: false, check: 'cardshot', err: 'unreadable --shots spec: ' + String((e && e.message) || e) }); quitApp(); return; }
      const done = [];
      let err = null;
      try {
        for (const shot of spec.shots || []) {
          openCard(shot.payload || {}, { folder: process.cwd(), wrapId: 'cardshot', eventId: 'cardshot', pressTs: '' });
          const c = card;
          // Registered AFTER openCard's own once-handler, so by the time this fires card-data is sent.
          await new Promise((res) => c.webContents.once('did-finish-load', res));
          if (shot.theme) c.webContents.send('set-theme', shot.theme);
          await wait(150);                                  // let the renderer apply card-data before poking the DOM
          // Force the toggle visible before clicking: the renderer only adds .show after an rAF clamp
          // measurement, and losing that race left an expanded card with no "show less" link.
          if (shot.expanded) await c.webContents.executeJavaScript("(function(){const m=document.getElementById('more');m.classList.add('show');m.click();})()");
          await wait(500);                                  // card-size → placeCard bottom-anchored growth settles
          const img = await c.webContents.capturePage();
          fs.writeFileSync(shot.out, img.toPNG());
          done.push({ out: shot.out, ...img.getSize() });
          closeCard();
          await wait(150);
        }
      } catch (e) { err = String((e && e.message) || e); }
      smokeLog({ ok: !err && done.length === (spec.shots || []).length, check: 'cardshot', shots: done, err: err || undefined });
      quitApp();
    })();
    return;
  }
  if (mode === 'looprec') {
    // Launch-asset GIF recorder (roadmap 07-04 call ①): drive the REAL widget through the loop —
    // wrap press → saving sweep → ✓ → "Where was I?" slides in → press → Copied! → the re-entry
    // card — writing PNG frames to --frames=<dir> (w-*.png widget scene, c-*.png card scene) for
    // ffmpeg to assemble. Staged, not faked: engine results are injected on the real IPC contract
    // (no project is wrapped), but every animating pixel is the shipped widget/card code path.
    // The cursor dot is presentation only.
    (async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const arg = process.argv.find((x) => x.startsWith('--frames='));
      const dir = arg ? path.resolve(arg.slice('--frames='.length)) : null;
      if (!dir) { smokeLog({ ok: false, check: 'looprec', err: 'missing --frames=<dir>' }); quitApp(); return; }
      fs.mkdirSync(dir, { recursive: true });
      // Stage the engine half: answer the same IPC the buttons fire, on realistic timings, with
      // the authored Stripe scenario (launch-shots wrap A) — the renderer runs its shipped states.
      ipcMain.removeAllListeners('wrap');
      ipcMain.removeAllListeners('resume');
      const NEXT_MOVE = 'The integration test is failing at webhook signature verification — express.json() likely consumes the raw body before constructEvent runs. Add a raw-body capture scoped to the /webhooks route, then re-run npm run test:integration. Unit tests (12/12) already pass.';
      ipcMain.on('wrap', async () => { await wait(1700); win.webContents.send('wrap-result', { ok: true }); });
      ipcMain.on('resume', async () => {
        await wait(900);
        openCard({ nextMove: NEXT_MOVE, copied: true }, { folder: process.cwd(), wrapId: 'looprec', eventId: 'looprec', pressTs: '' });
        win.webContents.send('resume-result', { ok: true, copied: true });
      });
      let n = 0, pfx = 'w', grabbing = false, target = () => win;
      const grab = setInterval(async () => {
        if (grabbing) return; grabbing = true;
        try {
          const t = target();
          if (t && !t.isDestroyed()) { const img = await t.webContents.capturePage(); fs.writeFileSync(path.join(dir, `${pfx}-${String(++n).padStart(4, '0')}.png`), img.toPNG()); }
        } catch { /* keep rolling — a missed frame beats a dead recording */ }
        grabbing = false;
      }, 50);   // 20fps: at 12fps the 1-2 frame press dip read as a stutter-double-click, not one press
      const js = (s) => win.webContents.executeJavaScript(s);
      try {
        await new Promise((res) => { if (win.webContents.isLoading()) win.webContents.once('did-finish-load', res); else res(); });
        win.webContents.send('hydrate', { noFolder: false, theme: 'honey' });
        await js(`(function(){document.documentElement.style.background='#efe9de';
          const c=document.createElement('div');c.id='__cur';c.style.cssText='position:fixed;z-index:99999;width:22px;height:22px;border-radius:50%;background:rgba(61,53,39,.85);border:2.5px solid rgba(255,255,255,.95);box-shadow:0 1px 6px rgba(0,0,0,.35);pointer-events:none;left:-40px;top:64%;transition:left .9s cubic-bezier(.25,.6,.3,1),top .9s cubic-bezier(.25,.6,.3,1),transform .15s ease';
          document.body.appendChild(c);
          window.__curTo=(id)=>{const r=document.getElementById(id).getBoundingClientRect();const k=document.getElementById('__cur');k.style.left=(r.left+r.width/2-11)+'px';k.style.top=(r.top+r.height/2-11)+'px';};
          window.__press=(id)=>{const k=document.getElementById('__cur');k.style.transform='scale(.6)';setTimeout(()=>{k.style.transform='scale(1)';},260);document.getElementById(id).dispatchEvent(new MouseEvent('click',{detail:1,bubbles:true}));};})()`);   // one deep ~500ms dip: reads as a single deliberate press on camera
        await wait(800);                            // scene 1: the pill at rest
        await js(`__curTo('saveBtn')`);
        await wait(1000);                           // cursor eases onto "Wrap it up"
        await js(`__press('saveBtn')`);             // real handler → saving sweep → staged ok
        await wait(1700 + 480 + 1500);              // sweep → ✓ pop → WHERE WAS I? slides in, hold
        await js(`__curTo('loadBtn')`);
        await wait(900);
        await js(`__press('loadBtn')`);             // real handler → loading pulse → staged Copied!
        await wait(900 + 1500);                     // "Copied!" holds — the prompt is on the clipboard
        // Scene cut: the re-entry card (opened by the staged resume) carries the payoff.
        const c = card;
        if (c && !c.isDestroyed()) {
          try { await c.webContents.executeJavaScript(`document.documentElement.style.background='#efe9de'`); } catch { /* transparent is survivable */ }
          pfx = 'c'; n = 0; target = () => c;
          await wait(2800);
        }
        clearInterval(grab);
        smokeLog({ ok: n > 20 && pfx === 'c', check: 'looprec', cardFrames: n, dir });
      } catch (e) { clearInterval(grab); smokeLog({ ok: false, check: 'looprec', err: String((e && e.message) || e) }); }
      quitApp();
    })();
    return;
  }
  if (mode === 'polishwatch') {
    // Headless drive of the detached-polish choreography with the REAL renderer + REAL watcher:
    // inject the wrap-result a --detach wrap produces, assert ✓-pop → ring, then play the detached
    // child (flip the note's enrichment line on disk) and assert ring → one glow pulse → rest
    // (--flip=complete) or ring → honest tooltip (--flip=failed). No engine spawn (driver sets
    // WRAPITUP_NO_LLM=1, which also keeps the hydrate self-heal inert).
    const FLIP = ((process.argv.find((x) => x.startsWith('--flip=')) || '').slice(7)) || 'complete';
    const probe = () => setTimeout(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const js = (s) => win.webContents.executeJavaScript(s);
      try {
        const TH = ((process.argv.find((x) => x.startsWith('--theme=')) || '').slice(8)) || '';
        if (TH) await js(`document.getElementById('w').dataset.theme='${TH}'`);   // capture-harness theme override
        const folder = targetFolder();
        const file = latestWrapFileOf(folder);
        if (!file) { smokeLog({ ok: false, check: 'polishwatch', err: 'no seeded pending note' }); quitApp(); return; }
        win.webContents.send('wrap-result', { ok: true, file, enrichment: 'pending' });
        startPolishWatch(file, folder);              // exactly what doWrapPress does on that result
        await wait(1700);                            // ✓ pop clears at 1200ms → ring must be up
        const ringOn = await js("document.getElementById('w').classList.contains('polishing')");
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^enrichment: pending$/m, 'enrichment: ' + FLIP), 'utf8');
        // --shots=<dir>: dump frames through the settle so the glow can be judged by EYE, not by
        // class booleans — the 07-04 lesson: a class can be "on" while its pixels are invisible.
        const shotsArg = process.argv.find((x) => x.startsWith('--shots='));
        const shotsDir = shotsArg ? path.resolve(shotsArg.slice(8)) : null;
        if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
        let shot = 0;
        let sawGlow = false, ringOff = false, title = '';
        const deadline = Date.now() + 15000;         // watcher polls at 2s; .polished lasts ~1.1s — 100ms sampling catches it
        while (Date.now() < deadline) {
          const s = await js("(function(){const w=document.getElementById('w');return{p:w.classList.contains('polishing'),g:w.classList.contains('polished'),t:document.getElementById('saveBtn').title};})()");
          if (shotsDir && (s.p || s.g) && shot < 40) { try { const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(shotsDir, `g-${String(++shot).padStart(3, '0')}.png`), img.toPNG()); } catch { /* keep polling */ } }
          if (s.g) sawGlow = true;
          if (!s.p) { ringOff = true; title = s.t; if (FLIP === 'complete' ? sawGlow : /polish didn't finish/.test(s.t)) break; }
          await wait(shotsDir ? 60 : 100);
        }
        // The loop breaks the moment the glow STARTS — burst through its full pulse for the shots.
        if (shotsDir && FLIP === 'complete') {
          for (let i = 0; i < 16; i++) { try { const img = await win.webContents.capturePage(); fs.writeFileSync(path.join(shotsDir, `g-${String(++shot).padStart(3, '0')}.png`), img.toPNG()); } catch { /* best-effort */ } await wait(80); }
        }
        const ok = !!ringOn && ringOff && (FLIP === 'complete' ? (sawGlow && !/polish didn't finish/.test(title)) : /polish didn't finish/.test(title));
        smokeLog({ ok, check: 'polishwatch', flip: FLIP, ringOn, ringOff, sawGlow, title, watcherStopped: !polishWatch });
      } catch (e) { smokeLog({ ok: false, check: 'polishwatch', err: String((e && e.message) || e) }); }
      quitApp();
    }, 250);
    if (win && win.webContents.isLoading()) win.webContents.once('did-finish-load', probe); else probe();
    return;
  }
  if (mode === 'failrender') {
    // Headless check of the wrap receipt's failure face: inject a failing wrap-result and read the
    // renderer's state back — ✗ shown (.fail), walk-away dot armed (.fail-dot), reason on the tooltip.
    const probe = () => setTimeout(() => {
      win.webContents.send('wrap-result', { ok: false, reason: 'test failure' });
      setTimeout(() => {
        // Also read the dot's RESOLVED color under each theme — the warning dot is a per-theme token
        // (semantic amber, tuned for contrast per scheme), so the three must differ and be opaque.
        win.webContents.executeJavaScript("(function(){const w=document.getElementById('w');const out={fail:w.classList.contains('fail'),dot:w.classList.contains('fail-dot'),title:document.getElementById('saveBtn').title,dotColors:{}};for(const t of ['honey','purple','space-blue']){w.dataset.theme=t;out.dotColors[t]=getComputedStyle(document.querySelector('.save .disc'),'::after').backgroundColor;}w.dataset.theme='honey';return out;})()")
          .then((r) => { smokeLog({ ok: true, check: 'failrender', ...r }); quitApp(); })
          .catch((e) => { smokeLog({ ok: false, check: 'failrender', err: String((e && e.message) || e) }); quitApp(); });
      }, 300);
    }, 250);
    if (win && win.webContents.isLoading()) win.webContents.once('did-finish-load', probe); else probe();
    return;
  }
  if (mode === 'wakeguard') {
    // Headless proof of the phantom-press guard (2026-07-04): (1) a keyboard-synthesized click on the
    // pill (e.detail 0 — what a leaked Enter produces on a focused button) must not even start the
    // saving sweep; (2) a pointer click arriving inside the post-unlock grace window must come back
    // as a nonEvent — no engine run, no failure face — and must leave the button unfocused (blur).
    // Drives the REAL button handler + IPC end to end.
    const probe = () => setTimeout(() => {
      armWakeGuard();                                  // exactly what powerMonitor 'unlock-screen'/'resume' do
      win.webContents.executeJavaScript(`(function(){
        const ipc = require('electron').ipcRenderer, w = document.getElementById('w'), b = document.getElementById('saveBtn');
        w.classList.remove('no-folder');               // a pointer click on the onboarding face would open a folder dialog
        b.focus(); b.click();                          // keyboard-shaped activation: e.detail === 0
        const kbBlocked = !w.classList.contains('saving');
        return new Promise((res) => {
          const to = setTimeout(() => res({ kbBlocked, reply: 'timeout' }), 3000);
          ipc.once('wrap-result', (_e, r) => { clearTimeout(to); setTimeout(() => res({
            kbBlocked, reply: r, stillFocused: document.activeElement === b,
            saving: w.classList.contains('saving'), fail: w.classList.contains('fail') }), 50); });
          b.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));  // pointer-shaped press inside the window
        });
      })()`).then((r) => {
        const ok = !!(r && r.kbBlocked && r.reply && r.reply.nonEvent && !r.saving && !r.fail && !r.stillFocused);
        smokeLog({ ok, check: 'wakeguard', ...r });
        quitApp();
      }).catch((e) => { smokeLog({ ok: false, check: 'wakeguard', err: String((e && e.message) || e) }); quitApp(); });
    }, 250);
    if (win && win.webContents.isLoading()) win.webContents.once('did-finish-load', probe); else probe();
    return;
  }
  if (mode === 'render') {
    // Headless check that the renderer loaded AND reflects the right onboarding state: read the pill's
    // class list + primary-button label back from the DOM after the hydrate IPC settles.
    const probe = () => setTimeout(() => {
      win.webContents.executeJavaScript("({cls:document.getElementById('w').className,label:(document.querySelector('.save .label').textContent||'').trim()})")
        .then((r) => { smokeLog({ ok: true, check: 'render', cls: r.cls, label: r.label }); quitApp(); })
        .catch((e) => { smokeLog({ ok: false, check: 'render', err: String((e && e.message) || e) }); quitApp(); });
    }, 250);
    if (win && win.webContents.isLoading()) win.webContents.once('did-finish-load', probe); else probe();
    return;
  }
  if (mode === 'crash') {
    const start = Date.now();
    const iv = setInterval(() => {
      if (didFinishCount >= 2) { clearInterval(iv); smokeLog({ ok: true, check: 'window-recreated', crashCount }); quitApp(); }
      else if (Date.now() - start > 9000) { clearInterval(iv); smokeLog({ ok: false, check: 'window-recreated', crashCount, didFinishCount }); quitApp(); }
    }, 150);
    setTimeout(() => { try { if (win && win.webContents) win.webContents.forcefullyCrashRenderer(); } catch { /* ignore */ } }, 1000);
    return;
  }
  let trayImg = null;
  try { const im = trayImage(); trayImg = { empty: im.isEmpty(), size: im.getSize() }; } catch (e) { trayImg = { err: String((e && e.message) || e) }; }
  smokeLog({ ok: true, check: 'boot', tray: !!tray, trayImg, pid: process.pid });   // 'boot': we got here ⇒ nothing threw
  quitApp();
}

// `npx wrap-it-up` (bin/wrap-it-up.js) passes `--project <cwd>` so the terminal's current folder is
// watched with zero clicks. Seed ONLY when the flag is explicitly present: the installed/login launch
// never passes it, so its arbitrary launch cwd can never overwrite the user's chosen folder.
function seedProjectFromArgv(argv) {
  try {
    const i = argv.indexOf('--project');
    if (i < 0 || !argv[i + 1]) return;
    const dir = path.resolve(argv[i + 1]);
    if (fs.existsSync(dir)) setTarget(dir);
  } catch { /* ignore */ }
}

app.whenReady().then(() => {
  seedProjectFromArgv(process.argv);
  createWindow();
  createTray();
  installCrashRecovery();
  firstRunInit();
  globalShortcut.register('CommandOrControl+Shift+Q', () => quitApp());
  // Arm the phantom-press grace window (see the guard above ipcMain.on('wrap')): 'unlock-screen' is
  // the lock-screen return that fired the 07-04 phantom; 'resume' covers a true sleep-wake.
  powerMonitor.on('unlock-screen', armWakeGuard);
  powerMonitor.on('resume', armWakeGuard);
  const sm = smokeMode();
  if (sm) runSmoke(sm);
});

// Reopening from the macOS dock (or a re-`open`) shows the widget instead of doing nothing.
app.on('activate', () => showWidget());

ipcMain.on('set-interactive', (_e, interactive) => {
  if (win) win.setIgnoreMouseEvents(!interactive, { forward: true });
});
ipcMain.on('quit', () => hideWidget());   // Esc / ✕ from the renderer hides; Ctrl+Shift+Q quits

// Window dragging is native now: the grip (left handle) is the only -webkit-app-region:drag surface,
// so the OS moves the window itself — buttery, with none of the trailing that JS/IPC-driven dragging
// had. The rest of the body stays no-drag so 'contextmenu' fires there for right-click. No manual drag
// IPC is needed; right-clicks that land on the grip caption are handled by win.on('system-context-menu').

// Right-click the widget → re-point the target project (same picker as first-run) or quit.
async function changeFolder() {
  const folder = await pickFolder();                 // reuse the onboarding picker
  if (!folder) return;
  setTarget(folder);
  // New project: drop stale Clock-2 context so it can't leak across repos, and close any card.
  // Also clear the consumed flag so a wrapped new project re-offers "Where was I?".
  writeCfg({ lastResumedWrapId: null, lastFeedbackEventId: null, reentryConsumed: false });
  closeCard();
  // Light up / grey out "Where was I?" for the new project (hydrate now toggles both ways).
  if (win) win.webContents.send('hydrate', { hasSave: hasExistingWrap(folder), polishing: resumePolishState() });
}
// ---- window lifecycle: HIDE vs QUIT ----
// The widget is tray-resident: closing it / Esc HIDES it (the app keeps running); only quitApp()
// truly exits. revealWidget is also the second-instance response (a 2nd launch surfaces the running
// widget instead of opening another).
function showWidget() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  win.show();
  win.setAlwaysOnTop(true, 'screen-saver');
  refreshTray();
}
function hideWidget() {
  if (win && !win.isDestroyed()) win.hide();
  closeCard();                                   // don't leave a feedback card floating over the desktop
  refreshTray();
}
function toggleWidget() {
  if (win && !win.isDestroyed() && win.isVisible()) hideWidget(); else showWidget();
}
function revealWidget() {
  showWidget();
  try {
    if (win && !win.isDestroyed()) {
      win.focus();
      if (process.platform === 'win32') { win.flashFrame(true); setTimeout(() => { try { if (win && !win.isDestroyed()) win.flashFrame(false); } catch { /* ignore */ } }, 1200); }
    }
  } catch { /* ignore */ }
}
function quitApp() { app.isQuitting = true; app.quit(); }

// True when started by the login-item (registered with a `--hidden` arg) → come up in the tray
// WITHOUT popping the widget in front of whatever the user opens at boot.
function launchedHidden() {
  if (process.argv.includes('--hidden')) return true;
  if (process.argv.some((a) => a.startsWith('--smoke'))) return true;   // smoke runs never flash a window
  try { return process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAsHidden === true; } catch { return false; }
}

// ---- the shared menu (ONE source for both the tray context menu and the right-click menu) ----
function buildMenuTemplate() {
  const cfg = readCfg();
  const folder = targetFolder();
  const visible = !!(win && !win.isDestroyed() && win.isVisible());
  const hasKey = !!(cfg.apiKeyEnc || cfg.apiKeyPlain);
  const ai = aiStatus();
  const aiLabel = ai === 'cli' ? 'AI: Claude CLI' : ai === 'key' ? 'AI: API key' : ai === 'kiro' ? 'AI: Kiro' : 'AI: off (local only)';
  const target = wrapTarget();
  const remotes = remoteProjects();
  const items = [
    { label: target ? `Wrapping: ${target.label}${target.kind === 'remote' ? ' (ssh)' : ''}` : 'No project — pick one…', enabled: !target, click: target ? undefined : () => changeFolder() },
    { type: 'separator' },
    { label: visible ? 'Hide widget' : 'Show widget', click: () => toggleWidget() },
  ];
  // The memo half of the wrap receipt: one calm line while the last wrap stands failed (cleared by
  // the next success — recordWrapOutcome owns the lifecycle). Details beyond this live in widget.log.
  if (cfg.lastWrapFail && cfg.lastWrapFail.ts) {
    const f = cfg.lastWrapFail;
    items.splice(1, 0, { label: `⚠ Last wrap failed ${new Date(f.ts).toTimeString().slice(0, 5)}${f.label ? ` (${f.label})` : ''} — ${String(f.reason || '').slice(0, 60)}`, enabled: false });
  }
  items.push(
    { label: 'Change project folder…', click: () => changeFolder() },
    { label: 'Add remote project (SSH)…', click: () => openRemotePrompt() },
  );
  // The zero-click loop, one checkbox instead of a CLI visit: Claude Code hooks that wrap when a
  // session ends and hand off when one starts (incl. recovering a session killed without a wrap).
  // Local projects only — a remote's hooks belong on its own host. State is read fresh from the
  // project's settings file every time the menu builds, never parroted from widget config.
  if (folder && !activeRemote()) {
    items.push({ label: 'Auto-wrap on session end (Claude Code)', type: 'checkbox', checked: hasAutoWrapHooks(folder), click: (it) => { toggleAutoWrapHooks(folder, it.checked); } });
  }
  if (remotes.length) {
    items.push({ label: 'Switch project', submenu: [
      { label: `This computer${folder ? ' — ' + path.basename(folder) : ''}`, type: 'radio', enabled: !!folder, checked: !activeRemote(), click: () => setActiveRemote(null) },
      ...remotes.map((r) => ({ label: `${r.label} (ssh)`, type: 'radio', checked: !!(activeRemote() && activeRemote().id === r.id), click: () => setActiveRemote(r.id) })),
    ]});
    items.push({ label: 'Remove remote project', submenu: remotes.map((r) => ({ label: r.label, click: () => removeRemoteProject(r.id) })) });
  }
  items.push(
    { type: 'separator' },
    { label: 'Set Claude API key…', click: () => openKeyPrompt() },
  );
  if (hasKey) items.push({ label: 'Clear API key', click: () => clearKey() });
  items.push(
    { label: aiLabel, enabled: false },
    { type: 'separator' },
    { label: 'Start at login', type: 'checkbox', checked: cfg.openAtLogin === true, click: (it) => setOpenAtLogin(it.checked) },
    { label: 'Open note on pick-up', type: 'checkbox', checked: cfg.openWrapInEditor !== false, click: (it) => setOpenWrapInEditor(it.checked) },
    // The revocable face of session-reading consent: checked = the persisted yes; unchecked covers
    // both "always git only" and never-asked (the dialog still asks on the first wrap). Toggling
    // writes an explicit true/false — an intent action, exactly what's allowed to persist.
    { label: 'Read AI session when wrapping', type: 'checkbox', checked: cfg.sessionConsent === true, click: (it) => writeCfg({ sessionConsent: !!it.checked }) },
    { label: 'Share anonymous usage data', type: 'checkbox', checked: cfg.telemetryConsent === true, click: (it) => setTelemetryConsent(it.checked) },
    { label: 'Color Theme', submenu: [
      { label: 'Honey (default)', type: 'radio', checked: (cfg.colorTheme || 'honey') === 'honey', click: () => setColorTheme('honey') },
      { label: 'Purple',         type: 'radio', checked: cfg.colorTheme === 'purple',              click: () => setColorTheme('purple') },
      { label: 'Space Blue',     type: 'radio', checked: cfg.colorTheme === 'space-blue',          click: () => setColorTheme('space-blue') },
    ]},
    // Which AI session to read. 'Auto' uses the most-recent session across tools — convenient, but it
    // can grab the wrong one when two agents share a folder. Pin Claude Code or Kiro to be unambiguous.
    { label: 'AI session to read', submenu: [
      { label: 'Auto (newest)', type: 'radio', checked: (cfg.wrapSource || 'auto') === 'auto',  click: () => setWrapSource('auto') },
      { label: 'Claude Code',   type: 'radio', checked: cfg.wrapSource === 'claude-code',        click: () => setWrapSource('claude-code') },
      { label: 'Kiro',          type: 'radio', checked: cfg.wrapSource === 'kiro',               click: () => setWrapSource('kiro') },
    ]},
    { type: 'separator' },
    { label: 'Quit Wrap It Up', click: () => quitApp() }
  );
  return items;
}
function popupWidgetMenu() {
  if (!win) return;
  Menu.buildFromTemplate(buildMenuTemplate()).popup({ window: win });
}

// ---- system tray: the management home (the widget is skipTaskbar + frameless, so without this its
// only controls are right-click + a global shortcut). IMPORTANT: this Electron build's main-process PNG
// DECODER is broken — createFromDataURL/createFromBuffer/createFromPath all return an EMPTY image (HTML/
// SVG rendering in a BrowserWindow is a different path and works fine, which is why the widget itself
// looks right). So the tray is fed RAW PIXELS via createFromBitmap (no decode): the honey "present" art
// as 32×32 straight BGRA (Windows/Linux native order). Regenerate from build/icon.png if the art changes. ----
let tray = null;
const TRAY_W = 32, TRAY_H = 32;
function trayImage() {
  // createFromBitmap stores pixel data directly — the ONLY image path that works in this Electron build
  // (its main-process PNG codec is broken). The art ships as raw 32×32 BGRA pixels (assets/tray.bgra),
  // which fs reads straight from disk — or transparently from inside app.asar when packaged.
  try {
    return nativeImage.createFromBitmap(fs.readFileSync(path.join(__dirname, 'assets', 'tray.bgra')), { width: TRAY_W, height: TRAY_H });
  } catch { return nativeImage.createEmpty(); }
}
function tooltipText() {
  const t = wrapTarget();
  return 'Wrap It Up — ' + (t ? t.label + (t.kind === 'remote' ? ' (ssh)' : '') : 'no project');
}
function refreshTray() {
  if (!tray) return;
  try { tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate())); tray.setToolTip(tooltipText()); } catch { /* ignore */ }
}
function createTray() {
  if (tray) return;
  try {
    tray = new Tray(trayImage());
    tray.setToolTip(tooltipText());
    tray.setContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
    // Win/Linux: left-click toggles the widget. macOS convention is left-click → menu (already wired
    // by setContextMenu), so don't bind a toggle there.
    if (process.platform !== 'darwin') tray.on('click', () => toggleWidget());
  } catch { /* a tray is best-effort; the app still works without it */ }
}

// ---- auto-start on login (decision #5) ----
// Only registers the OS login item when PACKAGED — running from source would otherwise register a
// dev electron.exe. The preference is persisted either way so the tray checkbox is consistent.
function setOpenAtLogin(on) {
  try {
    if (app.isPackaged) {
      const opts = { openAtLogin: !!on };
      if (process.platform === 'win32') { opts.path = process.execPath; opts.args = ['--hidden']; }
      app.setLoginItemSettings(opts);
    }
  } catch { /* ignore */ }
  writeCfg({ openAtLogin: !!on });
  refreshTray();
}
// ---- auto-open the wrap-up note in the default .md editor on "pick up" ----
// ON by default (preserves the original behavior). A user who finds the editor popping to the front
// intrusive can switch it off and just take the paste-ready prompt + the feedback card; the note is
// still written to disk either way. Persisted so the checkbox sticks across relaunch.
function setOpenWrapInEditor(on) { writeCfg({ openWrapInEditor: !!on }); refreshTray(); }
// Persisted choice of which AI session the engine reads (auto | claude-code | kiro). Passed to
// `cli.js wrap --source` on the next press. Default 'auto' preserves newest-session-wins.
function setWrapSource(src) { writeCfg({ wrapSource: src }); refreshTray(); }
function setColorTheme(theme) {
  writeCfg({ colorTheme: theme });
  if (win && !win.isDestroyed())   win.webContents.send('set-theme', theme);
  if (card && !card.isDestroyed()) card.webContents.send('set-theme', theme);
  if (keyWin && !keyWin.isDestroyed()) keyWin.webContents.send('set-theme', theme);
  if (remoteWin && !remoteWin.isDestroyed()) remoteWin.webContents.send('set-theme', theme);
  refreshTray();
}
// Once per install: default auto-start ON (packaged only), plus a one-time, NON-BLOCKING nudge to add
// an API key when neither the CLI nor a key is present. Skipped entirely under --smoke (hermetic runs).
function firstRunInit() {
  if (process.argv.some((a) => a.startsWith('--smoke'))) return;
  const cfg = readCfg();
  if (app.isPackaged && cfg.openAtLogin === undefined) setOpenAtLogin(true);
  if (!cfg.aiNudgeShown && aiStatus() === 'off') {
    writeCfg({ aiNudgeShown: true });
    if (process.platform === 'win32' && tray) {
      try { tray.displayBalloon({ title: 'Wrap It Up', content: 'Wraps are saving locally as-is — but the AI-polished note is the full product: a real summary of your session plus a sharper paste-ready next prompt. Right-click the tray → Set Claude API key… to turn it on.' }); } catch { /* ignore */ }
    }
  }
}

// ---- crash resilience (in-app only; no external watchdog — decision #7) ----
let crashCount = 0, crashWindowStart = Date.now();
const CRASH_MAX = 3, CRASH_WINDOW_MS = 60_000;
function recreateAfterCrash() {
  if (app.isQuitting) return;
  const now = Date.now();
  if (now - crashWindowStart > CRASH_WINDOW_MS) { crashWindowStart = now; crashCount = 0; }
  if (++crashCount > CRASH_MAX) return;                 // stop after a tight crash loop; the tray stays alive
  const delay = Math.min(4000, 250 * 2 ** (crashCount - 1));
  setTimeout(() => { try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* ignore */ } win = null; createWindow(); }, delay);
}
function installCrashRecovery() {
  app.on('render-process-gone', (_e, wc, details) => {
    if (app.isQuitting || !details || details.reason === 'clean-exit') return;
    if (card && wc === card.webContents) { closeCard(); return; }   // a card-renderer crash is ephemeral
    if (win && wc === win.webContents) recreateAfterCrash();
  });
  // Engine spawns are plain Node children (NOT Electron children), so they're covered by runEngine's
  // own guards, not this event. GPU/utility deaths usually self-recover; stay conservative.
  app.on('child-process-gone', () => { /* logged by Electron; no action */ });
}

// ---- BYO Claude API key (decision #8): a machine with NO `claude` CLI still gets AI wraps from a key.
// Stored encrypted-at-rest via safeStorage (DPAPI/Keychain); plaintext only as a last resort. The key
// lives in the widget config and is injected into the engine spawn as ANTHROPIC_API_KEY — it is NEVER
// part of a feedback event, so the telemetry allowlist structurally can't carry it off the machine. ----
function saveKey(plain) {
  const k = (plain || '').trim();
  if (!k) return;
  try {
    if (safeStorage.isEncryptionAvailable()) writeCfg({ apiKeyEnc: safeStorage.encryptString(k).toString('base64'), apiKeyPlain: null });
    else writeCfg({ apiKeyEnc: null, apiKeyPlain: k });
  } catch { writeCfg({ apiKeyEnc: null, apiKeyPlain: k }); }
  refreshTray();
}
function loadKey() {
  const c = readCfg();
  try {
    if (c.apiKeyEnc && safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(Buffer.from(c.apiKeyEnc, 'base64')).trim() || null;
  } catch { return null; }            // fail closed → engine falls back to CLI/local
  return (c.apiKeyPlain || '').trim() || null;
}
function clearKey() { writeCfg({ apiKeyEnc: null, apiKeyPlain: null }); refreshTray(); }

// Cheap PATH probe mirroring the engine's hasClaudeCli() (cli.ts) — drives the tray AI-status line.
function hasClaudeCliInPath() {
  if (process.env.WRAPITUP_CLAUDE_BIN) return true;
  const exts = process.platform === 'win32' ? ['', '.cmd', '.ps1', '.exe'] : [''];
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    if (!d) continue;
    for (const e of exts) { try { if (fs.existsSync(path.join(d, 'claude' + e))) return true; } catch { /* ignore */ } }
  }
  return false;
}
// kiro-cli can run the enrichment headlessly on the user's Kiro login (no API key) — so a Kiro user
// is NOT "AI: off". Detect it on PATH or at its known install location (its installer doesn't add PATH).
function hasKiroCliInPath() {
  if (process.env.WRAPITUP_KIRO_BIN) return true;
  const exe = process.platform === 'win32' ? 'kiro-cli.exe' : 'kiro-cli';
  for (const d of (process.env.PATH || '').split(path.delimiter)) {
    if (!d) continue;
    try { if (fs.existsSync(path.join(d, exe))) return true; } catch { /* ignore */ }
  }
  try {
    if (process.platform === 'win32') {
      const la = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Local');
      if (la && fs.existsSync(path.join(la, 'Kiro-Cli', 'kiro-cli.exe'))) return true;
    } else {
      const home = process.env.HOME || '';
      if (home && (fs.existsSync(path.join(home, '.local', 'bin', 'kiro-cli')) || fs.existsSync('/usr/local/bin/kiro-cli'))) return true;
    }
  } catch { /* ignore */ }
  return false;
}
// Provider priority MIRRORS the engine's enrichment chain: Claude CLI > API key > Kiro CLI > off.
function aiStatus() { return hasClaudeCliInPath() ? 'cli' : (loadKey() ? 'key' : (hasKiroCliInPath() ? 'kiro' : 'off')); }

// The env for every engine spawn. Injects the stored key as ANTHROPIC_API_KEY ONLY when one isn't
// already in the environment — so the `claude` CLI stays the preferred provider (cli.ts tries CLI
// first, the key second).
function spawnEnv() {
  const e = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const k = loadKey();
  if (k && !e.ANTHROPIC_API_KEY) e.ANTHROPIC_API_KEY = k;
  return e;
}

// Electron has no native text prompt, so reuse the frameless-window pattern (like the card) for a tiny
// key-entry surface. Unlike the card it MUST be focusable — you type into it.
let keyWin = null;
function openKeyPrompt() {
  if (keyWin && !keyWin.isDestroyed()) { try { keyWin.focus(); } catch { /* ignore */ } return; }
  const W = 400, H = 214;
  const area = screen.getPrimaryDisplay().workAreaSize;
  keyWin = new BrowserWindow({
    width: W, height: H,
    x: Math.round(area.width / 2 - W / 2), y: Math.round(area.height / 2 - H / 2),
    frame: false, transparent: true, backgroundColor: '#00000000',
    alwaysOnTop: true, resizable: false, skipTaskbar: true, hasShadow: false,
    focusable: true, fullscreenable: false, maximizable: false, minimizable: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  keyWin.setAlwaysOnTop(true, 'screen-saver');
  keyWin.on('closed', () => { keyWin = null; });
  keyWin.webContents.on('did-finish-load', () => {
    if (keyWin) { keyWin.webContents.send('key-data', { present: !!loadKey(), status: aiStatus() }); keyWin.webContents.send('set-theme', readCfg().colorTheme || 'honey'); keyWin.show(); keyWin.focus(); }
  });
  keyWin.loadFile(path.join(__dirname, 'prompt.html'));
}
ipcMain.on('apikey-save', (_e, v) => { saveKey(v); if (keyWin && !keyWin.isDestroyed()) keyWin.close(); });
ipcMain.on('apikey-clear', () => { clearKey(); if (keyWin && !keyWin.isDestroyed()) keyWin.close(); });
ipcMain.on('apikey-cancel', () => { if (keyWin && !keyWin.isDestroyed()) keyWin.close(); });

// "Add remote project…" — same frameless focusable-window pattern as the key prompt. The renderer
// (remote.html) validates the user@host:/path shape; main just splits host from path and stores it.
let remoteWin = null;
function openRemotePrompt() {
  if (remoteWin && !remoteWin.isDestroyed()) { try { remoteWin.focus(); } catch { /* ignore */ } return; }
  const W = 420, H = 268;
  const area = screen.getPrimaryDisplay().workAreaSize;
  remoteWin = new BrowserWindow({
    width: W, height: H,
    x: Math.round(area.width / 2 - W / 2), y: Math.round(area.height / 2 - H / 2),
    frame: false, transparent: true, backgroundColor: '#00000000',
    alwaysOnTop: true, resizable: false, skipTaskbar: true, hasShadow: false,
    focusable: true, fullscreenable: false, maximizable: false, minimizable: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  remoteWin.setAlwaysOnTop(true, 'screen-saver');
  remoteWin.on('closed', () => { remoteWin = null; });
  remoteWin.webContents.on('did-finish-load', () => {
    if (remoteWin) { remoteWin.webContents.send('set-theme', readCfg().colorTheme || 'honey'); remoteWin.show(); remoteWin.focus(); }
  });
  remoteWin.loadFile(path.join(__dirname, 'remote.html'));
}
ipcMain.on('remote-save', (_e, v) => {
  const t = String((v && v.target) || '').trim();
  const i = t.indexOf(':');
  if (i > 0 && t.slice(i + 1).trim()) addRemoteProject(t.slice(0, i).trim(), t.slice(i + 1).trim(), String((v && v.label) || ''));
  if (remoteWin && !remoteWin.isDestroyed()) remoteWin.close();
});
ipcMain.on('remote-cancel', () => { if (remoteWin && !remoteWin.isDestroyed()) remoteWin.close(); });
// Opt-in anonymous telemetry (OFF by default). On first enable, mint a random per-install id (NOT
// identifying — it only groups one install's rows). Only metadata feedback rows are ever sent
// (perceived rating, reason chip, re-entry outcome, versions, session flags) — NEVER wrap text/code.
function setTelemetryConsent(on) {
  const patch = { telemetryConsent: !!on };
  if (on && !readCfg().telemetryClientId) patch.telemetryClientId = require('crypto').randomUUID();
  writeCfg(patch);
}
// Built-in collector so the opt-in toggle works for EVERY user (not just a dev who hand-edits config).
// The publishable key is RLS-restricted to INSERT-only — verified: anon SELECT returns [] — so it is
// safe to ship. A user's own telemetryUrl/AnonKey in config still overrides it. The block's presence in
// the piped event is what tells the engine consent is on; consent remains the hard gate.
const DEFAULT_TELEMETRY_URL = 'https://aortqljmvycualvdzttr.supabase.co';
const DEFAULT_TELEMETRY_ANON_KEY = 'sb_publishable_KFQHWBQM-XXbhaB0v1wfZw_aaQvOD9R';
function telemetryBlock() {
  const c = readCfg();
  if (!c.telemetryConsent) return null;                                    // no consent → never send
  let clientId = c.telemetryClientId;
  if (!clientId) { clientId = require('crypto').randomUUID(); writeCfg({ telemetryClientId: clientId }); } // RLS needs client_id ≥ 1
  return { url: c.telemetryUrl || DEFAULT_TELEMETRY_URL, anonKey: c.telemetryAnonKey || DEFAULT_TELEMETRY_ANON_KEY, clientId };
}
ipcMain.on('show-menu', () => popupWidgetMenu());            // from the no-drag buttons (renderer)

// ---- engine wiring: the buttons spawn the headless broker CLI on the target project ----
// (spawn-per-trigger). Runs the CLI via Electron-as-Node, so no separate
// node install is needed. The target project is remembered between runs; first run prompts.
// Resolve the compiled engine (out/cli.js), spawned per click via Electron-as-Node. Dev:
// <repo>/out/cli.js, kept fresh by the background `tsc -w` during `npm run dev`. Packaged:
// out/ is asarUnpack'd, so it lives beside app.asar as a REAL file — a path INSIDE app.asar
// can't be spawned as a child process. No on-the-fly compile anymore (the engine is frozen).
function enginePath() {
  if (!app.isPackaged) return path.join(__dirname, '..', '..', 'out', 'cli.js');
  return path.join(process.resourcesPath, 'app.asar.unpacked', 'out', 'cli.js');
}
const ENGINE = enginePath();
const CFG = path.join(app.getPath('userData'), 'wrapitup-widget.json');

function targetFolder() {
  try { const f = JSON.parse(fs.readFileSync(CFG, 'utf8')).folder; return f && fs.existsSync(f) ? f : null; } catch { return null; }
}
// Does the remembered project already have a saved wrap on disk? Lets a freshly launched
// widget light up "Where was I?" for an existing wrap instead of waiting for a new one
// (the has-save state used to be in-memory only, so it was lost on every relaunch).
function hasExistingWrap(folder) {
  try { return fs.readdirSync(path.join(folder, '.wrap-it-up', 'wrapups')).some((f) => f.endsWith('.md')); }
  catch { return false; }
}
function readCfg() {
  try { return JSON.parse(fs.readFileSync(CFG, 'utf8')) || {}; } catch { return {}; }
}
function writeCfg(patch) {
  try { fs.mkdirSync(path.dirname(CFG), { recursive: true }); fs.writeFileSync(CFG, JSON.stringify({ ...readCfg(), ...patch })); } catch { /* ignore */ }
}
// Choosing a LOCAL folder always exits remote mode — the two are one "what am I watching" choice.
function setTarget(folder) { writeCfg({ folder, activeRemoteId: null }); }

// ---- remote projects (Stage 2): the evidence lives on another machine; the widget reaches it over
// the USER'S OWN ssh config/agent — no credentials are ever stored or handled here. Notes fetched
// from a remote entry are persisted locally under a per-entry namespace dir shaped exactly like a
// project (<ns>/.wrap-it-up/wrapups/), so "Where was I?", the feedback card, and Clock-2 all run
// the LOCAL engine on it unchanged. host/path/label live only in this config — the telemetry
// allowlist (engine-side) structurally cannot carry them off the machine. ----
function remoteProjects() { const r = readCfg().remoteProjects; return Array.isArray(r) ? r : []; }
function activeRemote() {
  const id = readCfg().activeRemoteId;
  return id ? remoteProjects().find((r) => r && r.id === id) || null : null;
}
function remoteNamespace(entry) {
  const dir = path.join(app.getPath('userData'), 'remote', entry.id);
  try { fs.mkdirSync(path.join(dir, '.wrap-it-up', 'wrapups'), { recursive: true }); } catch { /* ignore */ }
  return dir;
}
function addRemoteProject(host, remotePath, label) {
  // Stable id from host+path: re-adding the same box/folder updates the entry instead of duplicating.
  const id = 'r_' + require('crypto').createHash('sha1').update(host + '\n' + remotePath).digest('hex').slice(0, 10);
  const list = remoteProjects().filter((r) => r && r.id !== id);
  list.push({ id, host, path: remotePath, label: (label || '').trim() || host.split('@').pop() + ':' + (remotePath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || remotePath) });
  writeCfg({ remoteProjects: list, activeRemoteId: id, lastResumedWrapId: null, lastFeedbackEventId: null, reentryConsumed: false });
  closeCard(); refreshHydrate(); refreshTray();
}
function removeRemoteProject(id) {
  const cfg = readCfg();
  writeCfg({ remoteProjects: remoteProjects().filter((r) => r && r.id !== id), activeRemoteId: cfg.activeRemoteId === id ? null : cfg.activeRemoteId });
  closeCard(); refreshHydrate(); refreshTray();
}
// Switch what the widget watches (null = back to the local folder). Same Clock-2 hygiene as
// changeFolder: stale re-entry context must never leak across projects.
function setActiveRemote(id) {
  writeCfg({ activeRemoteId: id || null, lastResumedWrapId: null, lastFeedbackEventId: null, reentryConsumed: false });
  closeCard(); refreshHydrate(); refreshTray();
}

// The widget's current watch target, local or remote. `dir` is where the notes live LOCALLY (the
// project itself, or the remote entry's namespace) — everything downstream keys off `dir`.
function wrapTarget() {
  const r = activeRemote();
  if (r) return { kind: 'remote', entry: r, dir: remoteNamespace(r), label: r.label };
  const f = targetFolder();
  return f ? { kind: 'local', dir: f, label: path.basename(f) } : null;
}

// Re-send the renderer's hydrate state for the CURRENT target (launch does this inline; project
// switches call this so "Where was I?" lights up / greys out immediately).
function refreshHydrate() {
  if (!win || win.isDestroyed()) return;
  const t = wrapTarget();
  if (!t) { stopPolishWatch(); win.webContents.send('hydrate', { noFolder: true }); }
  else win.webContents.send('hydrate', { hasSave: hasExistingWrap(t.dir) && !readCfg().reentryConsumed, polishing: resumePolishState() });
}

// Consent before we read the AI session file (read first-party local files the user owns, with
// explicit consent). Three answers: yes (persists), git only THIS TIME (never persists — a single
// fried-moment decline must not silently become forever), always git only (persists, revocable
// via the "Read AI session" menu toggle). Esc/dismiss = this time only.
async function askConsent() {
  const r = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Use my session', 'Git only this time', 'Always git only'],
    defaultId: 0,
    cancelId: 1,
    title: 'Wrap It Up — read this session?',
    message: 'Use your AI session for a more accurate note?',
    detail:
      'To tell you what actually worked and broke, Wrap It Up reads this project’s ' +
      'AI session file (Claude Code or Kiro): your conversation with the AI, the commands ' +
      'it ran, and the files it changed. It is a file on the machine the session ran on — ' +
      'nothing is scraped from a running app. The only thing a wrap sends off this machine ' +
      'is the optional AI polish request — a digest of that session, secrets best-effort ' +
      'redacted first. (Anonymous usage stats are a separate, off-by-default toggle — ' +
      'never your code, prompts, or notes.)\n\n' +
      '“Git only this time” wraps from git evidence alone and asks again next wrap. ' +
      '“Always git only” is remembered — change it anytime with “Read AI session when wrapping” in the menu.',
  });
  return r.response === 0 ? 'yes' : r.response === 2 ? 'never' : 'once';
}
// Tri-state stored consent: true = read the session, false = the persisted "Always git only",
// anything else = never answered → ask now. Returns true | false | 'once' ('once' = git-only for
// THIS wrap only, nothing persisted). Shared by the local AND remote wrap paths — the stored
// choice governs every wrap, including over ssh.
async function resolveSessionConsent() {
  const c = readCfg().sessionConsent;
  if (c === true || c === false) return c;
  const choice = await askConsent();
  if (choice === 'yes') { writeCfg({ sessionConsent: true }); return true; }
  if (choice === 'never') { writeCfg({ sessionConsent: false }); return false; }
  return 'once';
}
async function pickFolder() {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], title: 'Wrap It Up — pick the project to wrap' });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
}
async function runEngine(cmd, folder, source, extraArgs) {
  return new Promise((resolve) => {
    if (!fs.existsSync(ENGINE)) return resolve({ ok: false, reason: 'note engine missing (reinstall Wrap It Up)' });
    let out = '';
    const args = [ENGINE, cmd, '--cwd', folder];
    if (source) args.push('--source', source);
    if (extraArgs) args.push(...extraArgs);
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const p = spawn(process.execPath, args,
      { cwd: folder, env: spawnEnv() });
    p.stdout.on('data', (d) => {
      out += d;
      // Resolve the INSTANT the engine emits its result JSON — never wait for 'close'. On Windows a
      // detached enrich grandchild of this long-lived process shares a handle that holds the wrap
      // child's stdout pipe open for the whole enrichment, so 'close' can lag ~30s and the pill
      // sweeps that whole time (2026-07-04 widget stall). The JSON line IS the contract; take it.
      const last = out.trim().split('\n').filter(Boolean).pop();
      if (last) { try { finish(JSON.parse(last)); } catch { /* JSON not complete yet — keep reading */ } }
    });
    p.on('close', () => { try { finish(JSON.parse(out.trim().split('\n').filter(Boolean).pop())); } catch { finish({ ok: false }); } });
    p.on('error', () => finish({ ok: false, reason: "couldn't start the note engine" }));
  });
}

// ---- auto-wrap hooks from the widget (the menu checkbox). The ENGINE owns all the logic —
// consent gating aside, this is exactly `wrap-it-up hooks install|uninstall --yes`: same absolute
// commands, same armed-net dry-run that refuses if the hook can't fire, same surgical uninstall. ----

// Does this project's settings file carry our hooks (either command generation)? Same recognition
// the npm bin shim uses. Read from disk on every call — verify state, don't parrot labels.
function hasAutoWrapHooks(folder) {
  try { return /\bhook session-(end|start)\b/.test(fs.readFileSync(path.join(folder, '.claude', 'settings.json'), 'utf8')); }
  catch { return false; }
}

// The doer, dialog-free (smoke drives it directly): run the engine's own consented flow with
// --yes, because the consent already happened (dialog for the human, the smoke driver for tests).
function applyAutoWrapHooks(folder, wantOn) {
  return new Promise((resolve) => {
    if (!fs.existsSync(ENGINE)) return resolve({ code: -1, out: '', err: 'engine missing' });
    let out = '', err = '', p;
    try {
      p = spawn(process.execPath, [ENGINE, 'hooks', wantOn ? 'install' : 'uninstall', '--yes', '--cwd', folder],
        { cwd: folder, env: spawnEnv() });
    } catch (e) { return resolve({ code: -1, out: '', err: String((e && e.message) || e) }); }
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
    p.on('error', (e) => resolve({ code: -1, out, err: String((e && e.message) || e) }));
  });
}

// The menu click: consent dialog first (names the exact file, says exactly what the two hooks do —
// the widget's mirror of the CLI's show-then-ask), then apply, then verify the RESULT from the
// settings file. Success is silent (the checkbox now tells the truth); failure gets an honest
// dialog carrying the engine's own reason (e.g. the armed-net refusal when the hook can't fire).
async function toggleAutoWrapHooks(folder, wantOn) {
  const file = path.join(folder, '.claude', 'settings.json');
  const r = await dialog.showMessageBox(win, wantOn ? {
    type: 'question', buttons: ['Add hooks', 'Cancel'], defaultId: 0, cancelId: 1,
    title: 'Wrap It Up — auto-wrap this project?',
    message: 'Save a wrap automatically when a Claude Code session ends here?',
    detail:
      'This adds two hooks to ' + file + ':\n\n' +
      '• session end → saves a wrap note from the ending session’s transcript (written locally first; AI polish follows in the background)\n' +
      '• session start → opens the new session with your latest hand-off — and if the ' +
      'previous session was killed without a wrap (closed terminal, crash), recovers a note from ' +
      'its transcript first.\n\n' +
      'The hook command is test-fired before anything is written. Nothing else changes; uncheck ' +
      'anytime to remove exactly what this added.',
  } : {
    type: 'question', buttons: ['Remove hooks', 'Cancel'], defaultId: 0, cancelId: 1,
    title: 'Wrap It Up — stop auto-wrapping?',
    message: 'Remove the auto-wrap hooks from this project?',
    detail: 'Removes exactly what Wrap It Up added to ' + file + ' — everything else there stays untouched. Sessions here will no longer wrap themselves.',
  });
  if (r.response !== 0) { refreshTray(); return; } // declined — rebuild so the checkbox snaps back
  const res = await applyAutoWrapHooks(folder, wantOn);
  if (hasAutoWrapHooks(folder) !== wantOn) {
    dialog.showMessageBox(win, {
      type: 'warning', title: 'Wrap It Up',
      message: wantOn ? 'Could not add the auto-wrap hooks.' : 'Could not remove the auto-wrap hooks.',
      detail: String(res.err || res.out || 'unknown error').trim().slice(-400),
    });
  }
  refreshTray();
}

// Fire-and-forget feedback write: pipe one JSON event to `cli.js feedback` on stdin (no
// arg-quoting). The engine owns the schema + ledger files (core/feedback.ts); main just sends.
function runFeedback(folder, event) {
  const t = telemetryBlock();                       // null unless consented + collector configured
  const payload = t ? { ...event, _telemetry: t } : event;
  let p;
  try {
    p = spawn(process.execPath, [ENGINE, 'feedback', '--cwd', folder],
      { cwd: folder, env: spawnEnv() });
  } catch { return; }
  p.on('error', () => { /* ignore */ });
  p.stdin.on('error', () => { /* ignore EPIPE */ });
  p.stdin.write(JSON.stringify(payload));
  p.stdin.end();
}

ipcMain.on('select-folder', () => changeFolder());   // the no-folder pill's button → reuse the picker

// ---- remote wrap (Stage 2): run the engine ON the devbox over the user's own ssh; the only thing
// that crosses the wire is the wrap JSON. Honest failure is a feature: unreachable host, timeout,
// or garbled output all render as "couldn't reach <label>" — never a stale note dressed as fresh,
// never a fabricated one. ----
const SSH_TIMEOUT_MS = Math.max(5_000, parseInt(process.env.WRAPITUP_SSH_TIMEOUT_MS || '', 10) || 240_000);
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";   // single-quote for the REMOTE shell
function runRemoteWrap(entry, gitOnlySuffix) {
  return new Promise((resolve) => {
    // WRAPITUP_SSH_BIN: test/dev override so the whole path is verifiable headlessly with a fake ssh.
    const sshBin = process.env.WRAPITUP_SSH_BIN || 'ssh';
    // Per-entry command override (custom install locations); the default assumes `npm i -g
    // wrap-it-up` on the box. BatchMode: keys/agent only — a password prompt would hang forever,
    // and we never handle credentials. `--` stops ssh from parsing the remote command as options.
    // gitOnlySuffix (' --source git[ --session-off]') carries the consent decision to the remote
    // engine — appended to a custom `entry.command` too (it's a wrap command by contract, and the
    // stored choice must govern every path).
    const remoteCmd = (entry.command || `wrap-it-up wrap --cwd ${shq(entry.path)} --json`) + (gitOnlySuffix || '');
    const args = ['-o', 'BatchMode=yes', entry.host, '--', remoteCmd];
    // Test hook: a .js WRAPITUP_SSH_BIN (the fake ssh in remote-smoke) runs under node with the
    // SAME argv a real ssh would get, so the whole path is verifiable headlessly. The extra env
    // var is inert for a real ssh.
    const viaNode = /\.js$/i.test(sshBin);
    let p;
    try {
      p = spawn(viaNode ? process.execPath : sshBin, viaNode ? [sshBin, ...args] : args,
        { windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    } catch { return resolve({ ok: false, reason: `couldn't reach ${entry.label} (ssh not available)` }); }
    let out = '', err = '', done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const killer = setTimeout(() => { try { p.kill(); } catch { /* ignore */ } finish({ ok: false, reason: `couldn't reach ${entry.label} (timed out)` }); }, SSH_TIMEOUT_MS);
    p.on('error', () => { clearTimeout(killer); finish({ ok: false, reason: `couldn't reach ${entry.label} (ssh not available)` }); });
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      clearTimeout(killer);
      let j = null;
      for (const line of out.trim().split('\n').reverse()) { try { j = JSON.parse(line); break; } catch { /* not the JSON line */ } }
      if (code !== 0 || !j || !j.ok || typeof j.markdown !== 'string') {
        return finish({ ok: false, reason: `couldn't reach ${entry.label}` + (code === 0 ? ' (no wrap came back)' : ''), detail: (err || out).slice(-300) });
      }
      // Persist the note LOCALLY under the entry's namespace — laid out exactly like a project, so
      // "Where was I?" and the feedback loop run the local engine on it unchanged. The devbox keeps
      // its own copy too (its hooks/steering still work there).
      try {
        const file = path.join(remoteNamespace(entry), '.wrap-it-up', 'wrapups', (j.wrapId || new Date().toISOString().replace(/[:.]/g, '-')) + '.md');
        fs.writeFileSync(file, j.markdown, 'utf8');
        finish({ ok: true, file, title: j.title, status: j.status, nextMove: j.nextMove, source: j.source, model: j.model || null, remote: entry.label });
      } catch (e) {
        finish({ ok: false, reason: `fetched from ${entry.label} but couldn't save the note locally: ` + String((e && e.message) || e) });
      }
    });
  });
}

// The wrap receipt's memo half: persist the last failure so the tray/right-click menu shows one calm
// line until the next success, and append a one-line record to the project's .wrap-it-up/widget.log
// (the two chosen memo surfaces). A cancelled folder pick ('no folder') is a non-event, not a
// failure. Never throws — receipt keeping must never break the wrap itself.
function recordWrapOutcome(res) {
  try {
    if (res && !res.ok && res.reason === 'no folder') return;
    const t = wrapTarget();
    const ts = new Date();
    if (res && res.ok) {
      if (readCfg().lastWrapFail) writeCfg({ lastWrapFail: null });   // the trace clears on success
      logWrapLine(t, ts, 'wrap ok');
      return;
    }
    const reason = (res && res.reason) || 'unknown error';
    writeCfg({ lastWrapFail: { ts: ts.toISOString(), reason, label: t ? t.label : '' } });
    logWrapLine(t, ts, 'wrap FAILED — ' + reason + (res && res.detail ? '  |  ' + String(res.detail).replace(/\s+/g, ' ').slice(0, 300) : ''));
  } catch { /* best-effort */ }
}
function logWrapLine(t, ts, line) {
  if (!t) return;
  try {
    const dir = path.join(t.dir, '.wrap-it-up');
    fs.mkdirSync(dir, { recursive: true });
    const gi = path.join(dir, '.gitignore');
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, '*\n', 'utf8'); // same guard the engine writes — the log must never enter git
    fs.appendFileSync(path.join(dir, 'widget.log'), ts.toISOString() + '  ' + line + '\n', 'utf8');
  } catch { /* best-effort */ }
}

// ---- detached-polish watcher: passive observation of the note a --detach wrap left `pending`.
// It NEVER triggers a wrap or any engine action; the one spawn it owns is the hydrate-time
// self-heal below (the widget-only mirror of the engine's session-start self-heal), idempotent
// via the engine's own .enriching lock. Polish failure is memo'd to widget.log ONLY — never
// lastWrapFail/tray ⚠ (the wrap itself succeeded; the plain local note stands and is honest).
let polishWatch = null;                             // { file, folder, onTick, cap } — single active watcher
const POLISH_POLL_MS = 2000;
const POLISH_CAP_MS = 4 * 60 * 1000;                // enrich chain worst case ≈ 150s; 4min is generous
const ENRICH_LOCK_TTL_MS = 10 * 60 * 1000;          // mirror of cli.ts — a dead enricher's lock goes stale

function noteEnrichment(file) {                     // 'pending' | 'complete' | 'failed' | null (unreadable)
  try {
    const m = fs.readFileSync(file, 'utf8').match(/^enrichment: (pending|complete|failed)$/m);
    return m ? m[1] : 'complete';                   // no marker = old-format note → treat as settled
  } catch { return null; }
}
function latestWrapFileOf(dir) {
  try {
    const d = path.join(dir, '.wrap-it-up', 'wrapups');
    const f = fs.readdirSync(d).filter((x) => x.endsWith('.md')).sort();
    return f.length ? path.join(d, f[f.length - 1]) : null;
  } catch { return null; }
}
function stopPolishWatch() {
  if (!polishWatch) return;
  try { fs.unwatchFile(polishWatch.file, polishWatch.onTick); } catch { /* ignore */ }
  clearTimeout(polishWatch.cap);
  polishWatch = null;
}
function startPolishWatch(file, folder) {
  stopPolishWatch();
  const w = { file, folder };
  const settle = (state, why) => {
    if (polishWatch !== w) return;                  // superseded by a newer wrap / project switch
    stopPolishWatch();
    if (state !== 'polished') logWrapLine({ dir: folder }, new Date(), "polish didn't finish (" + why + ") — plain capture stands");
    let model = null;
    try { model = (fs.readFileSync(file, 'utf8').match(/<!-- wiu-model: (.+?) -->/) || [])[1] || null; } catch { /* ignore */ }
    try { if (win && !win.isDestroyed()) win.webContents.send('polish-status', { state, file, model }); } catch { /* ignore */ }
  };
  w.onTick = () => {
    const e = noteEnrichment(file);
    if (e === 'complete') settle('polished');
    else if (e === 'failed') settle('unpolished', 'enrichment failed');
    // 'pending' / transiently unreadable → keep watching; the cap bounds it
  };
  w.cap = setTimeout(() => settle('unpolished', 'timed out'), POLISH_CAP_MS);
  fs.watchFile(file, { interval: POLISH_POLL_MS }, w.onTick);
  polishWatch = w;
  w.onTick();                                       // classify NOW — a child that already finished fires no stat event
}
// Widget-only self-heal: a direct detached spawn, because runEngine can't carry enrich-pending's
// POSITIONAL <wrapFile> (the engine reads it as args[1]; runEngine puts --cwd there). The child
// re-checks pending + the lock, so firing this on a note someone else is polishing is a no-op.
function spawnDetachedPolish(file) {
  if (process.env.WRAPITUP_NO_LLM === '1') return;  // hermetic runs stay spawn-free (engine parity)
  if (aiStatus() === 'off') return;                 // nothing to heal with
  try {
    spawn(process.execPath, [ENGINE, 'enrich-pending', file], { detached: true, stdio: 'ignore', windowsHide: true, env: spawnEnv() }).unref();
  } catch { /* passive — the plain note stands */ }
}
// Hydrate-time resume: ring + watcher if the target's latest note is still pending; heal if orphaned.
function resumePolishState() {
  stopPolishWatch();                                // re-key on every hydrate / project switch
  const t = wrapTarget();
  if (!t || t.kind !== 'local' || aiStatus() === 'off') return false;   // remote / AI-off: no ring ever
  const file = latestWrapFileOf(t.dir);
  if (!file || noteEnrichment(file) !== 'pending') return false;
  let lockFresh = false;
  try { lockFresh = Date.now() - fs.statSync(file + '.enriching').mtimeMs < ENRICH_LOCK_TTL_MS; } catch { /* no lock */ }
  if (!lockFresh) spawnDetachedPolish(file);        // absent or stale lock → nobody is working it
  startPolishWatch(file, t.dir);
  return true;
}

// One wrap press, local or remote — shared by the button IPC and the headless remotewrap smoke.
async function doWrapPress() {
  stopPolishWatch();           // a new wrap supersedes any pending polish watch
  const res = await doWrapInner();
  recordWrapOutcome(res);
  refreshTray();               // the ⚠ line appears/clears with the outcome
  if (res && res.ok && res.enrichment === 'pending' && res.file && aiStatus() !== 'off') {
    const t = wrapTarget();
    if (t && t.kind === 'local') {
      // THIS long-lived process owns the enrich spawn (never awaited → non-blocking), because the
      // wrap CLI deliberately no longer spawns it: a detached grandchild of the piped wrap child
      // blocks the parent's close on Windows (2026-07-04). Fire it here, then watch the note flip.
      spawnDetachedPolish(res.file);
      startPolishWatch(res.file, t.dir);
    }
  }
  return res;
}
async function doWrapInner() {
  const t = wrapTarget();
  if (t && t.kind === 'remote') {
    // The stored consent governs remote wraps too — the evidence being on another machine doesn't
    // change whose session it is or who consented. `--source git` is honored by every shipped remote
    // engine; `--session-off` (the header line) is new and harmlessly ignored by older ones.
    const consent = await resolveSessionConsent();
    const res = await runRemoteWrap(t.entry, consent === true ? '' : consent === false ? ' --source git --session-off' : ' --source git');
    if (res && res.ok) writeCfg({ reentryConsumed: false });   // a fresh wrap re-arms "Where was I?"
    return res;
  }
  let folder = t ? t.dir : null;
  if (!folder) {
    folder = await pickFolder();
    if (!folder) return { ok: false, reason: 'no folder' };
    setTarget(folder);
  }
  // Read the session for a rich wrap once consented; otherwise fall back to git-only.
  // Source = the user's menu pick (default 'auto' = newest across Claude Code + Kiro). Pinning
  // Claude Code / Kiro avoids 'auto' grabbing the wrong session when two agents share a folder.
  let source = readCfg().wrapSource || 'auto';
  let extraArgs;
  const consent = await resolveSessionConsent();
  if (consent === false) { source = 'git'; extraArgs = ['--session-off']; } // persisted → header line
  else if (consent === 'once') source = 'git';                              // this time only — no mark, asks again
  // With a provider available, detach the polish: the local note returns instantly and the
  // enrich-pending child upgrades it in place (AI-off wraps stay inline — nothing to wait for).
  if (aiStatus() !== 'off') extraArgs = [...(extraArgs || []), '--detach'];
  const res = await runEngine('wrap', folder, source, extraArgs);
  if (res && res.ok) writeCfg({ reentryConsumed: false });   // a fresh wrap re-arms "Where was I?"
  return res;
}
// Phantom-press guard (2026-07-04 incident): after a screen unlock/wake, Windows can hand this
// always-on-top window the FIRST input — an Enter leaked past the lock screen landing on the
// still-focused pill, or a click where the cursor was parked — and a wrap fired exactly that way
// with nobody at the button. powerMonitor is SUPPRESSION only, never a trigger: a press inside the
// grace window is dropped with a widget.log memo; nothing ever fires *because of* a power event.
const WAKE_GRACE_MS = 2000;
let lastWakeTs = 0;
function armWakeGuard() { lastWakeTs = Date.now(); }
function swallowedWakePress(what) {
  logWrapLine(wrapTarget(), new Date(), what + ' press ignored — arrived within ' + WAKE_GRACE_MS + 'ms of screen unlock/wake');
  return { ok: false, nonEvent: true, reason: 'press right after unlock — ignored' };
}
ipcMain.on('wrap', async () => {
  if (Date.now() - lastWakeTs < WAKE_GRACE_MS) return win.webContents.send('wrap-result', swallowedWakePress('wrap'));
  win.webContents.send('wrap-result', await doWrapPress());
});

ipcMain.on('resume', async () => {
  if (Date.now() - lastWakeTs < WAKE_GRACE_MS) return win.webContents.send('resume-result', swallowedWakePress('resume'));
  // Local or remote: `dir` is where this target's notes live on THIS machine (a remote entry's
  // namespace holds the fetched copies), so the local engine serves resume/feedback for both.
  // Remote where-was-I never reopens project files — the note (a local copy) is the surface.
  const t = wrapTarget();
  const folder = t ? t.dir : null;
  if (!folder) return win.webContents.send('resume-result', { ok: false, reason: 'no folder' });
  const cfg = readCfg();
  // --prev surfaces the PRIOR note for the Clock-2 retrospective (the last note we resumed).
  const prevArgs = cfg.lastResumedWrapId ? ['--prev', cfg.lastResumedWrapId] : undefined;
  const res = await runEngine('resume', folder, undefined, prevArgs);
  let copied = false;
  if (res && res.ok) {
    if (res.nextPrompt) { clipboard.writeText(res.nextPrompt); copied = true; } // paste-ready into Claude Code
    if (res.file && readCfg().openWrapInEditor !== false) shell.openPath(res.file); // open the wrap to read (unless the user turned this off)
    // Open the passive feedback card — INDEPENDENT of the copy/open above (it never gates re-entry).
    const eventId = `fb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const showReentry = !!(res.prev && cfg.lastFeedbackEventId); // a genuinely earlier note + a row to patch
    // The file on disk is the source of truth for "polish still pending" (watcher state would miss
    // hook-written pendings) — the card says so honestly instead of presenting a husk as final.
    const polishPending = !!(res.file && noteEnrichment(res.file) === 'pending');
    openCard(
      { nextMove: res.nextMove, copied, polishPending, reentry: showReentry ? { title: res.prev.title } : null },
      { folder, wrapId: res.wrapId, eventId, pressTs: new Date().toISOString(),
        prevEventId: showReentry ? cfg.lastFeedbackEventId : null, modelUsed: res.modelUsed || null,
        anchorVersion: res.anchorVersion || null, promptSrc: res.promptSrc || null }
    );
    // Remember this press as the next re-entry's Clock-2 target. Mark the re-entry consumed so the
    // widget collapses to 1 button and STAYS collapsed across relaunch until the next wrap re-arms it.
    writeCfg({ lastResumedWrapId: res.wrapId, lastFeedbackEventId: eventId, reentryConsumed: true });
  }
  win.webContents.send('resume-result', { ...res, copied });
});

// ---- the feedback card window + its IPC ----
function closeCard() {
  // destroy(), not close(): close() is the polite, cancellable teardown — and a superseded card
  // must be GONE before its replacement exists. 2026-07-03 (Mac validation): an orphaned card sat
  // pixel-perfectly under the new one, swallowed a rating while its renderer claimed "feedback
  // logged", and could never be dismissed. destroy() is unconditional; the instance-scoped
  // 'closed' handler in openCard does the reference cleanup.
  if (card) { const w = card; card = null; try { w.destroy(); } catch { /* already gone */ } }
}

// Write exactly one Clock-1 feedback row for this card (guarded so resolve + backstop can't double-write).
function writePerceived(r) {
  if (cardResolved || !cardCtx) return;
  cardResolved = true;
  runFeedback(cardCtx.folder, {
    kind: 'perceived',
    event_id: cardCtx.eventId,
    wrap_id: cardCtx.wrapId,
    wrs_score: null,
    event_ts: cardCtx.pressTs,
    perceived_useful: r.perceived_useful,
    perceived_delay_sec: typeof r.perceived_delay_sec === 'number' ? r.perceived_delay_sec : null,
    respond_vs_dismiss: r.respond_vs_dismiss,
    reason_chip: r.reason_chip || null,
    recorder_version: APP_VERSION,
    model_version: cardCtx.modelUsed || null,   // the model that ACTUALLY wrote this wrap (read back via resume); null if unknown — never a hardcoded guess
    anchor_version: cardCtx.anchorVersion || null, // provenance cohort labels (local-only counting instrument)
    prompt_src: cardCtx.promptSrc || null,
    session_context: {},                     // dogfood: little known at capture; log what we can later
  });
}

// Position the card relative to the widget — right-aligned to the widget window, bottom edge just
// above the widget glyph — recomputed from the widget's CURRENT bounds. Called on open, on resize,
// and on every widget move, so the card FOLLOWS the widget when it's dragged. That also means a card
// that spawned partly off-screen at an edge can be un-clipped just by dragging the widget back into
// view. Bottom-anchored (height grows upward). Pass a height to set it; omit to keep the current one.
function placeCard(h) {
  if (!card || !win) return;
  let height = (h | 0);
  if (!height) { try { height = card.getBounds().height; } catch { height = CARD_H0; } }
  height = Math.max(90, Math.min(360, height || CARD_H0));
  const wb = win.getBounds();
  cardX = Math.round(wb.x + wb.width - CARD_W - 6);
  cardBottomY = Math.round(wb.y + wb.height / 2 - 64);
  try { card.setBounds({ x: cardX, y: cardBottomY - height, width: CARD_W, height }); } catch { /* ignore */ }
}

// Tell the card it's mid-move so it can shed its blur (same trick as the widget), then flip it back
// shortly after the last move event — 'move' fires continuously during the drag, so a trailing timer
// is how we detect "drag stopped".
let cardMoveTimer = null;
function signalCardMoving() {
  if (!card) return;
  try { card.webContents.send('card-moving', true); } catch { /* ignore */ }
  clearTimeout(cardMoveTimer);
  cardMoveTimer = setTimeout(() => { try { if (card) card.webContents.send('card-moving', false); } catch { /* ignore */ } }, 180);
}

function openCard(payload, ctx) {
  closeCard();
  cardCtx = ctx; cardResolved = false;
  const wb = win.getBounds();
  cardX = Math.round(wb.x + wb.width - CARD_W - 6); // right-aligned with the widget window
  cardBottomY = Math.round(wb.y + wb.height / 2 - 64); // bottom edge sits just above the widget glyph
  card = new BrowserWindow({
    width: CARD_W, height: CARD_H0, x: cardX, y: cardBottomY - CARD_H0,
    frame: false, transparent: true, backgroundColor: '#00000000',
    alwaysOnTop: true, resizable: false, skipTaskbar: true, hasShadow: false,
    focusable: false,                        // NEVER steal focus from the editor (anti-toast)
    fullscreenable: false, maximizable: false, minimizable: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  card.setAlwaysOnTop(true, 'screen-saver');
  // Scoped to THIS window: an OLD card's late-firing 'closed' event must never null the reference
  // to a NEWER card — that orphan race is how the zombie-card bug ate a vote (2026-07-03).
  const thisCard = card;
  thisCard.on('closed', () => { if (card === thisCard) card = null; });
  card.webContents.on('did-finish-load', () => {
    if (card) { card.webContents.send('card-data', payload); card.webContents.send('set-theme', readCfg().colorTheme || 'honey'); card.showInactive(); } // show WITHOUT activating
  });
  card.loadFile(path.join(__dirname, 'card.html'));
}

// Bottom-anchored resize so revealing chips / the Clock-2 line grows the card upward, not down.
ipcMain.on('card-size', (_e, { height }) => placeCard(height));

// Clock 1: the card decided the final rating + dismiss type. Write the row; the card shows its
// own "thanks" then asks us to close.
ipcMain.on('feedback-resolve', (_e, r) => writePerceived(r));
ipcMain.on('card-close', () => closeCard());

// Clock 2: lazy retrospective on the PRIOR note — patch that earlier row (separate column).
ipcMain.on('feedback-reentry', (_e, r) => {
  if (!cardCtx || !cardCtx.prevEventId || !r || !r.reentry_outcome) return;
  runFeedback(cardCtx.folder, {
    kind: 'reentry',
    target_event_id: cardCtx.prevEventId,
    reentry_outcome: r.reentry_outcome,
    reentry_outcome_ts: new Date().toISOString(),
    reentry_delay_sec: typeof r.reentry_delay_sec === 'number' ? r.reentry_delay_sec : null,
  });
});

// ---- chip-triggered "regenerate with a nudge" (Epic #1) ----
// Cost guard for testers' BYO-key: one regen per wrap (per widget session) + a soft daily cap, so a
// runaway can't burn a tester's tokens.
const regeneratedWraps = new Set();
const REGEN_DAILY_CAP = 20;
function regenAllowed(wrapId) {
  if (!wrapId || regeneratedWraps.has(wrapId)) return false;     // already fixed this one
  const cfg = readCfg();
  const today = new Date().toISOString().slice(0, 10);
  const count = cfg.regenDate === today ? (cfg.regenCount || 0) : 0;
  return count < REGEN_DAILY_CAP;
}
function noteRegen(wrapId) {
  regeneratedWraps.add(wrapId);
  const cfg = readCfg();
  const today = new Date().toISOString().slice(0, 10);
  const count = cfg.regenDate === today ? (cfg.regenCount || 0) : 0;
  writeCfg({ regenDate: today, regenCount: count + 1 });
}
// The card sends this when a "fix-it" reason chip is tapped. Re-do the wrap steered by the chip (the
// engine overwrites the .md in place), re-copy the improved next-prompt, and hand the result back to
// the card for a silent swap.
ipcMain.on('regenerate-request', async (_e, r) => {
  if (!card || !cardCtx || !r || !r.reason) return;
  const wrapId = cardCtx.wrapId;
  if (!regenAllowed(wrapId)) {
    try { card.webContents.send('regenerate-result', { ok: false, reason: 'skipped (already regenerated / daily cap)' }); } catch { /* ignore */ }
    return;
  }
  noteRegen(wrapId);
  const res = await runEngine('regenerate', cardCtx.folder, null, ['--wrap-id', wrapId, '--reason', r.reason]);
  if (res && res.ok && res.nextPrompt) clipboard.writeText(res.nextPrompt); // re-copy the improved prompt
  try { card.webContents.send('regenerate-result', res || { ok: false }); } catch { /* ignore */ }
});

// Tray-resident: closing the widget window does NOT quit. Quitting is explicit (quitApp / tray / shortcut).
app.on('window-all-closed', () => { /* no-op: the tray keeps the app alive */ });
app.on('before-quit', () => { app.isQuitting = true; stopPolishWatch(); if (tray) { try { tray.destroy(); } catch { /* ignore */ } tray = null; } });
app.on('will-quit', () => globalShortcut.unregisterAll());
