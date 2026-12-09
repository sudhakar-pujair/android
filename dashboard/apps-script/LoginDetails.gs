// =====================================================
//  Login Details sheet — web app (append booking logins)
// =====================================================
// NOTE: This file is a TRACKED REFERENCE COPY of a NEW, STANDALONE Google Apps
// Script web app that runs attached to the "Login Details" Google Sheet
// (spreadsheet id 1pNluuny7YoRZ2-uO1aprgmOsblCBVeWWApUSRSPwBZU). It is NOT
// executed from this repo — Google runs it, not this server — and it is a
// DIFFERENT script from Usernames.gs (which is bound to the Usernames sheet
// and must not be touched).
//
// Purpose: when the dashboard operator clicks "Booked", the Node server calls
// this web app over HTTP and this script appends one row to the "Login Details"
// tab. That tab already has a header row:
//   A=Hostname, B=Username, C=Password, D=Tickets Count, E=Date
//
// Deploy steps (do these on the Login Details spreadsheet, NOT Usernames):
//   1. Open the Login Details sheet -> Extensions -> Apps Script.
//   2. Paste the contents of this file into the editor. Save.
//   3. Deploy -> New deployment -> Web app.
//        - Execute as: Me
//        - Who has access: Anyone
//   4. Copy the /exec URL it gives you.
//   5. Set it as the LOGIN_DETAILS_WEBAPP_URL environment variable for the
//      dashboard server (see dashboard/apps-script/README.md). Do NOT put this
//      URL in engine/srivani-config.json.
//   To push later edits live you must redeploy a NEW VERSION
//   (Deploy -> Manage deployments -> edit -> New version -> Deploy); saving the
//   editor alone does not change what the /exec URL serves.

var LOGIN_DETAILS_TAB = 'Login Details'; // tab the row is appended to

// Both GET and POST hit the same handler so the Node client can use either.
function doGet(e) {
  return handleAppend(e);
}

function doPost(e) {
  return handleAppend(e);
}

// Appends [Hostname, Username, Password, Tickets Count, Date] to the Login
// Details tab. Returns {ok:true} on success, {ok:false, error} otherwise. A
// LockService lock serializes concurrent appends so two bookings cannot clobber
// each other. The Date column (E) uses the date param when supplied, otherwise
// the server stamps the current date so the column is never blank.
function handleAppend(e) {
  var params = (e && e.parameter) || {};
  var hostname = (params.hostname || '').toString();
  var username = (params.username || '').toString();
  var password = (params.password || '').toString();
  var tickets  = params.tickets;
  var date     = (params.date || '').toString();

  if (!hostname && !username) {
    return json({ ok: false, error: 'missing hostname and username' });
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return json({ ok: false, error: 'server busy, try again' });
  }

  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOGIN_DETAILS_TAB);
    if (!sheet) return json({ ok: false, error: 'sheet not found' });

    var ticketsCount = Number(tickets);
    if (isNaN(ticketsCount)) ticketsCount = 0;

    // Date column (E): use the supplied value, or stamp the current date as
    // "27-Oct-2026" so the column is never blank.
    if (!date) {
      var now = new Date();
      var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      date = Utilities.formatString('%02d-%s-%04d',
        now.getDate(), months[now.getMonth()], now.getFullYear());
    }

    // appendRow writes a new row below the last non-empty row, after the
    // existing header. Column order matches the header: A/B/C/D/E.
    sheet.appendRow([hostname, username, password, ticketsCount, date]);
    SpreadsheetApp.flush();
    return json({ ok: true });

  } catch (err) {
    return json({ ok: false, error: 'append failed' });
  } finally {
    lock.releaseLock();
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
