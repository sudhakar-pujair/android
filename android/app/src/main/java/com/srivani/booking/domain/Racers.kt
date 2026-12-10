package com.srivani.booking.domain

/**
 * Racer / hedge facts printed by the engine for the /dms/continue race. Any field the transcript
 * does not print stays null (shown as unavailable, never guessed).
 */
data class RaceInfo(
    /** Concurrent /dms/continue requests ("Racing N concurrent"). */
    val racers: Int? = null,
    /** Racer number that won ("racer N WON in X ms"). */
    val winner: Int? = null,
    /** Milliseconds the winning request took. */
    val nonceMs: Int? = null,
    /** Hedge requests sent ("hedge N sent"); null when the engine prints no hedge lines. */
    val hedgesSent: Int? = null,
    /** Hedge number that won ("hedge N WON in X ms"). */
    val hedgeWinner: Int? = null,
    /** Highest racer number mentioned in racer lines ("racers a-b" gives b). */
    val racersSeen: Int? = null,
)

internal val RACER_WON_RE = Regex("(?:racer|hedge) (\\d+) WON in (\\d+) ?ms", RegexOption.IGNORE_CASE)
private val RACING_RE = Regex("Racing (\\d+) concurrent", RegexOption.IGNORE_CASE)
private val RACER_RANGE_RE = Regex("racers (\\d+)\\s*-\\s*(\\d+)", RegexOption.IGNORE_CASE)
private val RACER_NUM_RE = Regex("racer (\\d+)", RegexOption.IGNORE_CASE)
private val HEDGE_SENT_RE = Regex("hedge (\\d+) sent", RegexOption.IGNORE_CASE)
private val HEDGE_WON_RE = Regex("hedge (\\d+) WON in (\\d+) ?ms", RegexOption.IGNORE_CASE)

fun parseRaceInfo(lines: List<String>): RaceInfo {
    var racers: Int? = null
    var winner: Int? = null
    var nonceMs: Int? = null
    var hedgesSent: Int? = null
    var hedgeWinner: Int? = null
    var seen: Int? = null
    for (raw in lines) {
        val t = raw.trim()
        RACING_RE.find(t)?.let { if (racers == null) racers = it.groupValues[1].toInt() }
        RACER_RANGE_RE.find(t)?.let { seen = maxOf(seen ?: 0, it.groupValues[2].toInt()) }
        RACER_NUM_RE.findAll(t).forEach { seen = maxOf(seen ?: 0, it.groupValues[1].toInt()) }
        HEDGE_SENT_RE.find(t)?.let { hedgesSent = maxOf(hedgesSent ?: 0, it.groupValues[1].toInt()) }
        val hw = HEDGE_WON_RE.find(t)
        if (hw != null && hedgeWinner == null) {
            hedgeWinner = hw.groupValues[1].toInt()
            nonceMs = hw.groupValues[2].toInt()
            hedgesSent = maxOf(hedgesSent ?: 0, hedgeWinner!!)
        } else {
            val rw = Regex("racer (\\d+) WON in (\\d+) ?ms", RegexOption.IGNORE_CASE).find(t)
            if (rw != null && winner == null) {
                winner = rw.groupValues[1].toInt()
                if (nonceMs == null) nonceMs = rw.groupValues[2].toInt()
            }
        }
    }
    return RaceInfo(racers, winner, nonceMs, hedgesSent, hedgeWinner, seen)
}
