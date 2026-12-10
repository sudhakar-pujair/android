package com.srivani.booking.domain

import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.AppsScript
import com.srivani.booking.data.AppsScriptUser
import com.srivani.booking.data.LoginDetails
import com.srivani.booking.data.LoginDetailsRow
import com.srivani.booking.data.MarkerArchive
import com.srivani.booking.data.RunLogStore
import com.srivani.booking.data.SessionMeta
import com.srivani.booking.data.SessionStorage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** The engine prints this line only when payment completion is observed: the booking-success signal. */
const val BOOKING_SUCCESS_MARKER = "Payment completion observed."

/**
 * True for the engine output at or right after the single booking POST: the winning /dms/continue racer
 * line (printed just before the POST leaves) and "Booking POST sent". From here a run must not be cancelled.
 */
fun isBookingPostLine(line: String): Boolean =
    (line.contains("/dms/continue racer ") && line.contains(" WON in ")) || line.contains("Booking POST sent")

data class OpResult(val ok: Boolean, val error: String? = null)

data class LoginResult(val ok: Boolean, val error: String? = null, val session: SessionMeta? = null)

data class RunUiState(
    val running: Boolean = false,
    val finished: Boolean = false,
    val exitCode: Int? = null,
    val runId: Int = 0,
    val lines: List<String> = emptyList(),
    /** Coarse and monotonic per run: set when the engine output reaches the booking POST. */
    val bookingPostSent: Boolean = false,
    /** True for a booking run (set by [RunController.start]); false for a login-only engine run. */
    val booking: Boolean = false,
    val summary: RunSnapshot = RunSummary().snapshot(),
)

/**
 * Orchestrates login, reservation (lock), a booking run and the run-end hooks. Port of the
 * dashboard's run.js (`startRun`, `attachReader`, `startLogin`, `keepSessionAlive`) and the
 * `/lock`, `/unlock`, `/start`, `/stop`, `/logout` routes.
 *
 * Invariants: the engine is invoked exactly once per [start] and never retried (the engine sends the
 * booking POST at most once); the password is handed to the engine and the Login Details row only,
 * never logged or stored; the run-end Login Details append and the unlock each happen at most once per run.
 */
