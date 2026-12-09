package com.srivani.booking.domain

enum class EngineMode(val wire: String) {
    RUN("run"), LOGIN("login"), KEEPALIVE("keepalive"), WHEN("when"), CHECK("check"),
}

/** Options of a booking run (the dashboard's start body). */
data class StartParams(
    val username: String,
    val tab: String,
    val noNtp: Boolean = false,
    val showAadhaar: Boolean = false,
    val continueRaceCount: Int? = null,
    val gateway: String? = "UNION",
    val continueLeadMs: Int? = null,
    val quotaRefresh: Boolean = true,
    val quotaRefreshSeconds: Int? = null,
    val continueParallel: Boolean = true,
    val tickets: Int = 0,
)

/**
 * One engine invocation. [password] is passed to the engine through its environment only;
 * `toString` hides it so it cannot reach a log.
 */
class EngineRequest(
    val mode: EngineMode,
    val settingsJson: String,
    val username: String,
    val password: String?,
    val params: StartParams? = null,
) {
    override fun toString(): String = "EngineRequest(mode=$mode, username=$username)"
}

/** Runs the Python booking engine. Implemented over Chaquopy in the app and by fakes in tests. */
interface Engine {
    /** Run to completion (suspends, does not block the caller's thread) and return the exit code. */
    suspend fun run(request: EngineRequest, onLine: (String) -> Unit): Int

    /** Ask the running invocation to stop (same effect as SIGINT: it finalizes and exits 130). */
    fun cancel()
}

data class Account(val username: String, val password: String)

data class Pilgrim(val name: String, val age: Int, val gender: String, val idProofType: String, val idProofNumber: String)

data class TabPreview(val pilgrims: List<Pilgrim>, val upi: String?)

/** Sheet access through the Python facade (`srivani_android.bridge`). */
interface SheetsGateway {
    /** Accounts of the Usernames tab. Throws on failure; the message holds no password. */
    suspend fun loadUsernames(docId: String): List<Account>

    /** Pilgrims and UPI of a booking tab (one sheet fetch). [settingsJson] is the app settings JSON; throws on failure. */
    suspend fun loadPilgrims(settingsJson: String, tab: String): TabPreview
}
