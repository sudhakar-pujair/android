# Apps Script (reference copy)

`Usernames.gs` is a **tracked reference copy** of the Google Apps Script web app
that runs attached to the `Usernames` Google Sheet. It is **not** executed from
this repository — Google runs it, not this server.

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
