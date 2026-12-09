package com.srivani.booking.domain

import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.AppendResult
import com.srivani.booking.data.AppsScript
import com.srivani.booking.data.AppsScriptUser
import com.srivani.booking.data.InMemorySessionStorage
import com.srivani.booking.data.LockResult
import com.srivani.booking.data.LoginDetails
import com.srivani.booking.data.LoginDetailsRow
import com.srivani.booking.data.MarkerArchive
import com.srivani.booking.data.RunLogStore
import com.srivani.booking.data.SessionMeta
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.Collections

private const val SESSION =
    """{"username":"a@x.com","userId":"7","token":"tok-SECRET","createdAt":"2026-01-01T00:00:00Z"}"""
private const val PASSWORD = "pw-SECRET"

private class FakeAppsScript : AppsScript {
    val calls: MutableList<String> = Collections.synchronizedList(mutableListOf())
    var lockResult = LockResult(true)
    override suspend fun list(webapp: String, timeoutSeconds: Int) = listOf(AppsScriptUser("a@x.com", 0, 0))
    override suspend fun lock(webapp: String, username: String, timeoutSeconds: Int): LockResult {
        calls += "lock:$username"
        return lockResult
    }
    override suspend fun unlock(webapp: String, username: String, timeoutSeconds: Int): Boolean {
        calls += "unlock:$username"
        return true
    }
    override suspend fun booked(webapp: String, username: String, tickets: Int, timeoutSeconds: Int): Boolean {
        calls += "booked:$username:$tickets"
        return true
    }
}

private class FakeLoginDetails : LoginDetails {
    val rows: MutableList<LoginDetailsRow> = Collections.synchronizedList(mutableListOf())
    override suspend fun append(webapp: String, row: LoginDetailsRow, timeoutSeconds: Int): AppendResult {
        rows += row
        return AppendResult(true)
    }
}

private class FakeSheets(val accounts: List<Account>) : SheetsGateway {
    var preview = TabPreview(listOf(Pilgrim("Asha", 34, "F", "Aadhaar", "123456789012")), "a@okbank")
    var previewError: Exception? = null
    val previewCalls = mutableListOf<Pair<String, String>>()
    override suspend fun loadUsernames(docId: String) = accounts
    override suspend fun loadPilgrims(settingsJson: String, tab: String): TabPreview {
        previewCalls += settingsJson to tab
        previewError?.let { throw it }
        return preview
    }
}

/** Engine that plays a scripted transcript, optionally waiting for a gate (to test Stop). */
private class FakeEngine(
    var lines: List<String> = emptyList(),
    var code: Int = 0,
    var gate: CompletableDeferred<Unit>? = null,
    var onCancelCode: Int = 130,
) : Engine {
    val requests = Collections.synchronizedList(mutableListOf<EngineRequest>())
    @Volatile var cancelled = false
    var whenLines: List<String> = emptyList()
    var whenCode: Int = 0
    var loginCode: Int? = null
    var onLogin: () -> Unit = {}
    override suspend fun run(request: EngineRequest, onLine: (String) -> Unit): Int {
        requests += request
        if (request.mode == EngineMode.WHEN) {
            whenLines.forEach(onLine)
            return whenCode
        }
        if (request.mode == EngineMode.LOGIN) {
            onLogin()
            lines.forEach(onLine)
            return loginCode ?: code
        }
        lines.forEach(onLine)
        val g = gate
        if (g != null) {
            g.await()
            if (cancelled) {
                onLine("Stopped. If an attempt file exists, check TTD history before another attempt.")
                return onCancelCode
            }
        }
        return code
    }
    override fun cancel() {
        cancelled = true
        gate?.complete(Unit)
    }
}

class RunControllerTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private lateinit var scope: CoroutineScope
    private lateinit var appsScript: FakeAppsScript
    private lateinit var details: FakeLoginDetails
    private lateinit var storage: InMemorySessionStorage
    private lateinit var engine: FakeEngine
    private lateinit var markerDir: File
    private lateinit var logRoot: File
    private lateinit var schedules: InMemoryScheduleStore
    private var nowMs = java.time.Instant.parse("2026-11-11T03:30:00Z").toEpochMilli() // 09:00:00 IST
    private var settings = AppSettings(
        sheetDoc = "DOC", tabs = mapOf("A1" to 0L), webapp = "http://apps/exec", loginDetailsWebapp = "http://details/exec",
    )

    @Before
    fun setUp() {
        scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        appsScript = FakeAppsScript()
        details = FakeLoginDetails()
        storage = InMemorySessionStorage(SESSION)
        engine = FakeEngine()
        markerDir = tmp.newFolder("markers")
        logRoot = tmp.newFolder("logs")
        schedules = InMemoryScheduleStore()
        nowMs = java.time.Instant.parse("2026-11-11T03:30:00Z").toEpochMilli()
    }

    @After
    fun tearDown() = scope.cancel()

    private fun controller(
        accounts: List<Account> = listOf(Account("a@x.com", PASSWORD)),
        eng: Engine = engine,
        sheets: SheetsGateway = FakeSheets(accounts),
    ) = RunController(
        engine = eng,
        appsScript = appsScript,
        loginDetails = details,
        sheets = sheets,
        sessionStorage = storage,
        settings = { settings },
        runLogs = RunLogStore(logRoot),
        markers = MarkerArchive(markerDir, logRoot),
        scope = scope,
        hostname = { "pixel-8" },
        clock = { nowMs },
        scheduleStore = schedules,
    )

    @Test
    fun loadPreviewReturnsThePilgrimsOfAKnownTabWithoutTouchingTheEngine() = runBlocking {
        val sheets = FakeSheets(emptyList())
        val p = controller(sheets = sheets).loadPreview("A1")
        assertEquals("Asha", p.pilgrims.single().name)
        assertEquals("a@okbank", p.upi)
        assertEquals("A1", sheets.previewCalls.single().second)
        assertTrue(engine.requests.isEmpty())
    }

    @Test
    fun loadPreviewRejectsAnUnknownTabAndPropagatesGatewayFailures() = runBlocking {
        val sheets = FakeSheets(emptyList())
        val c = controller(sheets = sheets)
        try {
            c.loadPreview("ZZ")
            org.junit.Assert.fail("expected failure")
        } catch (e: IllegalArgumentException) {
            assertEquals("invalid tab: 'ZZ'", e.message)
        }
        assertTrue(sheets.previewCalls.isEmpty())
        sheets.previewError = java.io.IOException("sheet down")
        try {
            c.loadPreview("A1")
            org.junit.Assert.fail("expected failure")
        } catch (e: java.io.IOException) {
            assertEquals("sheet down", e.message)
        }
    }

    private val params = StartParams(username = "a@x.com", tab = "A1", tickets = 2)

    @Test
    fun startRunsTheEngineOnceWithPasswordOnlyInTheRequestAndWritesTheTranscript() = runBlocking {
        val c = controller()
        engine.lines = listOf(
            "[02] 15:00:00.000 Logging in as a@x.com (POST /v1/authenticate)...",
            "     -> Login OK. Authenticated as userId 7.",
        )
        assertTrue(c.start(params).ok)
        c.awaitIdle()
        assertEquals(1, engine.requests.size)
        val req = engine.requests[0]
        assertEquals(EngineMode.RUN, req.mode)
        assertEquals(PASSWORD, req.password)
        assertFalse(req.toString().contains(PASSWORD))
        val st = c.state.value
        assertTrue(st.finished && !st.running)
        assertEquals(0, st.exitCode)
        assertEquals("userId 7", st.summary.steps[0].detail)
        assertEquals("pending", st.summary.result.status)
        val logs = RunLogStore(logRoot).list()
        assertEquals(1, logs.size)
        assertTrue(RunLogStore(logRoot).read(logs[0].name)!!.contains("Login OK"))
        assertFalse(st.toString().contains(PASSWORD))
    }

    @Test
    fun startIsGatedOnAMatchingSessionAndKnownAccount() = runBlocking {
        storage.writeSession(SESSION.replace("a@x.com", "other@x.com"))
        assertEquals(OpResultOf("Log in as this username before starting."), c1().start(params).asPair())
        storage.clearSession()
        assertEquals(OpResultOf("Log in as this username before starting."), c1().start(params).asPair())
        storage.writeSession(SESSION)
        assertEquals(OpResultOf("unknown username"), controller(accounts = emptyList()).start(params).asPair())
        assertEquals(
            OpResultOf("no password configured for that username in the Usernames sheet"),
            controller(accounts = listOf(Account("a@x.com", ""))).start(params).asPair(),
        )
        assertEquals(OpResultOf("invalid tab: 'ZZ'"), c1().start(params.copy(tab = "ZZ")).asPair())
        assertEquals(OpResultOf("invalid bank: 'PAYTM'"), c1().start(params.copy(gateway = "PAYTM")).asPair())
        assertEquals(
            OpResultOf("Retry times must be an integer between 1 and 100"),
            c1().start(params.copy(continueRaceCount = 0)).asPair(),
        )
        assertTrue(engine.requests.isEmpty())
    }

    private fun c1() = controller()
    private fun OpResultOf(error: String) = false to error
    private fun OpResult.asPair() = ok to error

    @Test
    fun aSecondStartWhileRunningIsRefusedAndStopCancelsCleanly() = runBlocking {
        engine.gate = CompletableDeferred()
        val c = controller()
        assertTrue(c.lock("a@x.com").ok)
        assertTrue(c.start(params).ok)
        assertEquals(false to "a run is already in progress", c.start(params).let { it.ok to it.error })
        assertTrue(c.stop().ok)
        c.awaitIdle()
        assertEquals(1, engine.requests.size)
        val st = c.state.value
        assertEquals(130, st.exitCode)
        assertEquals("stopped", st.summary.result.status)
        assertNull(c.lockState.get())
        assertEquals(1, appsScript.calls.count { it == "unlock:a@x.com" })
        assertEquals(false to "no run is in progress", c.stop().let { it.ok to it.error })
    }

    @Test
    fun bookedHookFiresOnceOnPaymentCompletionAndThenNoUnlock() = runBlocking {
        val c = controller()
        assertTrue(c.lock("a@x.com").ok)
        engine.lines = listOf(
            "Payment completion observed. Darshan receipt remains independently unverified.",
            "Payment completion observed. Darshan receipt remains independently unverified.",
        )
        assertTrue(c.start(params).ok)
        c.awaitIdle()
        assertEquals(listOf("lock:a@x.com", "booked:a@x.com:0"), appsScript.calls.toList())
        assertEquals("success", c.state.value.summary.result.status)
        assertNull(c.lockState.get())
    }

    @Test
    fun runEndUnlocksOnceAndAppendsExactlyOneLoginDetailsRowEvenOnFailure() = runBlocking {
        val c = controller()
        assertTrue(c.lock("a@x.com").ok)
        engine.lines = listOf("STOPPED: TTD rejected the booking; payment was not initiated.")
        engine.code = 2
        assertTrue(c.start(params).ok)
        c.awaitIdle()
        assertEquals(1, appsScript.calls.count { it.startsWith("unlock:") })
        assertEquals(0, appsScript.calls.count { it.startsWith("booked:") })
        assertEquals(1, details.rows.size)
        val row = details.rows[0]
        assertEquals("pixel-8", row.hostname)
        assertEquals("a@x.com", row.username)
        assertEquals(PASSWORD, row.password)
        assertEquals(2, row.tickets)
        assertEquals("failed", c.state.value.summary.result.status)
    }

    @Test
    fun anEngineCrashIsReportedWithoutARetry() = runBlocking {
        val c = controller(eng = object : Engine {
            var runs = 0
            override suspend fun run(request: EngineRequest, onLine: (String) -> Unit): Int {
                runs++
                assertEquals(1, runs)
                throw IllegalStateException("boom $PASSWORD")
            }
            override fun cancel() {}
        })
        assertTrue(c.start(params).ok)
        c.awaitIdle()
        val st = c.state.value
        assertEquals(1, st.exitCode)
        assertEquals("failed", st.summary.result.status)
        assertFalse(st.lines.joinToString("\n").contains(PASSWORD))
        assertFalse(c.isRunning)
    }

    @Test
    fun markersAreArchivedBeforeEachRun() = runBlocking {
        File(markerDir, MarkerArchive.ATTEMPT).writeText("{}")
        assertTrue(controller().start(params).ok)
        assertFalse(File(markerDir, MarkerArchive.ATTEMPT).exists())
        assertEquals(1, File(logRoot, "attempt").listFiles()!!.size)
    }

    @Test
    fun loginRunsTheEngineWithTheSheetPasswordAndReportsFailuresFromTheLastLine() = runBlocking {
        val c = controller()
        engine.lines = listOf("Login OK. Authenticated as userId 7.")
        val ok = c.login("a@x.com")
        assertTrue(ok.ok)
        assertEquals(EngineMode.LOGIN, engine.requests[0].mode)
        assertEquals(PASSWORD, engine.requests[0].password)
        assertEquals("a@x.com", ok.session!!.username)
        engine.lines = listOf("STOPPED: Login failed: bad credentials")
        engine.code = 2
        val bad = c.login("a@x.com")
        assertEquals(false to "STOPPED: Login failed: bad credentials", bad.ok to bad.error)
        assertEquals("unknown username", controller(accounts = emptyList()).login("a@x.com").error)
    }

    @Test
    fun logoutIsRefusedDuringARunAndOtherwiseClearsTheSession() = runBlocking {
        engine.gate = CompletableDeferred()
        val c = controller()
        assertTrue(c.start(params).ok)
        assertEquals("Stop the run before logging out.", c.logout().error)
        c.stop()
        c.awaitIdle()
        assertTrue(c.logout().ok)
        assertNull(c.session())
    }

    @Test
    fun keepAliveMapsExitCodes() = runBlocking {
        val c = controller()
        engine.code = 0
        assertTrue(c.keepSessionAlive().ok)
        engine.code = 4
        val expired = c.keepSessionAlive()
        assertTrue(expired.expired)
        assertNull(c.session())
        assertEquals("no-session", c.keepSessionAlive().reason)
        assertTrue(engine.requests.all { it.mode == EngineMode.KEEPALIVE && it.password == null })
    }

    @Test
    fun lockSwapReleasesThePreviousUsernameAndReportsAlreadyLocked() = runBlocking {
        val c = controller()
        assertTrue(c.lock("a@x.com").ok)
        assertTrue(c.lock("b@x.com").ok)
        assertEquals(listOf("lock:a@x.com", "unlock:a@x.com", "lock:b@x.com"), appsScript.calls.toList())
        assertEquals("b@x.com", c.lockState.get())
        appsScript.lockResult = LockResult(false, "already_locked")
        assertEquals("already_locked", c.lock("c@x.com").error)
        // As in the dashboard, the previous reservation was already released before the attempt.
        assertNull(c.lockState.get())
        assertEquals("unlock:b@x.com", appsScript.calls.last { it.startsWith("unlock:") })
        assertTrue(c.unlock().ok)
    }

    @Test
    fun keepAliveSchedulerPingsOnlyWhenIdleAndStale() = runBlocking {
        var running = false
        var session: SessionMeta? = SessionMeta("a", "1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z")
        var pings = 0
        val now = java.time.Instant.parse("2026-01-01T00:07:00Z").toEpochMilli()
        val ka = SessionKeepAlive(
            isRunning = { running },
            readSession = { session },
            keepAlive = { pings++; KeepAliveResult(true, ok = true) },
            now = { now },
        )
        assertEquals("fresh", ka.tick().reason)
        val later = SessionKeepAlive({ running }, { session }, { pings++; KeepAliveResult(true, ok = true) }, now = { now + 61_000 })
        assertTrue(later.tick().ran)
        running = true
        assertEquals("running", later.tick().reason)
        running = false
        session = null
        assertEquals("no-session", later.tick().reason)
        assertEquals(1, pings)
        session = SessionMeta("a", "1", null, "garbage")
        assertTrue(later.tick().ran)
    }

    // ---- scheduled start (now = 09:00:00 IST)

    private fun releaseAt(hhmmss: String) = listOf("Server-reported quota release time: $hhmmss IST.")

    @Test
    fun farReleaseIsScheduledAndPersistedWithoutStartingTheEngineRun() = runBlocking {
        val c = controller()
        engine.whenLines = releaseAt("17:30:00") // 8.5 h out
        val o = c.startOrSchedule(params) as StartOutcome.Scheduled
        val release = java.time.Instant.parse("2026-11-11T12:00:00Z").toEpochMilli()
        assertEquals(release, o.schedule.releaseEpochMs)
        assertEquals(release - 30 * 60_000, o.schedule.fireAtMs)
        assertEquals(o.schedule, schedules.read())
        assertEquals(o.schedule, c.scheduled.value)
        assertEquals(listOf(EngineMode.WHEN), engine.requests.map { it.mode })
        assertFalse(c.isRunning)
        assertEquals("no run state change while waiting", 0, c.state.value.runId)
        assertFalse("no password or token in the stored schedule", schedules.read()!!.toJson().let { it.contains(PASSWORD) || it.contains("tok-SECRET") })
    }

    @Test
    fun nearReleaseMissingLineOrFailedLookupStartTheRunNow() = runBlocking {
        for ((lines, code) in listOf(releaseAt("12:00:00") to 0, emptyList<String>() to 0, releaseAt("17:30:00") to 1)) {
            engine.requests.clear()
            engine.whenLines = lines
            engine.whenCode = code
            val c = controller()
            assertEquals(StartOutcome.Started, c.startOrSchedule(params))
            c.awaitIdle()
            assertEquals(listOf(EngineMode.WHEN, EngineMode.RUN), engine.requests.map { it.mode })
            assertNull(schedules.read())
        }
    }

    @Test
    fun farReleaseWithoutExactAlarmPermissionSchedulesAndStartsNothing() = runBlocking {
        val c = controller()
        engine.whenLines = releaseAt("17:30:00")
        assertTrue(c.startOrSchedule(params, canSchedule = false) is StartOutcome.NeedsExactAlarm)
        assertNull(schedules.read())
        assertEquals(listOf(EngineMode.WHEN), engine.requests.map { it.mode })
    }

    @Test
    fun cancelClearsTheScheduleAndReleasesTheReservation() = runBlocking {
        val c = controller()
        assertTrue(c.lock("a@x.com").ok)
        engine.whenLines = releaseAt("17:30:00")
        c.startOrSchedule(params)
        assertEquals("a start is already scheduled", (c.startOrSchedule(params) as StartOutcome.Failed).error)
        assertFalse("logout is refused while scheduled", c.logout().ok)
        assertTrue(c.cancelScheduled().ok)
        assertNull(schedules.read())
        assertNull(c.scheduled.value)
        assertTrue(appsScript.calls.contains("unlock:a@x.com"))
        assertFalse("nothing fires after cancel", c.fireScheduled().ok)
        assertTrue(engine.requests.none { it.mode == EngineMode.RUN })
    }

    @Test
    fun fireStartsExactlyOnceAndASecondFireDoesNothing() = runBlocking {
        val c = controller()
        engine.whenLines = releaseAt("17:30:00")
        c.startOrSchedule(params)
        assertTrue(c.fireScheduled().ok)
        c.awaitIdle()
        assertFalse("second alarm is a no-op", c.fireScheduled().ok)
        assertEquals(1, engine.requests.count { it.mode == EngineMode.RUN })
        assertEquals(0, engine.requests.count { it.mode == EngineMode.LOGIN })
        assertNull(schedules.read())
        assertEquals(PASSWORD, engine.requests.last { it.mode == EngineMode.RUN }.password)
    }

    @Test
    fun fireWithAnExpiredSessionLogsInOnceThenStarts() = runBlocking {
        val c = controller()
        engine.whenLines = releaseAt("17:30:00")
        c.startOrSchedule(params)
        storage.clearSession() // keep-alive saw exit 4
        engine.onLogin = { storage.writeSession(SESSION) } // the login engine writes the new session
        assertTrue(c.fireScheduled().ok)
        c.awaitIdle()
        assertEquals(listOf(EngineMode.WHEN, EngineMode.LOGIN, EngineMode.RUN), engine.requests.map { it.mode })
    }

    @Test
    fun fireWhoseLoginFailsStartsNoRunAndReleasesTheReservation() = runBlocking {
        val c = controller()
        assertTrue(c.lock("a@x.com").ok)
        engine.whenLines = releaseAt("17:30:00")
        c.startOrSchedule(params)
        storage.clearSession()
        engine.loginCode = 1
        assertFalse(c.fireScheduled().ok)
        assertTrue(engine.requests.none { it.mode == EngineMode.RUN })
        assertTrue(appsScript.calls.contains("unlock:a@x.com"))
    }

    @Test
    fun bookingPostFlagIsSetAtTheWinnerLineAndStaysSetForTheRun() = runBlocking {
        val c = controller()
        val gate = CompletableDeferred<Unit>()
        engine.gate = gate
        engine.lines = listOf("Racing 2 concurrent /dms/continue requests.")
        assertTrue(c.start(params).ok)
        kotlinx.coroutines.delay(150)
        assertFalse(c.state.value.bookingPostSent)
        assertFalse(isBookingPostLine("Racing 2 concurrent /dms/continue requests."))
        assertTrue(isBookingPostLine("     -> /dms/continue racer 1 WON in 212 ms."))
        assertTrue(isBookingPostLine("Booking POST sent 1.20 ms after the nonce arrived."))
        engine.lines = emptyList()
        c.stop()
        c.awaitIdle()
        assertFalse("flag reflects only the lines seen", c.state.value.bookingPostSent)
        // A second run whose output reaches the winner line sets it and keeps it through the end of the run.
        engine.gate = null
        engine.lines = listOf("/dms/continue racer 1 WON in 212 ms.")
        assertTrue(c.start(params).ok)
        c.awaitIdle()
        assertTrue(c.state.value.bookingPostSent)
    }
}
