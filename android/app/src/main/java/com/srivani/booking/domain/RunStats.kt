package com.srivani.booking.domain

import com.srivani.booking.data.RunLogEntry

/** Filter chips of History. */
enum class HistoryFilter { All, Booked, Failed, Unknown }

/** Outcome bucket of one saved run. */
enum class RunOutcome { Booked, Failed, Unknown }

fun outcomeOf(resultStatus: String): RunOutcome = when (resultStatus) {
    "success" -> RunOutcome.Booked
    "failed", "paymentFailed", "stopped" -> RunOutcome.Failed
    else -> RunOutcome.Unknown // uncertain, pending, incomplete, running, anything new
}

fun matchesFilter(resultStatus: String, filter: HistoryFilter): Boolean = when (filter) {
    HistoryFilter.All -> true
    HistoryFilter.Booked -> outcomeOf(resultStatus) == RunOutcome.Booked
    HistoryFilter.Failed -> outcomeOf(resultStatus) == RunOutcome.Failed
    HistoryFilter.Unknown -> outcomeOf(resultStatus) == RunOutcome.Unknown
}

fun filterRuns(runs: List<RunLogEntry>, filter: HistoryFilter): List<RunLogEntry> =
    runs.filter { matchesFilter(it.resultStatus, filter) }

/** One run for the statistics: its outcome and the nonce time in ms (null = not in the transcript). */
data class StatsRun(val name: String, val outcome: RunOutcome, val nonceMs: Int?)

/** [transcript] may be null when the file cannot be read; the nonce time is then unavailable. */
fun statsRunOf(entry: RunLogEntry, transcript: String?): StatsRun =
    StatsRun(
        entry.name,
        outcomeOf(entry.resultStatus),
        transcript?.let { parseRaceInfo(it.split("\n")).nonceMs },
    )

data class RunStats(
    /** Up to the last 7 runs, oldest first (for the sparkline; the newest is last). */
    val last: List<RunOutcome>,
    val booked: Int,
    /** Runs counted in [last]. */
    val total: Int,
    /** Mean nonce time in ms over runs that report one; null when none do. */
    val avgNonceMs: Long?,
) {
    /** "2 / 6", or null when there are no runs. */
    val successRate: String? get() = if (total == 0) null else "$booked / $total"

    /** "5.9 s", or null when unavailable. */
    val avgNonceLabel: String?
        get() = avgNonceMs?.let { String.format(java.util.Locale.US, "%.1f s", it / 1000.0) }
}

/** @param runsNewestFirst as returned by RunLogStore.list(). */
fun computeRunStats(runsNewestFirst: List<StatsRun>, window: Int = 7): RunStats {
    val recent = runsNewestFirst.take(window)
    val nonces = recent.mapNotNull { it.nonceMs }
    return RunStats(
        last = recent.reversed().map { it.outcome },
        booked = recent.count { it.outcome == RunOutcome.Booked },
        total = recent.size,
        avgNonceMs = if (nonces.isEmpty()) null else Math.round(nonces.average()),
    )
}
