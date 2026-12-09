package com.srivani.booking.domain

import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/**
 * Turns the booking engine's verbose transcript into a structured run summary
 * (steps, quota, bank, result). Line-for-line port of dashboard/server/src/runSummary.js;
 * the engine wording it matches is pinned by the golden tests under src/test/resources.
 */
data class StepDef(val id: String, val label: String)

val STEP_DEFS: List<StepDef> = listOf(
    StepDef("signin", "Sign in"),
    StepDef("account", "Account"),
    StepDef("quota", "Quota"),
    StepDef("release", "Release"),
    StepDef("reserve", "Reserve slot"),
    StepDef("book", "Book"),
    StepDef("payment", "Payment"),
)

data class StepState(val id: String, val label: String, val status: String, val detail: String)

data class Quota(
    val available: String? = null,
    val releaseTime: String? = null,
    val reporting: String? = null,
    val pending: String? = null,
    val success: String? = null,
)

data class Bank(val name: String, val pgId: Int)

data class RunResult(
    val status: String,
    val title: String,
    val message: String,
    val ttdMessage: String? = null,
)

data class RunSnapshot(
    val running: Boolean,
    val exitCode: Int?,
    val startedAt: Long?,
    val username: String?,
    val userId: String?,
    val bank: Bank?,
    val orderId: String?,
    val quota: Quota,
    val clockOffsetMs: Long?,
    val quotaOpenGapMs: Long?,
    val countdown: String?,
    val remaining: String?,
    val latest: String,
    val steps: List<StepState>,
    val result: RunResult,
) {
    /** Same shape as the dashboard's `/api/run` JSON (without the runId/finished extras). */
    fun toJson(): JSONObject {
        fun nul(v: Any?): Any = v ?: JSONObject.NULL
        return JSONObject().apply {
            put("running", running)
            put("exitCode", nul(exitCode))
            put("startedAt", nul(startedAt))
            put("username", nul(username))
            put("userId", nul(userId))
            put("bank", bank?.let { JSONObject().put("name", it.name).put("pgId", it.pgId) } ?: JSONObject.NULL)
            put("orderId", nul(orderId))
            put(
                "quota",
                JSONObject()
                    .put("available", nul(quota.available))
                    .put("releaseTime", nul(quota.releaseTime))
                    .put("reporting", nul(quota.reporting))
                    .put("pending", nul(quota.pending))
                    .put("success", nul(quota.success)),
            )
            put("clockOffsetMs", nul(clockOffsetMs))
            put("quotaOpenGapMs", nul(quotaOpenGapMs))
            put("countdown", nul(countdown))
            put("remaining", nul(remaining))
            put("latest", latest)
            put(
                "steps",
                JSONArray(
                    steps.map {
                        JSONObject().put("id", it.id).put("label", it.label).put("status", it.status)
                            .put("detail", it.detail)
                    },
                ),
            )
            put(
                "result",
                JSONObject().put("status", result.status).put("title", result.title).put("message", result.message)
                    .also { o -> result.ttdMessage?.let { o.put("ttdMessage", it) } },
            )
        }
    }
}

private val RULE = Regex("^-{20,}$")
private val URL_RE = Regex("https?://\\S+")

private fun clip(s: String, n: Int = 240): String = if (s.length > n) s.substring(0, n - 1) + "…" else s

/** A checkout/payment URL can carry a token, so links never reach the page. */
private fun hideLinks(s: String): String = URL_RE.replace(s, "(link hidden)")

private fun orNull(v: String): String? {
    val t = jsTrim(v)
    return if (t.isEmpty() || t == "N/A") null else t
}

/** JavaScript `String.prototype.trim` (also strips U+FEFF). */
private fun jsTrim(s: String): String = s.trim { it.isWhitespace() || it == '\uFEFF' }

private class MutableStep(val id: String, val label: String) {
    var status = "pending"
    var detail = ""
}

private class Block(val name: String) {
    val lines = mutableListOf<String>()
}

