// =====================================================
//  Usernames sheet — web app + auto-sort
// =====================================================
// NOTE: This file is a TRACKED REFERENCE COPY of the Google Apps Script that
// runs attached to the Usernames Google Sheet. It is NOT executed from this
// repo. To deploy changes you must paste this into the Apps Script editor
// (Extensions -> Apps Script) and redeploy a NEW VERSION of the web app
// (Deploy -> Manage deployments -> edit -> New version -> Deploy).
//
// Column map (1-based):
// A=1 Username, B=2 Password, C=3 BookingDate, D=4 BookedTickets,
// E=5 Status (FORMULA-DRIVEN — script never writes here),
// F=6 LockFlag, G=7 BookedCount, H=8 Release_Date (lock timestamp), I=9 No.Attempts
//
// Column E is a sheet formula, e.g.:
//   =IF(F2="yes","in use",IF(C2="","Available",IF(TODAY()>=C2+10,"Available","Booked")))
// So the script controls status INDIRECTLY: setting F="yes" makes E show
// "in use"; clearing F (and letting the cooldown pass) makes E show "Available".
// The script must NOT setValue() on column E or it would overwrite the formula.

var LOCK_TIMEOUT_MINUTES = 10; // a lock older than this is considered stale/free
var STATUS_AVAILABLE = 'available'; // the only E value that is offered in the dropdown

function onEdit(e) {
  autoSortUsernames();
}

function autoSortUsernames() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Usernames');
  if (!sheet) return;
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 2) return;
  sheet.getRange(2, 1, lastRow - 1, lastCol).sort([
    { column: 5, ascending: true },  // E = Status
    { column: 1, ascending: true }   // A = Username
  ]);
}

// Returns true if the lock on this row is active (set and not expired).
function isLockActive(lockFlag, releaseDate) {
  if (!lockFlag || lockFlag.toString().toLowerCase() !== 'yes') return false;
  if (!releaseDate) return true; // locked with no timestamp -> treat as active
  var lockedAt = new Date(releaseDate).getTime();
  if (isNaN(lockedAt)) return true;
  var ageMin = (Date.now() - lockedAt) / 60000;
  return ageMin < LOCK_TIMEOUT_MINUTES;
}

// True only when the row's formula-computed status is exactly "available".
// This naturally excludes "in use" (F=yes) AND "Booked" (cooldown).
function isAvailableStatus(statusCell) {
  return (statusCell || '').toString().trim().toLowerCase() === STATUS_AVAILABLE;
}

