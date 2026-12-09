package com.srivani.booking.data

import android.content.Context
import com.chaquo.python.PyObject
import com.chaquo.python.Python
import com.srivani.booking.domain.Account
import com.srivani.booking.domain.Engine
import com.srivani.booking.domain.EngineRequest
import com.srivani.booking.domain.Pilgrim
import com.srivani.booking.domain.SheetsGateway
import com.srivani.booking.domain.TabPreview
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** Where the engine keeps its files. All of it is private, no-backup storage. */
class EnginePaths(
    val configFile: File,
    val logRoot: File,
    val markers: MarkerArchive,
) {
    /** Placeholder only: the adapter redirects session reads/writes to [SessionStorage]. */
    val sessionSentinel: File get() = File(logRoot, "ttd-session.json")
}

private fun python(context: Context): Python = PythonRuntime.ensureStarted(context)
/** Receives engine output lines from Python. */
class LineSink(private val onLineFn: (String) -> Unit) {
    @Suppress("unused") // called from Python
    fun onLine(line: String) = onLineFn(line)
}

/**
 * Runs `srivani_android.runner.Run` in-process on one dedicated worker thread.
 * [mockOrigin] (debug builds only) is exported as SRIVANI_MOCK_ORIGIN.
 */
class ChaquopyEngine(
    context: Context,
    private val paths: EnginePaths,
    private val storage: SessionStorage,
    private val checkout: CheckoutBridge?,
    private val defaultsJson: () -> String,
    private val mockOrigin: String? = null,
) : Engine {
    private val appContext = context.applicationContext
    private val executor = Executors.newSingleThreadExecutor { r -> Thread(null, r, "srivani-engine", 16L * 1024 * 1024) }

    @Volatile
    private var current: PyObject? = null

    @Volatile
    private var cancelRequested = false

    override suspend fun run(request: EngineRequest, onLine: (String) -> Unit): Int =
        suspendCancellableCoroutine { cont ->
            cancelRequested = false
            executor.execute {
                try {
                    cont.resume(execute(request, onLine))
                } catch (t: Throwable) {
                    cont.resumeWithException(t)
                }
            }
            cont.invokeOnCancellation { cancel() }
        }

    private fun execute(request: EngineRequest, onLine: (String) -> Unit): Int {
        val py = python(appContext)
        val runner = py.getModule("srivani_android.runner")
        paths.logRoot.mkdirs()
        runner.callAttr("write_runtime_config", defaultsJson(), request.settingsJson, paths.configFile.absolutePath)
        val env = JSONObject()
            .put("LOG_ROOT", paths.logRoot.absolutePath)
            .put("TTD_SESSION_FILE", paths.sessionSentinel.absolutePath)
            .put("TTD_USERNAME", request.username)
            .put("VERBOSE", "1")
        if (mockOrigin != null) env.put("SRIVANI_MOCK_ORIGIN", mockOrigin)
        val p = request.params
        val params = JSONObject()
        if (p != null) {
            params.put("tab", p.tab).put("no_ntp", p.noNtp).put("show_aadhaar", p.showAadhaar)
                .put("quota_refresh", p.quotaRefresh).put("continue_parallel", p.continueParallel)
            p.continueRaceCount?.let { params.put("continue_race_count", it) }
            p.gateway?.let { params.put("gateway", it) }
            p.continueLeadMs?.let { params.put("continue_lead_ms", it) }
            p.quotaRefreshSeconds?.let { params.put("quota_refresh_seconds", it) }
        }
        val spec = JSONObject()
            .put("mode", request.mode.wire)
            .put("params", params)
            .put(
                "paths",
                JSONObject()
                    .put("config", paths.configFile.absolutePath)
                    .put("session", paths.sessionSentinel.absolutePath)
                    .put("attempt", paths.markers.attemptFile.absolutePath)
                    .put("payment", paths.markers.paymentFile.absolutePath),
            )
            .put("env", env)
        val run = runner.callAttr("new_run", spec.toString(), request.password, LineSink(onLine), storage, checkout)
        current = run
        if (cancelRequested) run.callAttr("cancel")
        try {
            return run.callAttr("execute").toInt()
        } finally {
            current = null
        }
    }

    override fun cancel() {
        cancelRequested = true
        current?.let { runCatching { it.callAttr("cancel") } }
    }
}

/** [SheetsGateway] over `srivani_android.bridge` (engine `sheet_source` does the parsing). */
class PythonSheets(
    context: Context,
    private val executor: kotlinx.coroutines.CoroutineDispatcher = Dispatchers.IO,
    private val mockOrigin: String? = null,
    private val defaultsJson: () -> String = { "{}" },
) :
    SheetsGateway {
    private val appContext = context.applicationContext

    override suspend fun loadUsernames(docId: String): List<Account> = withContext(executor) {
        val text = python(appContext).getModule("srivani_android.bridge").callAttr("load_usernames", docId, 15, mockOrigin).toString()
        val json = JSONObject(text)
        if (json.has("error")) throw RemoteException(json.getString("error"))
        val arr = json.getJSONArray("accounts")
        (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            Account(o.getString("username"), o.getString("password"))
        }
    }

    override suspend fun loadPilgrims(settingsJson: String, tab: String): TabPreview = withContext(executor) {
        val py = python(appContext)
        val config = py.getModule("srivani_android.runner").callAttr("merged_config_json", defaultsJson(), settingsJson).toString()
        val text = py.getModule("srivani_android.bridge").callAttr("load_tab_preview", config, tab, 15, mockOrigin).toString()
        val json = JSONObject(text)
        if (json.has("error")) throw RemoteException(json.getString("error"))
        val arr = json.getJSONArray("pilgrims")
        TabPreview(
            (0 until arr.length()).map { i ->
                val o = arr.getJSONObject(i)
                Pilgrim(o.getString("name"), o.optInt("age"), o.getString("gender"), o.getString("id_proof_type"), o.getString("id_proof_number"))
            },
            if (json.isNull("upi_vpa")) null else json.getString("upi_vpa"),
        )
    }
}