class RunSummary {
    private val order: Map<String, Int> = STEP_DEFS.mapIndexed { i, d -> d.id to i }.toMap()

    private var steps = freshSteps()
    private var quota = Quota()
    private var bank: Bank? = null
    private var username: String? = null
    private var userId: String? = null
    private var orderId: String? = null
    private var clockOffsetMs: Long? = null
    private var quotaOpenGapMs: Long? = null
    private var countdown: String? = null
    private var remaining: String? = null
    private var latest = ""
    private var running = false
    private var exitCode: Int? = null
    private var startedAt: Long? = null
    private var result = RunResult("idle", "", "")
    private var block: Block? = null
    private var paymentStage = false

    init {
        reset()
    }

    private fun freshSteps() = STEP_DEFS.map { MutableStep(it.id, it.label) }

    fun reset() {
        steps = freshSteps()
        quota = Quota()
        bank = null
        username = null
        userId = null
        orderId = null
        clockOffsetMs = null
        quotaOpenGapMs = null
        countdown = null
        remaining = null
        latest = ""
        running = false
        exitCode = null
        startedAt = null
        result = RunResult("idle", "", "")
        block = null
        paymentStage = false
    }

    /** Begin a new run: clear everything and mark the first step active. */
    fun start(now: Long = System.currentTimeMillis()) {
        reset()
        running = true
        startedAt = now
        result = RunResult("running", "Running", "")
        set("signin", "active", "Starting")
    }

    // ---- step helpers ----

    private fun step(id: String): MutableStep = steps[order.getValue(id)]

    private fun set(id: String, status: String, detail: String? = null) {
        val s = step(id)
        s.status = status
        if (detail != null) s.detail = detail
    }

    /** Earlier steps that are still pending/active are done; `id` becomes active. */
    private fun advance(id: String) {
        for (i in 0 until order.getValue(id)) {
            val s = steps[i]
            if (s.status == "pending" || s.status == "active") s.status = "done"
        }
        if (step(id).status == "pending") set(id, "active")
    }

    /** `id` failed: earlier open steps are done, later ones are skipped. */
    private fun failAt(id: String, detail: String) {
        for (i in 0 until order.getValue(id)) {
            val s = steps[i]
            if (s.status == "pending" || s.status == "active") s.status = "done"
        }
        set(id, "failed", detail)
        for (i in order.getValue(id) + 1 until steps.size) {
            if (steps[i].status == "pending" || steps[i].status == "active") steps[i].status = "skipped"
        }
    }

    /** Something failed without naming a step: fail whichever one is running. */
    private fun failActive() {
        var at = steps.indexOfFirst { it.status == "active" }
        if (at == -1) {
            val lastDone = steps.map { it.status }.lastIndexOf("done")
            at = minOf(lastDone + 1, steps.size - 1)
        }
        if (steps[at].status == "failed") return
        failAt(steps[at].id, steps[at].detail)
    }

    // ---- input ----

    /** Feed one output line of the engine (stdout or stderr). */
    fun feed(raw: String) {
        val line = raw.replace("\r", "")
        val trimmed = jsTrim(line)

        if (block != null) {
            feedBlock(trimmed)
            return
        }
        if (trimmed.isEmpty()) return

        // Countdown tick (the engine prints one per second while waiting).
        TICK.find(trimmed)?.let { m ->
            countdown = m.groupValues[1]
            remaining = m.groupValues[1]
            advance("release")
            set("release", "active", "Opens in ${m.groupValues[1]}")
            return
        }

        var body = trimmed
        var numbered = false
        var arrow = false
        NUMBERED.find(trimmed)?.let { pm ->
            body = pm.groupValues[2]
            numbered = true
        }
        if (body.startsWith("-> ")) {
            body = body.substring(3)
            arrow = true
        }

        rules(body)

        // "Now:" text. Table rows and rules are not progress, so only numbered
        // steps, "->" details and the payment stage count.
        if (body.isNotEmpty() && (numbered || arrow || paymentStage) && !RULE.containsMatchIn(body)) {
            latest = clip(hideLinks(body))
            if (paymentStage && step("payment").status == "active") step("payment").detail = latest
        }
    }

