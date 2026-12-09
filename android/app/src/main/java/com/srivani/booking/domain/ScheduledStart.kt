package com.srivani.booking.domain

import org.json.JSONObject
import java.io.File

/**
 * A start waiting for its alarm. Holds the run options only: never the password or the TTD token
 * (the password is read from the Usernames sheet again at fire time).
 */
data class ScheduledStart(
    val username: String,
    val tab: String,
    val noNtp: Boolean,
    val showAadhaar: Boolean,
    val gateway: String?,
    val quotaRefresh: Boolean,
    val continueParallel: Boolean,
    val tickets: Int,
    val releaseEpochMs: Long,
    val fireAtMs: Long,
) {
    fun toParams() = StartParams(
        username = username, tab = tab, noNtp = noNtp, showAadhaar = showAadhaar, gateway = gateway,
        quotaRefresh = quotaRefresh, continueParallel = continueParallel, tickets = tickets,
    )

    fun toJson(): String = JSONObject()
        .put("username", username).put("tab", tab).put("noNtp", noNtp).put("showAadhaar", showAadhaar)
        .put("gateway", gateway ?: JSONObject.NULL).put("quotaRefresh", quotaRefresh)
        .put("continueParallel", continueParallel).put("tickets", tickets)
        .put("releaseEpochMs", releaseEpochMs).put("fireAtMs", fireAtMs)
        .toString()

    companion object {
        fun fromJson(text: String): ScheduledStart? = try {
            val o = JSONObject(text)
            ScheduledStart(
                username = o.getString("username"),
                tab = o.getString("tab"),
                noNtp = o.getBoolean("noNtp"),
                showAadhaar = o.getBoolean("showAadhaar"),
                gateway = if (o.isNull("gateway")) null else o.getString("gateway"),
                quotaRefresh = o.getBoolean("quotaRefresh"),
                continueParallel = o.getBoolean("continueParallel"),
                tickets = o.getInt("tickets"),
                releaseEpochMs = o.getLong("releaseEpochMs"),
                fireAtMs = o.getLong("fireAtMs"),
            )
        } catch (_: Exception) {
            null
        }
    }
}

/** Persistence of the single pending [ScheduledStart] (survives process death and reboot). */
interface ScheduleStore {
    fun read(): ScheduledStart?
    fun write(s: ScheduledStart)
    fun clear()

    /** Atomically read and clear: exactly one caller gets the schedule. */
    fun take(): ScheduledStart?
}

/** JSON file in the app's no-backup directory. */
class FileScheduleStore(private val file: File) : ScheduleStore {
    @Synchronized
    override fun read(): ScheduledStart? = if (file.isFile) ScheduledStart.fromJson(file.readText()) else null

    @Synchronized
    override fun write(s: ScheduledStart) {
        file.parentFile?.mkdirs()
        val tmp = File(file.path + ".tmp")
        tmp.writeText(s.toJson())
        if (!tmp.renameTo(file)) {
            file.writeText(s.toJson())
            tmp.delete()
        }
    }

    @Synchronized
    override fun clear() {
        file.delete()
    }

    @Synchronized
    override fun take(): ScheduledStart? = read().also { clear() }
}

class InMemoryScheduleStore : ScheduleStore {
    private var value: ScheduledStart? = null

    @Synchronized
    override fun read() = value

    @Synchronized
    override fun write(s: ScheduledStart) {
        value = s
    }

    @Synchronized
    override fun clear() {
        value = null
    }

    @Synchronized
    override fun take() = value.also { value = null }
}

/** Result of Start with scheduling. */
sealed interface StartOutcome {
    /** The run was started now. */
    data object Started : StartOutcome

    /** The release is far away: a schedule was saved; the caller arms the alarms. */
    data class Scheduled(val schedule: ScheduledStart) : StartOutcome

    /** The release is far away but exact alarms are not allowed: nothing was scheduled or started. */
    data class NeedsExactAlarm(val fireAtMs: Long, val releaseEpochMs: Long) : StartOutcome

    data class Failed(val error: String) : StartOutcome
}
