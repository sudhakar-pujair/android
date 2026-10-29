# Running on Windows (PowerShell)

This guide covers installing, configuring, and running the **TTD SRIVANI Booking
Automation** project on **native Windows** using PowerShell.

The repo's shell scripts (`install.sh`, `run.sh`, `start-chrome-debug.sh`) are
written for macOS/Linux and do not run on native Windows. The PowerShell
commands below are the Windows equivalents — the underlying `npm` commands are
identical and cross-platform.

> **Tip:** If you have WSL (Windows Subsystem for Linux), you can instead follow
> the main [`README.md`](README.md) unchanged — the `.sh` scripts work there.
> This guide is for people who want to stay on native Windows.

---

## 1. Prerequisites

Install these first:

- **Node.js 18 or newer** and **npm** (the engine and server are ESM).
- **git** (to clone the repo).
- **Google Chrome** (for the payment checkout step).
- **A desktop session with a visible browser** — the checkout opens a real
  Chrome window you pay in by hand.

Install with [winget](https://learn.microsoft.com/windows/package-manager/winget/)
(built into Windows 10/11):

```powershell
winget install OpenJS.NodeJS.LTS
winget install Git.Git
winget install Google.Chrome
```

**Close and reopen PowerShell** after installing so `node`, `npm`, and `git` are
on your PATH. Then verify:

```powershell
node --version   # must print v18 or newer
npm --version
git --version
```

---

## 2. Get the code

```powershell
git clone <your-repo-url> automation-ui
Set-Location automation-ui
```

If you already have the project folder, just open PowerShell in the project root
(the folder containing `README.md`, `dashboard/`, and `js/`).

---

## 3. Install + build

### Option 1 — one command (recommended)

From the project root, run the PowerShell installer. It checks for Node.js 20+
(installing it via `winget` if missing, along with git and Chrome), installs
the web UI, builds the React client, sets up the engine with Playwright +
Chromium, and prints how to run:

```powershell
.\install.ps1
```

If PowerShell blocks the script, allow local scripts for your user once:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

Safe to re-run.

### Option 2 — manual, step by step

```powershell
# --- Web UI: Express server + React client ---
Set-Location dashboard
npm run install:all      # installs server + client dependencies
npm run build            # builds the React client into client/dist
Set-Location ..

# --- Booking engine + its browser ---
Set-Location js
npm install
npx playwright install chromium
Set-Location ..
```

Safe to re-run if anything fails partway.

---

## 4. Configure the dashboard login

The web UI has its own login (separate from the TTD accounts), controlled by
environment variables.

| Var | Meaning | Default |
|---|---|---|
| `APP_USERNAME` / `APP_PASSWORD` | dashboard login | `admin` / `changeme` |
| `APP_SECRET_KEY` | signs session cookies so logins survive restarts | random per start |
| `PORT` | port the web server listens on | `5005` |
| `HOST` | bind address (`127.0.0.1` = local only; `0.0.0.0` only behind a firewall) | `127.0.0.1` |
| `NODE_BIN` | Node binary used to spawn the engine | `node` on PATH |
| `JS_DIR` | override the engine directory | `<repo>\js` |
| `CLIENT_DIST` | override the built React bundle served | `dashboard\client\dist` |

### Option A — current session only

These `$env:` variables live only for the current PowerShell window:

```powershell
$env:APP_USERNAME   = "admin"
$env:APP_PASSWORD   = "your-strong-password"
$env:APP_SECRET_KEY = (node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
$env:PORT = "5005"
$env:HOST = "127.0.0.1"
```

### Option B — persist across reboots

Set them permanently for your Windows user account (takes effect in **new**
PowerShell windows):

```powershell
[Environment]::SetEnvironmentVariable("APP_USERNAME", "admin", "User")
[Environment]::SetEnvironmentVariable("APP_PASSWORD", "your-strong-password", "User")
[Environment]::SetEnvironmentVariable("APP_SECRET_KEY", (node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"), "User")
[Environment]::SetEnvironmentVariable("PORT", "5005", "User")
[Environment]::SetEnvironmentVariable("HOST", "127.0.0.1", "User")
```

> Running with no env vars uses the insecure default login `admin` / `changeme`.
> Fine for localhost; **never** for an exposed host.

---

## 5. Configure booking settings

All booking settings live in **`js\srivani-config.json`**. Open it in your
editor and set the fields for your booking:

- `darshan_date` — `"today"` or `"DD-MMM-YYYY"`
- `darshan_price_per_person`, `donation_per_person`
- `indian_citizenship_declared`, `corpus_split_accepted`, `terms_accepted` — must be `true`
- `booking_parameters` (`slot_id`, `channel_type_id`, `darshan_type_id`, …)
- `sheet.doc` — your Google Sheet ID (holds pilgrims + login accounts)
- `sheet.tabs` — tab name → gid map

Pilgrims and TTD login accounts come from the Google Sheet named by `sheet.doc`.
A dedicated **`Usernames`** tab holds the TTD logins (column A = username/email,
column B = password). Passwords are read server-side only — never shown in the
UI, never logged.

---

## 6. Start a debuggable Chrome (payment step)

Booking opens the bank payment page in a Chrome the engine attaches to over the
DevTools port (default `9333`). Start it in a **separate** PowerShell window and
leave it open.

### Option 1 — one command (recommended)

The helper script finds Chrome automatically and launches it with the debug
port and a dedicated profile:

```powershell
.\start-chrome-debug.ps1
```

Pass `-Port <n>` to use a different debug port (default `9333`):

```powershell
.\start-chrome-debug.ps1 -Port 9333
```

### Option 2 — manual

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9333 --user-data-dir="$env:USERPROFILE\chrome-debug-profile"
```

If Chrome is installed only for your user, use this path instead:

```powershell
& "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9333 --user-data-dir="$env:USERPROFILE\chrome-debug-profile"
```

> The web UI also auto-starts this before a run and refuses to book if it can't,
> so no unpayable order is ever created. Starting it manually just gives you
> control over the window.

---

## 7. Start the web UI

Set your login env vars first (step 4, Option A) in the same window.

### Option 1 — background process controller (recommended)

`run.ps1` starts the dashboard **detached**, so it keeps running after you close
the PowerShell window. It tracks the process in a pidfile and writes logs under
`logs\server\`:

```powershell
.\run.ps1 start      # start in the background (no-op if already up)
.\run.ps1 status     # report running/stopped + PID + port
.\run.ps1 logs       # tail the server logs (Ctrl+C stops tailing, not the server)
.\run.ps1 restart    # restart
.\run.ps1 stop       # stop the running server
```

It honors the same env vars you set in step 4 (`APP_USERNAME`, `APP_PASSWORD`,
`APP_SECRET_KEY`, `PORT`, `HOST`, `NODE_BIN`). This is the Windows equivalent of
the bash `run.sh`.

### Option 2 — foreground

```powershell
Set-Location dashboard
npm start
```

`npm start` runs in the **foreground** — keep the window open while booking, and
press **Ctrl+C** to stop.

---

## 8. Access the app

1. Open your browser to **http://127.0.0.1:5005**
2. Log in with the `APP_USERNAME` / `APP_PASSWORD` you set.
3. Pick a **sheet tab**, **bank** (UNION, ICICI, or HDFC), and **username**.
4. Click **Start**.
5. Complete the payment by hand in the Chrome window that opens.

To stop the server: run `.\run.ps1 stop` if you started it with `run.ps1`, or
press **Ctrl+C** in the window if you used `npm start`.

---

## 9. Dev mode (optional)

```powershell
Set-Location dashboard
npm run dev     # Vite dev server + Express API together (proxied)
```

## 10. Tests (optional)

```powershell
Set-Location dashboard
npm test        # Express (node:test) + React (vitest)
Set-Location ..

Set-Location js
npm test        # engine unit tests (node --test, fully mocked)
Set-Location ..
```

---

## Troubleshooting

- **`node`/`npm`/`git` not recognized** — reopen PowerShell after installing, or
  sign out and back in so PATH updates take effect.
- **Script execution blocked** — these are plain commands, not `.ps1` scripts,
  so no execution-policy change is needed. If you later add `.ps1` files, you may
  need `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- **Chrome path not found** — confirm where Chrome is installed; try the
  per-user path in step 6, or search:
  `Get-ChildItem "C:\Program Files*","$env:LOCALAPPDATA" -Recurse -Filter chrome.exe -ErrorAction SilentlyContinue`.
- **Port 5005 already in use** — set a different `$env:PORT` before `npm start`.
- **Payment window doesn't open** — make sure the debug Chrome from step 6 is
  running and nothing else is using port `9333`.

---

## Safety

- The booking POST is **never auto-retried**. On any error it reports the result
  as uncertain — check TTD history before retrying.
- A file lock plus attempt/payment markers prevent double-booking.
- Login credentials are passed to the engine via environment only (never on the
  command line, never logged).
- An HTTP 200 or an opened checkout page is **not** payment confirmation.