    private fun rules(body: String) {
        var m: MatchResult?

        m = STOPPED.find(body)
        if (m != null) return stopped(m.groupValues[1])
        m = UNKNOWN_RESULT.find(body)
        if (m != null) return uncertain(m.groupValues[1])
        if (STOPPED_SIGINT.containsMatchIn(body)) {
            result = RunResult(
                "stopped",
                "Run stopped",
                "Stopped before finishing. If an attempt file exists, check TTD history before another attempt.",
            )
            return failActive()
        }

        // -- sign in / account --
        m = LOGGING_IN.find(body)
        if (m != null) {
            username = m.groupValues[1]
            set("signin", "active", "Signing in as ${m.groupValues[1]}")
            return
        }
        m = LOGIN_OK.find(body)
        if (m != null) {
            userId = m.groupValues[1]
            set("signin", "done", "userId ${m.groupValues[1]}")
            return
        }
        if (PREP_1.containsMatchIn(body)) {
            advance("account")
            set("account", "active", "Checking profile")
            return
        }
        if (PROFILE_MATCHES.containsMatchIn(body)) {
            set("account", "done", "Profile matches")
            return
        }

        // -- quota --
        if (PREP_3.containsMatchIn(body)) {
            advance("quota")
            set("quota", "active", "Checking quota")
            return
        }
        m = QUOTA_LINE.find(body)
        if (m != null) {
            quota = Quota(
                available = orNull(m.groupValues[1]),
                releaseTime = orNull(m.groupValues[2]),
                reporting = orNull(m.groupValues[3]),
                pending = orNull(m.groupValues[4]),
                success = orNull(m.groupValues[5]),
            )
            val q = step("quota")
            if (q.status != "failed") {
                q.status = "done"
                q.detail = "${quota.available ?: "?"} available" +
                    (quota.releaseTime?.let { " · release $it" } ?: "")
            }
            return
        }
        m = GATEWAY.find(body)
        if (m != null) {
            bank = Bank(m.groupValues[1], m.groupValues[2].toInt())
            return
        }
        m = OFFSET_PATTERNS.firstNotNullOfOrNull { it.find(body) }
        if (m != null) {
            clockOffsetMs = m.groupValues[1].toLong()
            return
        }

        // -- release --
        if (PREP_COMPLETE.containsMatchIn(body)) {
            step("quota").status = "done"
            advance("release")
            set("release", "active", "Waiting for release")
            return
        }
        m = OPENS.find(body)
        if (m != null) {
            if (quota.releaseTime == null) quota = quota.copy(releaseTime = m.groupValues[1])
            val inValue = m.groupValues[2]
            if (inValue.isNotEmpty()) {
                countdown = inValue
                remaining = inValue
                set("release", "active", "Opens in $inValue")
            } else {
                remaining = "N/A"
                set("release", "active", "Opened ${m.groupValues[3]} ago")
            }
            return
        }
        if (ALREADY_ARRIVED.containsMatchIn(body)) {
            countdown = null
            remaining = "N/A"
            set("release", "done", "Already open")
            return
        }
        if (REMAINING_NA.containsMatchIn(body)) {
            remaining = "N/A"
            advance("release")
            set("release", "active", "Waiting for quota to open")
            return
        }
        m = POLL.find(body)
        if (m != null) {
            quota = quota.copy(available = m.groupValues[2])
            set("release", "active", "Waiting for quota (${m.groupValues[2]} available)")
            return
        }
        if (QUOTA_AVAILABLE_FIRE.containsMatchIn(body)) {
            set("release", "done", "Quota available")
            return
        }
        if (FRESH_SNAPSHOT.containsMatchIn(body) || LIVE_SNAPSHOT.containsMatchIn(body)) {
            countdown = null
            remaining = "N/A"
            val r = step("release")
            if (r.status != "failed") {
                r.status = "done"
                if (r.detail.isEmpty() || RELEASE_DETAIL_WAITING.containsMatchIn(r.detail)) r.detail = "Reached"
            }
            return
        }

        // -- reserve a slot (/dms/continue race) --
        m = RACING.find(body)
        if (m != null) {
            // The release time has been reached (python prints no separate line).
            countdown = null
            remaining = "N/A"
            advance("reserve")
            set("reserve", "active", "Racing ${m.groupValues[1]} requests")
            return
        }
        m = RACER_WON.find(body)
        if (m != null) {
            set("reserve", "done", "Won in ${m.groupValues[2]} ms")
            return
        }
        if (RACER_RATE_LIMIT.containsMatchIn(body)) {
            set("reserve", "active", "Rate limited by TTD")
            return
        }
        m = QUOTA_OPEN_GAP_RELEASE.find(body)
        if (m != null && QUOTA_OPEN_GAP.containsMatchIn(body)) {
            quotaOpenGapMs = m.groupValues[1].toLong()
            return
        }

        // -- booking --
        if (STARTING_POST.containsMatchIn(body)) {
            advance("book")
            set("book", "active", "Sending booking")
            return
        }
        m = POST_DONE.find(body)
        if (m != null) {
            val elapsed = m.groupValues[2].toDoubleOrNull()?.let { jsRound(it).toString() } ?: "NaN"
            set("book", "active", "HTTP ${m.groupValues[1]} · $elapsed ms")
            return
        }
        m = BOOKING_RESPONSE.find(body)
        if (m != null) {
            val rest = m.groupValues[1]
            if (rest.isNotEmpty() && !rest.startsWith("{")) return bookingRejected(rest)
            block = Block("booking")
            return
        }
        if (CONTINUE_RESPONSE.containsMatchIn(body)) {
            block = Block("continue")
            return
        }
        if (RATE_LIMIT_RESPONSE.containsMatchIn(body)) {
            block = Block("ratelimit")
            return
        }
        m = ORDER_ID.find(body)
        if (m != null) {
            orderId = m.groupValues[1]
            set("book", "done", "Order ${m.groupValues[1]}")
            return
        }

        // -- payment --
        if (BOOKING_ACCEPTED.containsMatchIn(body)) {
            paymentStage = true
            val b = step("book")
            if (b.status != "failed") b.status = "done"
            advance("payment")
            set("payment", "active", "Opening checkout")
            return
        }
        if (PAYMENT_OBSERVED.containsMatchIn(body)) {
            advance("payment")
            set("payment", "done", "Payment completed")
            result = RunResult(
                "success",
                "Payment completed",
                "Payment completion observed. The darshan receipt is not verified here; check TTD transaction history.",
            )
            return
        }
        // Live update while the checkout tab is still open: the engine prints this
        // as soon as the gateway success and TTD's acknowledgement are seen.
        if (PAYMENT_LIVE.containsMatchIn(body)) {
            advance("payment")
            set("payment", "done", "Payment completed")
            result = RunResult(
                "success",
                "Payment completed",
                "Payment success was observed and TTD acknowledged it. Check the darshan receipt in TTD transaction history.",
            )
            return
        }
        if (GATEWAY_SUCCESS_WAITING.containsMatchIn(body)) {
            advance("payment")
            set("payment", "active", "Gateway success; waiting for TTD")
            return
        }
        m = PAYMENT_FAILED.find(body)
        if (m != null) {
            advance("payment")
            set("payment", "failed", "Payment failed")
            result = RunResult(
                "paymentFailed",
                "Payment failed",
                hideLinks(clip(m.groupValues[1], 400)).ifEmpty {
                    "The payment failed. Check TTD history before trying again."
                },
            )
            return
        }
        if (GATEWAY_NO_ACK.containsMatchIn(body)) {
            return payUncertain(
                "Check TTD history",
                "The gateway reported success, but TTD did not acknowledge it. Check TTD history before doing anything else.",
            )
        }
        if (CONFLICT.containsMatchIn(body)) {
            return payUncertain(
                "Review needed",
                "Conflicting payment evidence. Review TTD history. Do not repeat the payment or the booking.",
            )
        }
        if (PAYMENT_NOT_OBSERVED.containsMatchIn(body)) {
            advance("payment")
            set("payment", "active", "Not confirmed")
            result = RunResult(
                "pending",
                "Payment not confirmed",
                "Payment completion was not observed. Finish the payment and confirm the order in TTD history.",
            )
        }
    }

