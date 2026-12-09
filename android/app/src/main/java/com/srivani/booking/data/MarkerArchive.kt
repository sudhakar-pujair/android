package com.srivani.booking.data

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Moves leftover attempt/payment marker files out of the way before a run so the engine's
 * "Attempt already exists" guard never blocks a fresh Start (port of dashboard `archiveMarkers`).
 * Markers are moved, never deleted: `<logRoot>/attempt/<stamp>-srivani-attempt.json` and
 * `<logRoot>/payment/<stamp>-srivani-payment.json`. Best effort; the engine's own guard is the backstop.
 */
class MarkerArchive(
    private val markerDir: File,
    private val logRoot: File,
    private val now: () -> Long = System::currentTimeMillis,
) {
    val attemptFile: File get() = File(markerDir, ATTEMPT)
    val paymentFile: File get() = File(markerDir, PAYMENT)

    fun archive(): List<File> {
        val stamp = STAMP.format(Instant.ofEpochMilli(now()).atOffset(ZoneOffset.UTC))
        val moved = mutableListOf<File>()
        for ((name, sub) in listOf(ATTEMPT to "attempt", PAYMENT to "payment")) {
            val src = File(markerDir, name)
            // NOFOLLOW so a symlink marker (mid-flight) is detected too.
            if (!Files.exists(src.toPath(), LinkOption.NOFOLLOW_LINKS)) continue
            try {
                val dir = File(logRoot, sub).also { it.mkdirs() }
                val dest = File(dir, "$stamp-$name")
                Files.move(src.toPath(), dest.toPath())
                moved += dest
            } catch (_: Exception) {
                // best effort
            }
        }
        return moved
    }

    companion object {
        const val ATTEMPT = "srivani-attempt.json"
        const val PAYMENT = "srivani-payment.json"
        private val STAMP = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH-mm-ss-SSS'Z'")
    }
}
