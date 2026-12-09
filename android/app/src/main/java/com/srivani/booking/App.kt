package com.srivani.booking

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import androidx.datastore.preferences.preferencesDataStore
import com.srivani.booking.checkout.WebViewCheckoutBridge
import com.srivani.booking.data.AppSettings
import com.srivani.booking.data.AppsScriptClient
import com.srivani.booking.data.ChaquopyEngine
import com.srivani.booking.data.EnginePaths
import com.srivani.booking.data.LoginDetailsClient
import com.srivani.booking.data.MarkerArchive
import com.srivani.booking.data.PythonRuntime
import com.srivani.booking.data.PythonSheets
import com.srivani.booking.data.RunLogStore
import com.srivani.booking.data.SecureStore
import com.srivani.booking.data.SettingsRepository
import com.srivani.booking.domain.FileScheduleStore
import com.srivani.booking.domain.RunController
import com.srivani.booking.domain.SessionKeepAlive
import com.srivani.booking.service.StartScheduler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.runBlocking
import java.io.File

private val android.content.Context.settingsStore by preferencesDataStore(name = "settings")

/** Process-wide object graph (one engine, one controller). */
class AppGraph(app: Application) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val settingsRepo = SettingsRepository(app.settingsStore)
    val defaultsJson: String = app.assets.open("srivani-config.json").bufferedReader().use { it.readText() }
    val runLogs = RunLogStore(File(app.noBackupFilesDir, "engine"))
    private val logRoot = File(app.noBackupFilesDir, "engine").also { it.mkdirs() }
    private val markers = MarkerArchive(File(app.noBackupFilesDir, "markers").also { it.mkdirs() }, logRoot)
    val storage = SecureStore(app)
    val checkoutBridge = WebViewCheckoutBridge(app)
    private val engine = ChaquopyEngine(
        app,
        EnginePaths(File(logRoot, "srivani-config.json"), logRoot, markers),
        storage,
        checkoutBridge,
        { defaultsJson },
        mockOrigin(app),
    )
    val scheduleStore = FileScheduleStore(File(app.noBackupFilesDir, "scheduled-start.json"))
    val scheduler = StartScheduler(app)
    val controller = RunController(
        engine = engine,
        appsScript = AppsScriptClient(),
        loginDetails = LoginDetailsClient(),
        sheets = PythonSheets(app, mockOrigin = mockOrigin(app), defaultsJson = { defaultsJson }),
        sessionStorage = storage,
        settings = { effectiveSettings() },
        runLogs = runLogs,
        markers = markers,
        scope = scope,
        hostname = { Build.MODEL ?: "" },
        scheduleStore = scheduleStore,
    )
    private val keepAlive = SessionKeepAlive(
        isRunning = { controller.isRunning },
        readSession = { controller.session() },
        keepAlive = { controller.keepSessionAlive() },
    )

    suspend fun effectiveSettings(): AppSettings = settingsRepo.current().withDefaults(defaultsJson)

    /** Interval of the alarm-driven keep-alive pings while a start is scheduled. */
    fun keepAliveMs(): Long = runBlocking { effectiveSettings().keepAliveSeconds * 1000L }
    fun startKeepAlive() = keepAlive.start(scope)

    /** Debug builds only: a mock-server origin (http, loopback) in `<noBackupFilesDir>/mock-origin.txt`. */
    private fun mockOrigin(app: Application): String? {
        if (!BuildConfig.DEBUG) return null
        return File(app.noBackupFilesDir, "mock-origin.txt").takeIf { it.isFile }?.readText()?.trim()?.ifEmpty { null }
    }
}

class App : Application() {
    lateinit var graph: AppGraph
        private set

    override fun onCreate() {
        super.onCreate()
        createChannels()
        graph = AppGraph(this)
        PythonRuntime.startInBackground(this)
        graph.startKeepAlive()
    }

    private fun createChannels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_RUN, "Booking run", NotificationManager.IMPORTANCE_LOW),
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ALERT, "Alerts", NotificationManager.IMPORTANCE_HIGH),
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_CHECKOUT, "Payment checkout", NotificationManager.IMPORTANCE_HIGH),
        )
    }

    companion object {
        const val CHANNEL_RUN = "run"
        const val CHANNEL_ALERT = "alert"
        const val CHANNEL_CHECKOUT = "checkout"
    }
}