    private fun feedBlock(trimmed: String) {
        // The closing rule ends the block once it has content.
        val b = block!!
        if (RULE.containsMatchIn(trimmed)) {
            if (b.lines.isNotEmpty()) endBlock()
            return
        }
        if (trimmed.isNotEmpty()) b.lines.add(trimmed)
    }

    private fun endBlock() {
        val b = block!!
        block = null
        val text = b.lines.joinToString(" ")
        val obj = parseJsonObject(b.lines.joinToString("\n"))

        when (b.name) {
            "booking" -> {
                if (obj != null && jsTruthy(obj, "orderId") && !jsTruthy(obj, "error")) {
                    orderId = jsString(obj.get("orderId")).trim()
                    set("book", "active", "Order $orderId")
                    return
                }
                val msg = if (obj != null) firstTruthy(obj, "error", "errMsg", "message") else null
                if (msg != null || obj == null) bookingRejected(msg ?: text)
            }
            "continue" -> {
                val msg = if (obj != null) firstTruthy(obj, "message", "error") else null
                reserveFailed(msg ?: text.ifEmpty { "No usable response" })
            }
            else -> {
                // Rate limit: one or more racer bodies; take the first "error" text.
                val em = ERROR_TEXT.find(text)
                reserveFailed(em?.groupValues?.get(1) ?: "Too many requests")
            }
        }
    }

