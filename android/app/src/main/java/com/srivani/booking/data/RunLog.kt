package com.srivani.booking.data

import com.srivani.booking.domain.RunSnapshot
import com.srivani.booking.domain.summarizeLog
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions
import java.time.Instant
import java.time.ZoneOffset

/** Filesystem-safe per-run token `YYYYMMDD-HHMMSS-mmm` in IST (dashboard `bookingLogStamp`). */
fun bookingLogStamp(nowMs: Long): String {
    val ist = Instant.ofEpochMilli(nowMs + 19_800_000L).atOffset(ZoneOffset.UTC)
    fun p(n: Int, w: Int = 2) = n.toString().padStart(w, '0')
    return "${p(ist.year, 4)}${p(ist.monthValue)}${p(ist.dayOfMonth)}-" +
        "${p(ist.hour)}${p(ist.minute)}${p(ist.second)}-${p((nowMs % 1000).toInt(), 3)}"
}

private val NAME_RE = Regex("^run-(\\d{4})(\\d{2})(\\d{2})-(\\d{2})(\\d{2})(\\d{2})-(\\d{3})\\.log$")

/** `run-20261111-153545-218.log` to an ISO time (stamped in IST), or null. */
fun startedAtFromName(name: String): String? {
    val m = NAME_RE.find(name) ?: return null
    val g = m.groupValues
    return "${g[1]}-${g[2]}-${g[3]}T${g[4]}:${g[5]}:${g[6]}.${g[7]}+05:30"
}

/** Write side of one run's transcript. Never throws: a log-file problem must not break a booking run. */
class RunLogWriter internal constructor(val file: File?, private var out: FileOutputStream?) {
    @Synchronized
    fun write(line: String) {
        val o = out ?: return
        try {
            o.write((line + "\n").toByteArray(Charsets.UTF_8))
            o.flush()
        } catch (_: Exception) {
            // ignore
        }
    }

    @Synchronized
    fun close() {
        try {
            out?.close()
        } catch (_: Exception) {
            // ignore
        }
        out = null
    }
}

data class RunLogEntry(
    val name: String,
    val startedAt: String?,
    val size: Long,
    val username: String?,
    val bank: String?,
    val orderId: String?,
    val resultStatus: String,
    val resultTitle: String,
    val resultMessage: String,
)

/**
 * Transcripts under `<root>/booking/run-<stamp>.log` (owner-only files). Feeds Logs > Recent runs.
 * `root` must be private app storage (no-backup dir); transcripts hold no token or password.
 */
class RunLogStore(private val root: File) {
    private val dir get() = File(root, "booking")

    fun open(nowMs: Long = System.currentTimeMillis()): RunLogWriter {
        val target = File(dir, "run-${bookingLogStamp(nowMs)}.log")
        return try {
            dir.mkdirs()
            val path = target.toPath()
            try {
                Files.createFile(path, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
            } catch (_: java.nio.file.FileAlreadyExistsException) {
                // same-millisecond collision: append
            } catch (_: UnsupportedOperationException) {
                Files.createFile(path)
            }
            RunLogWriter(target, FileOutputStream(target, true))
        } catch (_: Exception) {
            RunLogWriter(null, null)
        }
    }

    /** Newest first, like `/api/runs`. */
    fun list(): List<RunLogEntry> {
        val files = dir.listFiles { f -> f.isFile && NAME_RE.matches(f.name) } ?: return emptyList()
        return files.sortedByDescending { it.name }.map { f ->
            val summary: RunSnapshot? = try {
                summarizeLog(f.readText(Charsets.UTF_8))
            } catch (_: Exception) {
                null
            }
            RunLogEntry(
                name = f.name,
                startedAt = startedAtFromName(f.name),
                size = f.length(),
                username = summary?.username,
                bank = summary?.bank?.name,
                orderId = summary?.orderId,
                resultStatus = summary?.result?.status ?: "incomplete",
                resultTitle = summary?.result?.title ?: "Incomplete",
                resultMessage = summary?.result?.message ?: "",
            )
        }
    }

    /** The transcript text for a listed run, or null for an unknown or invalid name. */
    fun read(name: String): String? = resolve(name)?.takeIf { it.isFile }?.readText(Charsets.UTF_8)

    fun delete(name: String): Boolean = resolve(name)?.takeIf { it.isFile }?.delete() ?: false

    private fun resolve(name: String): File? = if (NAME_RE.matches(name)) File(dir, name) else null
}
