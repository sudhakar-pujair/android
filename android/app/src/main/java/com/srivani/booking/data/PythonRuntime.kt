package com.srivani.booking.data
import android.content.Context
import android.util.Log
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
/** The only place that starts Chaquopy. Idempotent and safe to call from any thread except as a main-thread hot path. */
object PythonRuntime {
    private val lock = Any()
    @Volatile
    private var starts = 0

    /** Number of times this process actually called Python.start (0 or 1). */
    val startCount: Int get() = starts

    fun ensureStarted(context: Context): Python {
        synchronized(lock) {
            if (!Python.isStarted()) {
                val t0 = System.nanoTime()
                Python.start(AndroidPlatform(context.applicationContext))
                starts++
                Log.i("PythonRuntime", "python started in ${(System.nanoTime() - t0) / 1_000_000} ms")
            }
        }
        return Python.getInstance()
    }

    /** Starts Python on a dedicated non-daemon thread with a 16 MB stack, so it never runs lazily mid-UI. */
    fun startInBackground(context: Context) {
        val app = context.applicationContext
        Thread(null, { runCatching { ensureStarted(app) } }, "srivani-python-start", 16L * 1024 * 1024).start()
    }
}
