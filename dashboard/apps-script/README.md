# Apps Script (reference copy)

This folder holds **tracked reference copies** of the Google Apps Script web
apps the dashboard talks to. They are **not** executed from this repository —
Google runs them, not this server.

- `Usernames.gs` — bound to the `Usernames` Google Sheet (username reservation
  contract: list / lock / unlock / booked).
- `LoginDetails.gs` — a **separate, standalone** web app bound to the
  **Login Details** Google Sheet. It appends one booking-login row on Booked.
  See [Login Details web app](#login-details-web-app) below.

## Deploying changes

1. Open the Google Sheet → **Extensions → Apps Script**.
2. Replace the editor contents with `Usernames.gs`.
3. Save.
4. **Deploy → Manage deployments** → edit the active deployment →
   **Version: New version** → **Deploy**. This is what makes the live `/exec`
   URL serve the new code; editing/saving alone does not.

## Key design points

- **Column E (Status) is a sheet formula**, e.g.
  `=IF(F2="yes","in use",IF(C2="","Available",IF(TODAY()>=C2+10,"Available","Booked")))`.
  The script therefore **never writes column E**. Locking sets column F
  (`LockFlag`) to `yes`; the formula turns that into `in use`.
- **`handleList()` returns only rows whose formula status is `available`**, so
  `in use` (locked) and `Booked` (cooldown) usernames are hidden from the
  dashboard dropdown.
- Locks auto-expire after `LOCK_TIMEOUT_MINUTES` (10 minutes).

## Dashboard integration

The Node server (`dashboard/server/src/appsScript.js`) calls this web app:
`action=list` (dropdown), `action=lock` (manual Lock button), `action=unlock`
(Release button), `action=booked`. No column-E writes happen on either side.

## Login Details web app

`LoginDetails.gs` is a **second, independent** Apps Script web app. It is bound
to the **Login Details** Google Sheet
(`1pNluuny7YoRZ2-uO1aprgmOsblCBVeWWApUSRSPwBZU`), NOT the Usernames sheet, and
does not share code or a deployment with `Usernames.gs`. When the operator
clicks **Booked**, the Node server (`dashboard/server/src/loginDetailsSheet.js`)
calls it to append one row `[Hostname, Username, Password, Tickets Count]` to
the sheet's "Login Details" tab (which already has that header row).

### Deploying the Login Details web app

1. Open the **Login Details** sheet → **Extensions → Apps Script** (make sure
   you are in the Login Details spreadsheet, not Usernames).
2. Paste the contents of `LoginDetails.gs` into the editor. Save.
3. **Deploy → New deployment → Web app**:
   - **Execute as:** Me
   - **Who has access:** Anyone
4. Copy the **/exec** URL it gives you.
5. Later edits require **Deploy → Manage deployments → edit → New version →
   Deploy** to go live (saving the editor alone does not update `/exec`).

### Configuring the /exec URL on the server

The `/exec` URL must **not** go in `engine/srivani-config.json` (that engine config
file is off-limits). Instead the dashboard server reads it from the
**`LOGIN_DETAILS_WEBAPP_URL`** environment variable
(`dashboard/server/src/config.js` → `loginDetailsWebappUrl()`), read fresh on
each Booked action. Set it when launching the server, e.g.:

```sh
LOGIN_DETAILS_WEBAPP_URL="https://script.google.com/macros/s/XXX/exec" \
  npm start --prefix dashboard/server
```

When the variable is unset, the Booked flow simply skips the Login Details
append (it stays a no-op). The append is **best-effort**: if the sheet write
fails, the Booked response still succeeds and only a warning is logged (never
the password).