class RunController(
    private val engine: Engine,
    private val appsScript: AppsScript,
    private val loginDetails: LoginDetails,
    private val sheets: SheetsGateway,
    private val sessionStorage: SessionStorage,
    private val settings: suspend () -> AppSettings,
    private val runLogs: RunLogStore,
    private val markers: MarkerArchive,
    private val scope: CoroutineScope,
    val lockState: LockState = LockState(),
    private val hostname: () -> String = { "" },
    private val clock: () -> Long = System::currentTimeMillis,
    private val scheduleStore: ScheduleStore = InMemoryScheduleStore(),
) {
    private enum class Activity { NONE, STARTING, RUN, LOGIN, KEEPALIVE, WHEN }

    private val gate = Any()
    private var activity = Activity.NONE
    private var activityJob: Job? = null
    private val background = mutableListOf<Job>()

    private val summary = RunSummary()
    private val _state = MutableStateFlow(RunUiState())
    val state: StateFlow<RunUiState> = _state

    private val _scheduled = MutableStateFlow(scheduleStore.read())

    /** The start waiting for its alarm, if any. */
    val scheduled: StateFlow<ScheduledStart?> = _scheduled

    /** Re-read the persisted schedule (it may have been fired, cleared at boot or changed by another process start). */
    fun refreshSchedule() {
        _scheduled.value = scheduleStore.read()
    }

    private val stateLock = Any()

    val isRunning: Boolean get() = synchronized(gate) { activity == Activity.RUN || activity == Activity.STARTING }

    fun session(): SessionMeta? = SessionMeta.read(sessionStorage)

    // ---- usernames / reservation ----

    /** Non-locked usernames from the Apps Script web app (passwords already stripped). */
    suspend fun listUsernames(): List<AppsScriptUser> {
        val url = settings().webapp?.takeIf { it.isNotBlank() } ?: error("username reservation is not configured")
        return appsScript.list(url)
    }

    /** Reserve `username` (releasing a different one this app held). */
    suspend fun lock(username: String): OpResult {
        val name = username.trim()
        if (name.isEmpty()) return OpResult(false, "select a username")
        val url = settings().webapp?.takeIf { it.isNotBlank() }
            ?: return OpResult(false, "username reservation is not configured")
        val previous = lockState.get()
        if (previous != null && previous != name) {
            try {
                appsScript.unlock(url, previous)
            } catch (_: Exception) {
                // best effort
            }
            lockState.clear()
        }
        val result = try {
            appsScript.lock(url, name)
        } catch (_: Exception) {
            return OpResult(false, "lock failed")
        }
        if (result.ok) {
            lockState.set(name)
            return OpResult(true)
        }
        return OpResult(false, if (result.error == "already_locked") "already_locked" else "lock failed")
    }

    /** Release this app's own reservation (idempotent). */
    suspend fun unlock(): OpResult {
        val locked = lockState.get() ?: return OpResult(true)
        val url = settings().webapp?.takeIf { it.isNotBlank() }
            ?: return OpResult(false, "username reservation is not configured")
        return try {
            appsScript.unlock(url, locked)
            lockState.clear()
            OpResult(true)
        } catch (_: Exception) {
            OpResult(false, "unlock failed")
        }
    }

    // ---- login / logout / keep-alive ----

    suspend fun login(username: String): LoginResult {
        val name = username.trim()
        if (name.isEmpty()) return LoginResult(false, "select a username")
        val cfg = settings()
        val doc = cfg.sheetDoc ?: return LoginResult(false, "could not read the Usernames sheet")
        val account = try {
            sheets.loadUsernames(doc).find { it.username == name }
        } catch (_: Exception) {
            return LoginResult(false, "could not read the Usernames sheet")
        } ?: return LoginResult(false, "unknown username")
        if (account.password.isEmpty()) return LoginResult(false, "no password configured for that username")

        stopKeepAliveForForeground()
        synchronized(gate) {
            when (activity) {
                Activity.RUN, Activity.STARTING -> return LoginResult(false, "a run is already in progress")
                Activity.LOGIN -> return LoginResult(false, "a login is already in progress")
                else -> activity = Activity.LOGIN
            }
        }
        resetStream()
        val tail = ArrayDeque<String>()
        val code = try {
            engine.run(EngineRequest(EngineMode.LOGIN, cfg.toEngineSettingsJson(), name, account.password, null)) { line ->
                appendLine(line)
                if (line.isNotBlank()) {
                    tail.addLast(line.trim())
                    if (tail.size > 20) tail.removeFirst()
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            1
        } finally {
            synchronized(gate) { activity = Activity.NONE }
        }
        _state.value = _state.value.copy(running = false, finished = true, exitCode = code)
        if (code == 0) return LoginResult(true, null, session())
        return LoginResult(false, tail.lastOrNull() ?: "TTD login exited with code $code")
    }

    suspend fun logout(): OpResult {
        if (isRunning) return OpResult(false, "Stop the run before logging out.")
        if (scheduleStore.read() != null) return OpResult(false, "Cancel the scheduled start before logging out.")
        stopKeepAliveForForeground()
        val busy = synchronized(gate) { activity == Activity.LOGIN }
        if (busy) {
            engine.cancel()
            waitIdle(10_000)
        }
        return if (sessionStorage.clearSession()) OpResult(true) else OpResult(false, "could not clear the saved TTD session")
    }

    /** One keep-alive ping (see [SessionKeepAlive]). Exit 4 means TTD rejected the session: it is cleared. */
    suspend fun keepSessionAlive(): KeepAliveResult {
        synchronized(gate) {
            if (activity != Activity.NONE) return KeepAliveResult(false, "busy")
            if (session() == null) return KeepAliveResult(false, "no-session")
            activity = Activity.KEEPALIVE
        }
        val cfg = settings()
        val meta = session()
        val code = try {
            engine.run(EngineRequest(EngineMode.KEEPALIVE, cfg.toEngineSettingsJson(), meta?.username ?: "", null, null)) { }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            1
        } finally {
            synchronized(gate) { activity = Activity.NONE }
        }
        return when (code) {
            0 -> KeepAliveResult(true, ok = true)
            4 -> {
                sessionStorage.clearSession()
                KeepAliveResult(true, expired = true)
            }
            else -> KeepAliveResult(true)
        }
    }

    // ---- scheduled start ----

    /**
     * Runs the engine's read-only `--when` and returns the quota release time as epoch millis, or null
     * when the engine is busy, fails, or reports no release time. Never starts a booking.
     */
    suspend fun fetchReleaseEpochMs(p: StartParams): Long? {
        stopKeepAliveForForeground()
        synchronized(gate) {
            if (activity != Activity.NONE) return null
            activity = Activity.WHEN
        }
        var hhmmss: String? = null
        val code = try {
            engine.run(EngineRequest(EngineMode.WHEN, settings().toEngineSettingsJson(), p.username.trim(), null, p)) { line ->
                StartPlanner.parseReleaseLine(line)?.let { hhmmss = it }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            1
        } finally {
            synchronized(gate) { activity = Activity.NONE }
        }
        if (code != 0) return null
        return hhmmss?.let { StartPlanner.releaseEpochMs(it, clock()) }
    }

    /**
     * Start now when the release is near (or unknown), otherwise persist a [ScheduledStart] for the caller
     * to arm. With [canSchedule] false (no exact-alarm permission) a far release schedules nothing and
     * starts nothing. The engine is invoked at most once per start; nothing here repeats a booking POST.
     */
    suspend fun startOrSchedule(p: StartParams, canSchedule: Boolean = true): StartOutcome {
        validate(p)?.let { return StartOutcome.Failed(it) }
        val cfg = settings()
        val leadMs = cfg.leadSeconds * 1000L
        val thresholdMs = cfg.thresholdSeconds * 1000L
        if (leadMs >= thresholdMs) return StartOutcome.Failed("Wake-up lead must be shorter than the schedule threshold")
        val username = p.username.trim()
        if (cfg.tabs?.containsKey(p.tab) != true) return StartOutcome.Failed("invalid tab: '${p.tab}'")
        if (username.isEmpty()) return StartOutcome.Failed("select a username")
        if (session()?.matches(username) != true) return StartOutcome.Failed("Log in as this username before starting.")
        if (scheduleStore.read() != null) return StartOutcome.Failed("a start is already scheduled")
        val release = if (cfg.startMode == com.srivani.booking.data.StartMode.IMMEDIATE) null else fetchReleaseEpochMs(p)
        val now = clock()
        return when (val plan = StartPlanner.plan(now, release, thresholdMs, leadMs)) {
            StartPlan.Immediate -> start(p).let { if (it.ok) StartOutcome.Started else StartOutcome.Failed(it.error ?: "could not start") }
            is StartPlan.Scheduled -> {
                if (!canSchedule) return StartOutcome.NeedsExactAlarm(plan.fireAtMs, release!!)
                val s = ScheduledStart(
                    username, p.tab, p.noNtp, p.showAadhaar, p.gateway, p.quotaRefresh, p.continueParallel, p.tickets,
                    releaseEpochMs = release!!, fireAtMs = plan.fireAtMs,
                )
                scheduleStore.write(s)
                _scheduled.value = s
                StartOutcome.Scheduled(s)
            }
        }
    }

    /**
     * Called by the start alarm: take the persisted schedule (exactly once), log in again when the session
     * is gone, then [start]. A failure releases the username reservation.
     */
    suspend fun fireScheduled(): OpResult {
        val s = scheduleStore.take() ?: return OpResult(false, "no scheduled start")
        _scheduled.value = null
        if (session()?.matches(s.username) != true) {
            val r = login(s.username)
            if (!r.ok) {
                unlock()
                return OpResult(false, "Scheduled start could not log in: ${r.error}")
            }
        }
        val r = start(s.toParams())
        if (!r.ok) unlock()
        return r
    }

    /** Drop the schedule and release the username reservation (the caller cancels the alarms). */
    suspend fun cancelScheduled(): OpResult {
        scheduleStore.clear()
        _scheduled.value = null
        return unlock()
    }

    // ---- preview ----

    /** Pilgrims and UPI of [tab] from the sheet. Does not touch the engine state machine. Throws on failure. */
    suspend fun loadPreview(tab: String): TabPreview {
        val cfg = settings()
        if (cfg.tabs?.containsKey(tab) != true) throw IllegalArgumentException("invalid tab: '$tab'")
        return sheets.loadPilgrims(cfg.toEngineSettingsJson(), tab)
    }

    // ---- run ----

    /** Validate, reserve the engine, and start the run in the background. Returns once it has started. */
    suspend fun start(p: StartParams): OpResult {
        validate(p)?.let { return OpResult(false, it) }
        stopKeepAliveForForeground()
        synchronized(gate) {
            when (activity) {
                Activity.RUN, Activity.STARTING -> return OpResult(false, "a run is already in progress")
                Activity.LOGIN -> return OpResult(false, "TTD login is in progress")
                else -> activity = Activity.STARTING
            }
        }
        var launched = false
        try {
            val cfg = settings()
            if (cfg.tabs?.containsKey(p.tab) != true) return OpResult(false, "invalid tab: '${p.tab}'")
            val username = p.username.trim()
            if (username.isEmpty()) return OpResult(false, "select a username")
            if (session()?.matches(username) != true) return OpResult(false, "Log in as this username before starting.")
            val doc = cfg.sheetDoc ?: return OpResult(false, "could not read the Usernames sheet")
            val account = try {
                sheets.loadUsernames(doc).find { it.username == username }
            } catch (_: Exception) {
                return OpResult(false, "could not read the Usernames sheet")
            } ?: return OpResult(false, "unknown username")
            if (account.password.isEmpty()) {
                return OpResult(false, "no password configured for that username in the Usernames sheet")
            }

            markers.archive()
            val log = runLogs.open(clock())
            resetStream(booking = true)
            summary.start(clock())
            publishSummary(running = true)
            val request = EngineRequest(EngineMode.RUN, cfg.toEngineSettingsJson(), username, account.password, p)
            val webapp = cfg.webapp?.takeIf { it.isNotBlank() }
            val loginDetailsUrl = cfg.loginDetailsWebapp?.takeIf { it.isNotBlank() }
            val job = scope.launch {
                runBody(request, account.password, p, log, webapp, loginDetailsUrl)
            }
            synchronized(gate) {
                activity = Activity.RUN
                activityJob = job
            }
            launched = true
            return OpResult(true)
        } finally {
            if (!launched) synchronized(gate) { if (activity == Activity.STARTING) activity = Activity.NONE }
        }
    }

    private suspend fun runBody(
        request: EngineRequest,
        password: String,
        p: StartParams,
        log: com.srivani.booking.data.RunLogWriter,
        webapp: String?,
        loginDetailsUrl: String?,
    ) {
        var bookedFired = false
        var code = 1
        try {
            code = try {
                engine.run(request) { line ->
                    log.write(line)
                    appendLine(line, feedSummary = true)
                    if (!bookedFired && line.contains(BOOKING_SUCCESS_MARKER)) {
                        val locked = lockState.get()
                        if (locked != null && webapp != null) {
                            bookedFired = true
                            lockState.clear()
                            launchBackground { appsScript.booked(webapp, locked, 0) }
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                val msg = "STOPPED: the engine could not run"
                log.write(msg)
                appendLine(msg, feedSummary = true)
                1
            }
        } finally {
            withContext(NonCancellable) {
                log.close()
                synchronized(stateLock) {
                    summary.finish(code)
                    _state.value = _state.value.copy(
                        running = false,
                        finished = true,
                        exitCode = code,
                        summary = summary.snapshot(),
                    )
                }
                synchronized(gate) {
                    activity = Activity.NONE
                    activityJob = null
                }
                // Exactly one Login Details row per run, whatever the outcome; then release the username
                // if it is still held (the run did not end in a confirmed booking).
                val ends = mutableListOf<Job>()
                if (loginDetailsUrl != null) {
                    ends += scope.launch {
                        try {
                            loginDetails.append(
                                loginDetailsUrl,
                                LoginDetailsRow(hostname(), p.username.trim(), password, p.tickets),
                            )
                        } catch (_: Exception) {
                            // best effort; the message never carries the password
                        }
                    }
                }
                val locked = lockState.takeAndClear()
                if (locked != null && webapp != null) {
                    ends += scope.launch {
                        try {
                            appsScript.unlock(webapp, locked)
                        } catch (_: Exception) {
                            // best effort
                        }
                    }
                }
                ends.forEach { track(it) }
                ends.joinAll()
            }
        }
    }

    /** Stop the run in progress (and release the reservation, as the dashboard's /stop does). */
    suspend fun stop(): OpResult {
        val job = synchronized(gate) {
            if (activity != Activity.RUN) return OpResult(false, "no run is in progress")
            activityJob
        }
        engine.cancel()
        withTimeoutOrNull(10_000) { job?.join() }
        val locked = lockState.takeAndClear()
        val url = settings().webapp?.takeIf { it.isNotBlank() }
        if (locked != null && url != null) {
            try {
                appsScript.unlock(url, locked)
            } catch (_: Exception) {
                // best effort
            }
        }
        return OpResult(true)
    }

    /** Waits for run-end hooks (booked / unlock / Login Details) to finish. */
    suspend fun awaitIdle() {
        activityJob?.join()
        val jobs = synchronized(background) { background.toList() }
        jobs.joinAll()
    }

    // ---- internals ----

    private fun validate(p: StartParams): String? {
        p.continueRaceCount?.let { if (it < 1 || it > 100) return "Retry times must be an integer between 1 and 100" }
        p.continueLeadMs?.let { if (it < 0 || it > 10000) return "continue lead (ms) must be an integer between 0 and 10000" }
        p.gateway?.let { if (it !in ALLOWED_GATEWAYS) return "invalid bank: '$it'" }
        p.quotaRefreshSeconds?.let {
            if (p.quotaRefresh && (it < 1 || it > 600)) return "Quota refresh (s) must be an integer between 1 and 600"
        }
        return null
    }

    private fun launchBackground(block: suspend () -> Unit) {
        track(
            scope.launch {
                try {
                    block()
                } catch (_: Exception) {
                    // best effort
                }
            },
        )
    }

    private fun track(job: Job) {
        synchronized(background) {
            background.removeAll { it.isCompleted }
            background += job
        }
    }

    private suspend fun stopKeepAliveForForeground() {
        val busy = synchronized(gate) { activity == Activity.KEEPALIVE }
        if (busy) {
            engine.cancel()
            waitIdle(10_000)
        }
    }

    private suspend fun waitIdle(timeoutMs: Long) {
        withTimeoutOrNull(timeoutMs) {
            while (synchronized(gate) { activity != Activity.NONE }) kotlinx.coroutines.delay(20)
        }
    }

    private fun resetStream(booking: Boolean = false) {
        synchronized(stateLock) {
            _state.value = _state.value.copy(
                running = true,
                finished = false,
                exitCode = null,
                runId = _state.value.runId + 1,
                lines = emptyList(),
                bookingPostSent = false,
                booking = booking,
            )
        }
    }

    private fun publishSummary(running: Boolean) {
        synchronized(stateLock) {
            _state.value = _state.value.copy(running = running, summary = summary.snapshot())
        }
    }

    private fun appendLine(line: String, feedSummary: Boolean = false) {
        synchronized(stateLock) {
            if (feedSummary) summary.feed(line)
            val lines = _state.value.lines.let { if (it.size >= MAX_LINES) it.drop(it.size - MAX_LINES + 1) else it }
            _state.value = _state.value.copy(
                lines = lines + line,
                bookingPostSent = _state.value.bookingPostSent || (feedSummary && isBookingPostLine(line)),
                summary = if (feedSummary) summary.snapshot() else _state.value.summary,
            )
        }
    }

    companion object {
        val ALLOWED_GATEWAYS = listOf("UNION", "ICICI", "HDFC")
        const val MAX_LINES = 5000
    }
}
