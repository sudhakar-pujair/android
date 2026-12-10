package com.srivani.booking.domain

/** Tabs of the log view. */
enum class LogTab(val label: String) { Booking("Booking"), Debug("Debug"), Payment("Payment") }

private val DEBUG_LINE = Regex("\\b(debug|trace)\\b|\\[dbg\\]", RegexOption.IGNORE_CASE)
private val PAYMENT_LINE = Regex("pay|wlpg|hdfc|paytm|razorpay|upi|order|checkout|gateway", RegexOption.IGNORE_CASE)

/** Booking: the transcript without debug lines. Debug: every line. Payment: the lines about payment. */
fun linesForTab(text: String, tab: LogTab): List<String> {
    val lines = text.split("\n").let { if (it.lastOrNull() == "") it.dropLast(1) else it }
    return when (tab) {
        LogTab.Booking -> lines.filterNot { DEBUG_LINE.containsMatchIn(it) }
        LogTab.Debug -> lines
        LogTab.Payment -> lines.filter { PAYMENT_LINE.containsMatchIn(it) }
    }
}

private val SECRET_KEY = "(?:password|passwd|pwd|token|ttd-auth-token|x-payment-nonce|secret)"
private val HEADER_LINE = Regex("(?im)^(\\s*(?:authorization|cookie|set-cookie)\\s*:\\s*).+$")
private val KEY_VALUE = Regex("(?i)(\"?$SECRET_KEY\"?\\s*[:=]\\s*)(\"[^\"]*\"|'[^']*'|[^\\s,;&}]+)")
private val BEARER = Regex("(?i)\\bbearer\\s+[A-Za-z0-9._~+/=-]+")

/**
 * Text that is safe to hand to another app. Transcripts hold no password or token (the engine never prints
 * them); this removes any `password=…`, `token: …`, `Bearer …` value that might appear anyway, and the
 * password / token strings given in [secrets].
 */
fun redactForShare(text: String, secrets: Collection<String> = emptyList()): String {
    var out = HEADER_LINE.replace(text) { it.groupValues[1] + "[redacted]" }
    out = KEY_VALUE.replace(out) { it.groupValues[1] + "[redacted]" }
    out = BEARER.replace(out, "Bearer [redacted]")
    for (s in secrets) if (s.length >= 4) out = out.replace(s, "[redacted]")
    return out
}
