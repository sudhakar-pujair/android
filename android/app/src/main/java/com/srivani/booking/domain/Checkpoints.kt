package com.srivani.booking.domain

/**
 * The 7 booking checkpoints shown on Run and in the result view. Derived from the existing
 * [RunSnapshot] steps and the transcript lines; RunSummary and its JSON are unchanged.
 */
enum class CheckpointState { Done, Current, Todo, Failed, Skipped }

data class Checkpoint(
    val n: Int,
    val title: String,
    val state: CheckpointState,
    /** Wall-clock time from the transcript (`HH:MM:SS[.mmm]`), or null when not observed. */
    val time: String? = null,
    val detail: String = "",
)

data class CheckpointProgress(val checkpoints: List<Checkpoint>) {
    val doneCount: Int get() = checkpoints.count { it.state == CheckpointState.Done }
    val total: Int get() = checkpoints.size

    /** "N / 7" */
    val label: String get() = "$doneCount / $total"

    /** The first failed checkpoint, if any. */
    val failed: Checkpoint? get() = checkpoints.firstOrNull { it.state == CheckpointState.Failed }
}

val CHECKPOINT_TITLES: List<String> = listOf(
    "Reserve username",
    "TTD login",
    "Prepare",
    "Countdown & quota refresh",
    "Get nonce (/dms/continue)",
    "Book (sent once)",
    "Pay & confirm",
)

private val STAMP = Regex("^\\[\\d+]\\s+(\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?)\\s")
private val PREP = Regex("\\[prep (\\d+)/(\\d+)]")

private fun stateOf(status: String): CheckpointState = when (status) {
    "done" -> CheckpointState.Done
    "active" -> CheckpointState.Current
    "failed" -> CheckpointState.Failed
    "skipped" -> CheckpointState.Skipped
    else -> CheckpointState.Todo
}

/** Prepare = account + quota steps: failed if either failed, done if both done, current once one started. */
private fun combine(a: StepState, b: StepState): CheckpointState {
    val s = listOf(stateOf(a.status), stateOf(b.status))
    return when {
        CheckpointState.Failed in s -> CheckpointState.Failed
        s.all { it == CheckpointState.Done } -> CheckpointState.Done
        s.all { it == CheckpointState.Skipped } -> CheckpointState.Skipped
        CheckpointState.Current in s || CheckpointState.Done in s -> CheckpointState.Current
        else -> CheckpointState.Todo
    }
}

/**
 * @param reserve state of checkpoint 1 (sheet lock), supplied by the controller; null derives it:
 *   done once the transcript names a username or sign-in has started, otherwise current while running, else todo.
 * @param reserveTime when the lock was taken (`HH:MM:SS`), if known.
 */
fun buildCheckpoints(
    snapshot: RunSnapshot,
    lines: List<String> = emptyList(),
    reserve: CheckpointState? = null,
    reserveTime: String? = null,
    reserveDetail: String? = null,
): CheckpointProgress {
    var last: String? = null
    var loginAt: String? = null
    var prepAt: String? = null
    var refreshAt: String? = null
    var nonceAt: String? = null
    var bookAt: String? = null
    var payAt: String? = null
    var prepSeen = 0
    var prepTotal = 0
    for (raw in lines) {
        val t = raw.replace("\r", "").trim()
        STAMP.find(t)?.let { last = it.groupValues[1] }
        PREP.find(t)?.let {
            prepSeen = maxOf(prepSeen, it.groupValues[1].toInt())
            prepTotal = maxOf(prepTotal, it.groupValues[2].toInt())
        }
        when {
            t.contains("Login OK") && loginAt == null -> loginAt = last
            t.contains("Preparation complete") && prepAt == null -> prepAt = last
            t.contains("Fetching fresh quota snapshot") && refreshAt == null -> refreshAt = last
            RACER_WON_RE.containsMatchIn(t) && nonceAt == null -> nonceAt = last
            t.contains("response received") && t.contains("srivaniCurrentDayDarshanBooking") && bookAt == null ->
                bookAt = last
            t.contains("Payment completion observed") || t.contains("Payment success was observed") ->
                if (payAt == null) payAt = last
        }
    }
    val byId = snapshot.steps.associateBy { it.id }
    fun step(id: String) = byId[id] ?: StepState(id, id, "pending", "")

    val reserveState = reserve ?: when {
        snapshot.username != null || step("signin").status != "pending" -> CheckpointState.Done
        snapshot.running -> CheckpointState.Current
        else -> CheckpointState.Todo
    }
    val prepState = combine(step("account"), step("quota"))
    val prepDetail = when {
        prepTotal == 0 -> ""
        prepState == CheckpointState.Done -> "$prepTotal / $prepTotal checks"
        else -> "$prepSeen / $prepTotal checks"
    }
    val raw = listOf(
        Checkpoint(1, CHECKPOINT_TITLES[0], reserveState, reserveTime, reserveDetail ?: ""),
        Checkpoint(2, CHECKPOINT_TITLES[1], stateOf(step("signin").status), loginAt, step("signin").detail),
        Checkpoint(3, CHECKPOINT_TITLES[2], prepState, prepAt, prepDetail),
        Checkpoint(4, CHECKPOINT_TITLES[3], stateOf(step("release").status), refreshAt, step("release").detail),
        Checkpoint(5, CHECKPOINT_TITLES[4], stateOf(step("reserve").status), nonceAt, step("reserve").detail),
        Checkpoint(6, CHECKPOINT_TITLES[5], stateOf(step("book").status), bookAt, step("book").detail),
        Checkpoint(7, CHECKPOINT_TITLES[6], stateOf(step("payment").status), payAt, step("payment").detail),
    )
    // Nothing after a failed checkpoint can have run.
    var failed = false
    val fixed = raw.map { c ->
        val out = if (failed && (c.state == CheckpointState.Todo || c.state == CheckpointState.Current)) {
            c.copy(state = CheckpointState.Skipped)
        } else {
            c
        }
        if (c.state == CheckpointState.Failed) failed = true
        out
    }.map { c ->
        val keepTime = c.state == CheckpointState.Done || c.state == CheckpointState.Failed
        if (keepTime) c else c.copy(time = null)
    }
    // While running with no active step, the first todo is the one being worked on.
    val withCurrent = if (snapshot.running && fixed.none { it.state == CheckpointState.Current }) {
        val i = fixed.indexOfFirst { it.state == CheckpointState.Todo }
        fixed.mapIndexed { idx, c -> if (idx == i) c.copy(state = CheckpointState.Current) else c }
    } else {
        fixed
    }
    return CheckpointProgress(withCurrent)
}

/** Convenience: checkpoints of a whole saved transcript. */
fun checkpointsOfTranscript(text: String): CheckpointProgress =
    buildCheckpoints(summarizeLog(text), text.split("\n"))
