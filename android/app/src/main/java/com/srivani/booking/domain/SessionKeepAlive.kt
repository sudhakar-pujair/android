package com.srivani.booking.domain

import com.srivani.booking.data.SessionMeta
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

data class KeepAliveResult(
    val ran: Boolean,
    val reason: String? = null,
    val ok: Boolean = false,
    val expired: Boolean = false,
)

/**
 * Keeps the saved TTD session alive while the app sits idle between Login and Start (port of
 * dashboard sessionKeepAlive.js). Checks every [checkEveryMs]; pings once the last activity is
 * [maxIdleMs] old. Never runs while a run is active.
 */
class SessionKeepAlive(
    private val isRunning: () -> Boolean,
    private val readSession: () -> SessionMeta?,
    private val keepAlive: suspend () -> KeepAliveResult,
    private val maxIdleMs: Long = 8 * 60 * 1000L,
    private val checkEveryMs: Long = 60 * 1000L,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private var job: Job? = null

    suspend fun tick(): KeepAliveResult {
        if (isRunning()) return KeepAliveResult(false, "running")
        val session = readSession() ?: return KeepAliveResult(false, "no-session")
        val last = session.lastActiveMillis()
        val due = last == null || now() - last >= maxIdleMs
        if (!due) return KeepAliveResult(false, "fresh")
        return keepAlive()
    }

    fun start(scope: CoroutineScope) {
        if (job != null || checkEveryMs <= 0) return
        job = scope.launch {
            while (true) {
                delay(checkEveryMs)
                try {
                    tick()
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // next tick retries
                }
            }
        }
    }

    fun stop() {
        job?.cancel()
        job = null
    }
}