    // ---- outcomes ----

    private fun bookingRejected(msg: String) {
        val text = hideLinks(clip(msg, 300))
        failAt("book", "Rejected")
        result = RunResult(
            "failed",
            "Booking not completed",
            "TTD says: \"$text\". No payment was started.",
            ttdMessage = text,
        )
    }

    private fun reserveFailed(msg: String) {
        val text = hideLinks(clip(msg, 300))
        failAt("reserve", clip(text, 80))
        result = RunResult(
            "failed",
            "Could not reserve a slot",
            "TTD says: \"$text\". No booking was sent.",
            ttdMessage = text,
        )
    }

    private fun stopped(msg: String) {
        // A specific failure (e.g. the booking response) is clearer than the
        // generic "STOPPED:" line that follows it, so keep that one.
        if (result.status != "running" && result.status != "idle") return
        result = RunResult(
            "failed",
            "Run stopped",
            hideLinks(clip(msg, 400)).ifEmpty { "The run stopped with an error." },
        )
        failActive()
    }

    private fun uncertain(msg: String) {
        result = RunResult("uncertain", "Result unknown. Check TTD history", hideLinks(clip(msg, 400)))
        failActive()
    }

    private fun payUncertain(title: String, message: String) {
        advance("payment")
        set("payment", "failed", title)
        result = RunResult("uncertain", title, message)
    }

    /**
     * The run ended. `known = false` means the exit code is not available (a saved
     * log), so a run with no clear outcome is reported as incomplete.
     */
    fun finish(code: Int?, known: Boolean = true) {
        if (block != null) endBlock()
        running = false
        exitCode = code
        countdown = null

        if (result.status == "running" || result.status == "idle") {
            if (!known) {
                result = RunResult("incomplete", "Incomplete", "This log has no final outcome.")
            } else if (code == 0) {
                result = RunResult(
                    "pending",
                    "Run finished",
                    "The run ended without a payment confirmation. Check TTD history.",
                )
            } else if (code == null || code == 130) {
                result = RunResult("stopped", "Run stopped", "The run was stopped before it finished.")
                failActive()
            } else {
                result = RunResult("failed", "Run ended with an error", "The engine exited with code $code.")
                failActive()
            }
        }
        if (result.status == "success") {
            for (s in steps) if (s.status == "active" || s.status == "pending") s.status = "done"
        }
    }

