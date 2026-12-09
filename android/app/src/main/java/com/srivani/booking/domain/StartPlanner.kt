package com.srivani.booking.domain

import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId

/** What Start does for a given release time. */
sealed interface StartPlan {
    /** Start the run now (the release is near, already passed, or unknown). */
    data object Immediate : StartPlan

    /** Wait for an exact alarm at [fireAtMs] (release minus the lead); no service runs meanwhile. */
    data class Scheduled(val fireAtMs: Long) : StartPlan
}

/** Decides between an immediate and a scheduled start, and parses the engine's release time. */
object StartPlanner {
    val IST: ZoneId = ZoneId.of("Asia/Kolkata")
    private val RELEASE_LINE = Regex("""Server-reported quota release time:\s*(\d{2}:\d{2}:\d{2})\s*IST""")

    /** [leadMs] must be shorter than [thresholdMs], otherwise the alarm would fire before the plan is needed. */
    fun plan(nowMs: Long, releaseEpochMs: Long?, thresholdMs: Long, leadMs: Long): StartPlan {
        require(leadMs < thresholdMs) { "schedule lead must be shorter than the schedule threshold" }
        if (releaseEpochMs == null || releaseEpochMs <= nowMs + thresholdMs) return StartPlan.Immediate
        return StartPlan.Scheduled(releaseEpochMs - leadMs)
    }

    /** The HH:MM:SS of the engine's `--when` line "Server-reported quota release time: HH:MM:SS IST.", or null. */
    fun parseReleaseLine(line: String): String? = RELEASE_LINE.find(line)?.groupValues?.get(1)

    /** Epoch millis of [hhmmss] (IST) on the IST calendar day of [nowMs], or null when it is not a valid time. */
    fun releaseEpochMs(hhmmss: String, nowMs: Long): Long? {
        val time = try {
            LocalTime.parse(hhmmss)
        } catch (_: Exception) {
            return null
        }
        val today = Instant.ofEpochMilli(nowMs).atZone(IST).toLocalDate()
        return today.atTime(time).atZone(IST).toInstant().toEpochMilli()
    }
}
