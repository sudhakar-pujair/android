package com.srivani.booking.domain

data class Suggestion(val id: String, val text: String)

private const val LATE_NONCE_MS = 3_000L

/**
 * Plain rules from the run outcome and timing; each applies only when the transcript shows
 * the evidence. [lines] are the transcript lines.
 */
fun suggestionsFor(snapshot: RunSnapshot, lines: List<String> = emptyList()): List<Suggestion> {
    val out = mutableListOf<Suggestion>()
    if (snapshot.result.status == "success") return out
    val text = lines.joinToString("\n").lowercase()
    val msg = "${snapshot.result.title} ${snapshot.result.message}".lowercase()
    val race = parseRaceInfo(lines)

    if ("rate limit" in text || "too many" in text || "too many" in msg) {
        out += Suggestion("rate-limited", "TTD rate-limited the requests. Wait before the next run and keep the racer count low.")
    }
    val soldOut = snapshot.result.status == "failed" &&
        (snapshot.quota.available == "0" || "quota exceeded" in msg || "sold out" in msg || "no quota" in msg)
    if (soldOut) {
        out += Suggestion("sold-out", "The quota was already used up. Try another day or slot.")
    }
    val late = (snapshot.quotaOpenGapMs ?: 0L) > LATE_NONCE_MS || (race.nonceMs ?: 0) > LATE_NONCE_MS
    if (late) {
        out += Suggestion("nonce-late", "The nonce arrived late after the release time. Check the network and clock offset.")
    }
    if (snapshot.result.status == "pending") {
        out += Suggestion("payment-not-observed", "Payment was not observed. Check TTD transaction history before trying again.")
    }
    if (snapshot.result.status == "uncertain") {
        out += Suggestion("uncertain", "The outcome is unclear. Check TTD history; do not book again until you have.")
    }
    return out
}