    fun snapshot(): RunSnapshot = RunSnapshot(
        running = running,
        exitCode = exitCode,
        startedAt = startedAt,
        username = username,
        userId = userId,
        bank = bank,
        orderId = orderId,
        quota = quota,
        clockOffsetMs = clockOffsetMs,
        quotaOpenGapMs = quotaOpenGapMs,
        countdown = countdown,
        remaining = remaining,
        latest = latest,
        steps = steps.map { StepState(it.id, it.label, it.status, it.detail) },
        result = result,
    )

    companion object {
        private val TICK = Regex("^Remaining Time (\\d\\d:\\d\\d:\\d\\d)\\b")
        private val NUMBERED = Regex("^\\[(\\d+)\\]\\s+\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?\\s+(.*)$")
        private val STOPPED = Regex("^STOPPED:\\s*(.*)$")
        private val UNKNOWN_RESULT = Regex("^UNKNOWN RESULT:\\s*(.*)$")
        private val STOPPED_SIGINT = Regex("^Stopped\\. If an attempt file exists")
        private val LOGGING_IN = Regex("^Logging in as (.+?) \\(POST")
        private val LOGIN_OK = Regex("^Login OK\\. Authenticated as userId (\\d+)")
        private val PREP_1 = Regex("^\\[prep 1/\\d+\\]")
        private val PROFILE_MATCHES = Regex("^Profile matches the authenticated account")
        private val PREP_3 = Regex("^\\[prep 3/\\d+\\]")
        private val QUOTA_LINE = Regex(
            "^Available Quota (?:for \\S+ )?\\(Current Day\\):\\s*(.*?) \\| Quota Release Time:\\s*(.*?) \\| " +
                "Reporting Time:\\s*(.*?) \\| Payment Pending:\\s*(.*?) \\| Success:\\s*(.*)$",
        )
        private val GATEWAY = Regex("^(\\S+) gateway selected \\(pgId=(\\d+)")
        private val OFFSET_PATTERNS = listOf(
            Regex("^NTP clock offset ([+-]?\\d+) ms"),
            Regex("^Using offset ([+-]?\\d+) ms"),
            Regex("^NTP disabled; using TTD Date-header offset ([+-]?\\d+) ms"),
            // Python engine: TTD Date-header measurement (default) and its refinement.
            Regex("^TTD server clock offset (?:refined to )?([+-]?\\d+) ms"),
        )
        private val PREP_COMPLETE = Regex("^Preparation complete")
        private val OPENS = Regex(
            "opens \\(TTD quotaReleaseTime\\): (\\S+) IST — (?:in (\\d\\d:\\d\\d:\\d\\d)|(\\d\\d:\\d\\d:\\d\\d) ago)",
        )
        private val ALREADY_ARRIVED = Regex("^Scheduled /dms/continue start has already arrived")
        private val REMAINING_NA = Regex("^Remaining Time N/A")
        private val POLL = Regex("^Poll (\\d+): quotaCount=(\\d+)")
        private val QUOTA_AVAILABLE_FIRE = Regex("^Quota is available; will fire")
        private val FRESH_SNAPSHOT = Regex("^Fetching fresh quota snapshot at release time")
        private val LIVE_SNAPSHOT = Regex("^\\d+ s to release: fetching live quota snapshot")
        private val RELEASE_DETAIL_WAITING = Regex("^Opens in|^Waiting")
        private val RACING = Regex("^Racing (\\d+) concurrent /dms/continue")
        private val RACER_WON = Regex("^/dms/continue racer (\\d+) WON in (\\d+) ms")
        private val RACER_RATE_LIMIT = Regex("^/dms/continue racer \\d+: TTD rate limit")
        private val QUOTA_OPEN_GAP_RELEASE = Regex("\\(release ([+-]?\\d+) ms,")
        private val QUOTA_OPEN_GAP = Regex("^Quota-open gap")
        private val STARTING_POST = Regex("^Starting POST /dms/srivaniCurrentDayDarshanBooking")
        private val POST_DONE = Regex("^POST /dms/srivaniCurrentDayDarshanBooking .*HTTP (\\d+); elapsed ([\\d.]+) ms")
        private val BOOKING_RESPONSE = Regex("^BOOKING RESPONSE \\(srivani-response\\):\\s*(.*)$")
        private val CONTINUE_RESPONSE = Regex("^CONTINUE RESPONSE \\(dms/continue\\):")
        private val RATE_LIMIT_RESPONSE = Regex("^TTD RATE LIMIT RESPONSE")
        private val ORDER_ID = Regex("^Order ID:\\s*(\\S+)")
        private val BOOKING_ACCEPTED = Regex("^Booking request accepted by TTD")
        private val PAYMENT_OBSERVED = Regex("^Payment completion observed\\.")
        private val PAYMENT_LIVE = Regex("payment success and the matching TTD acknowledgement were observed")
        private val GATEWAY_SUCCESS_WAITING =
            Regex("reported payment success\\. Waiting for the matching TTD acknowledgement")
        private val PAYMENT_FAILED = Regex("^Payment failed:\\s*(.*)$")
        private val GATEWAY_NO_ACK = Regex("^Gateway success observed, but TTD acknowledgement was not observed")
        private val CONFLICT = Regex("^Conflicting payment evidence")
        private val PAYMENT_NOT_OBSERVED = Regex("^Payment completion was not observed")
        private val ERROR_TEXT = Regex("\"error\":\\s*\"([^\"]+)\"")

        /**
         * `JSON.parse` followed by the dashboard's `obj && typeof obj === 'object'` check: an object, an
         * empty stand-in for any other JSON value (arrays, numbers), or null for `null` / invalid JSON.
         */
        private fun parseJsonObject(text: String): JSONObject? = try {
            val tokener = JSONTokener(text)
            val value = tokener.nextValue()
            if (tokener.nextClean() != 0.toChar()) {
                null
            } else if (value === JSONObject.NULL) {
                null
            } else {
                value as? JSONObject ?: JSONObject()
            }
        } catch (_: Exception) {
            null
        }

        /** JS `Math.round` (half rounds up). */
        private fun jsRound(v: Double): Long = Math.floor(v + 0.5).toLong()

        /** JS truthiness of a JSON property: present, non-null, and not false/0/"". */
        private fun jsTruthy(o: JSONObject, key: String): Boolean {
            if (!o.has(key) || o.isNull(key)) return false
            return when (val v = o.get(key)) {
                is Boolean -> v
                is Number -> v.toDouble() != 0.0 && !v.toDouble().isNaN()
                is String -> v.isNotEmpty()
                else -> true
            }
        }

        /** `String(value)` as JS would print it for the JSON scalars the engine emits. */
        private fun jsString(v: Any): String = when (v) {
            is Double -> if (v == Math.floor(v) && !v.isInfinite()) v.toLong().toString() else v.toString()
            else -> v.toString()
        }

        /** `a || b || c` over the named properties, as a string (null when none is truthy). */
        private fun firstTruthy(o: JSONObject, vararg keys: String): String? {
            for (k in keys) if (jsTruthy(o, k)) return jsString(o.get(k))
            return null
        }
    }
}

/** Summarise a finished transcript (a saved booking log). */
fun summarizeLog(text: String): RunSnapshot {
    val s = RunSummary()
    s.start(0)
    for (line in text.split("\n")) s.feed(line)
    s.finish(null, known = false)
    return s.snapshot()
}