function doGet(e) {
  var action   = (e.parameter.action   || '').toString().trim();
  var username = (e.parameter.username || '').toString().trim();
  var tickets  = e.parameter.tickets || 0;

  if (action === 'list') {
    return handleList();
  }

  if (action === 'claim') {
    return handleClaim();
  }

  if (!username) {
    return json({ ok: false, error: 'missing username' });
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return json({ ok: false, error: 'server busy, try again' });
  }

  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Usernames');
    if (!sheet) return json({ ok: false, error: 'sheet not found' });

    var data = sheet.getDataRange().getValues();
    var target = username.toLowerCase();

    for (var i = 1; i < data.length; i++) {
      if (data[i][0].toString().trim().toLowerCase() === target) {
        var row = i + 1;
        var lockFlag = data[i][5];    // F
        var releaseDate = data[i][7]; // H

        if (action === 'lock') {
          if (isLockActive(lockFlag, releaseDate)) {
            return json({ ok: false, error: 'already_locked' });
          }
          // Do NOT write E — the formula turns F="yes" into "in use".
          sheet.getRange(row, 6).setValue('yes');      // F = LockFlag
          sheet.getRange(row, 8).setValue(new Date()); // H = lock timestamp
          SpreadsheetApp.flush();
          autoSortUsernames();
          return json({ ok: true, action: 'locked', username: username });

        } else if (action === 'booked') {
          // Record the booking; clear the lock. E recomputes from the formula
          // (C just set within 10 days -> "Booked" cooldown).
          var now = new Date();
          var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
          var bookingDate = Utilities.formatString('%02d-%s-%04d',
            now.getDate(), months[now.getMonth()], now.getFullYear());
          sheet.getRange(row, 3).setValue(bookingDate);     // C = BookingDate e.g. "27-Oct-2026"
          sheet.getRange(row, 4).setValue(Number(tickets)); // D = BookedTickets
          sheet.getRange(row, 6).setValue('');              // F clear lock
          sheet.getRange(row, 8).setValue('');              // H clear timestamp
          // G = BookedCount: increment the cumulative booking counter.
          var prevCount = Number(data[i][6]) || 0;
          sheet.getRange(row, 7).setValue(prevCount + 1);  // G = BookedCount
          SpreadsheetApp.flush();
          autoSortUsernames();
          return json({ ok: true, action: 'booked', bookedCount: prevCount + 1 });

        } else if (action === 'unlock') {
          // Clear the lock only; E recomputes (back to "Available" if no recent
          // booking). Do NOT write E.
          sheet.getRange(row, 6).setValue(''); // F clear lock
          sheet.getRange(row, 8).setValue(''); // H clear timestamp
          SpreadsheetApp.flush();
          autoSortUsernames();
          return json({ ok: true, action: 'unlocked' });

        } else {
          return json({ ok: false, error: 'unknown action: ' + action });
        }
      }
    }
    return json({ ok: false, error: 'username not found' });

  } finally {
    lock.releaseLock();
  }
}

// Atomically finds the first AVAILABLE username, locks it, and returns it.
function handleClaim() {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (err) {
    return json({ ok: false, error: 'server busy, try again' });
  }

  try {
    var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Usernames');
    if (!sheet) return json({ ok: false, error: 'sheet not found' });

    var data = sheet.getDataRange().getValues();

    for (var i = 1; i < data.length; i++) {
      var uname = data[i][0].toString().trim();
      if (!uname) continue;

      var status = data[i][4];      // E = Status (formula)
      var lockFlag = data[i][5];    // F
      var releaseDate = data[i][7]; // H

      // Only claim rows that are genuinely available: not locked AND the
      // formula status is "available" (skips "Booked" cooldown rows).
      if (isLockActive(lockFlag, releaseDate)) continue;
      if (!isAvailableStatus(status)) continue;

      var row = i + 1;
      // Do NOT write E — F="yes" makes the formula show "in use".
      sheet.getRange(row, 6).setValue('yes');      // F = LockFlag
      sheet.getRange(row, 8).setValue(new Date()); // H = lock timestamp
      SpreadsheetApp.flush();
      autoSortUsernames();
      return json({
        ok: true,
        action: 'claimed',
        username: uname,
        password: data[i][1],
        attempts: data[i][8]
      });
    }
    return json({ ok: false, error: 'no_available_username' });

  } finally {
    lock.releaseLock();
  }
}

// Returns only AVAILABLE usernames. Hides active locks ("in use") AND any row
// whose formula status is not "available" (e.g. "Booked" cooldown rows).
function handleList() {
  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Usernames');
  var data = sheet.getDataRange().getValues();
  var available = [];

  for (var i = 1; i < data.length; i++) {
    var username = data[i][0].toString().trim();
    if (!username) continue;

    var status = data[i][4];      // E = Status (formula)
    var lockFlag = data[i][5];    // F
    var releaseDate = data[i][7]; // H

    // Belt-and-suspenders: skip anything with an active lock...
    if (isLockActive(lockFlag, releaseDate)) continue;
    // ...and only show rows whose formula status is exactly "available"
    // (this is what excludes "Booked").
    if (!isAvailableStatus(status)) continue;

    available.push({
      username: username,
      password: data[i][1],
      attempts: data[i][8],       // I = No.Attempts
      bookedCount: Number(data[i][6]) || 0  // G = BookedCount
    });
  }
  return json({ ok: true, count: available.length, usernames: available });
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
