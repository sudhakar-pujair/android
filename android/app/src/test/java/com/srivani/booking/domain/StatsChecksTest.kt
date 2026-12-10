package com.srivani.booking.domain

import com.srivani.booking.data.AppsScriptUser
import com.srivani.booking.data.RunLogEntry
import com.srivani.booking.data.usernameStats
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class StatsChecksTest {
    private fun fixture(name: String) =
        File(javaClass.classLoader!!.getResource("fixtures/$name.log")!!.toURI()).readText()

    private fun entry(n: Int, status: String) =
        RunLogEntry("run-$n.log", null, 0, null, null, null, status, "", "")

    @Test
    fun raceInfoFromTranscripts() {
        val r = parseRaceInfo(fixture("success").split("\n"))
        assertEquals(10, r.racers)
        assertEquals(1, r.winner)
        assertEquals(182, r.nonceMs)
        assertNull(r.hedgesSent)
        assertNull(r.hedgeWinner)
        assertEquals(2, parseRaceInfo(fixture("python-submit").split("\n")).winner)
        assertEquals(2, parseRaceInfo(fixture("ratelimit").split("\n")).racersSeen)
    }

    @Test
    fun raceInfoHedgesAndRanges() {
        val r = parseRaceInfo(
            listOf(
                "[14] 09:03:00.034 Racing 3 concurrent /dms/continue requests",
                "  -> racers 1-3: not open yet",
                "[15] 09:03:00.384 hedge 1 sent",
                "[16] 09:03:06.247 hedge 1 WON in 5906 ms.",
            ),
        )
        assertEquals(3, r.racers)
        assertEquals(3, r.racersSeen)
        assertEquals(1, r.hedgesSent)
        assertEquals(1, r.hedgeWinner)
        assertEquals(5906, r.nonceMs)
        val none = parseRaceInfo(emptyList())
        assertNull(none.racers)
        assertNull(none.nonceMs)
    }

    @Test
    fun outcomesAndFilters() {
        assertEquals(RunOutcome.Booked, outcomeOf("success"))
        assertEquals(RunOutcome.Failed, outcomeOf("failed"))
        assertEquals(RunOutcome.Failed, outcomeOf("paymentFailed"))
        assertEquals(RunOutcome.Unknown, outcomeOf("uncertain"))
        assertEquals(RunOutcome.Unknown, outcomeOf("incomplete"))
        val runs = listOf(entry(3, "success"), entry(2, "failed"), entry(1, "uncertain"))
        assertEquals(3, filterRuns(runs, HistoryFilter.All).size)
        assertEquals(listOf("run-3.log"), filterRuns(runs, HistoryFilter.Booked).map { it.name })
        assertEquals(listOf("run-2.log"), filterRuns(runs, HistoryFilter.Failed).map { it.name })
        assertEquals(listOf("run-1.log"), filterRuns(runs, HistoryFilter.Unknown).map { it.name })
    }

    @Test
    fun statsValues() {
        val runs = listOf(
            StatsRun("a", RunOutcome.Booked, 6000),
            StatsRun("b", RunOutcome.Failed, 5800),
            StatsRun("c", RunOutcome.Unknown, null),
        )
        val s = computeRunStats(runs)
        assertEquals(listOf(RunOutcome.Unknown, RunOutcome.Failed, RunOutcome.Booked), s.last)
        assertEquals("1 / 3", s.successRate)
        assertEquals(5900L, s.avgNonceMs)
        assertEquals("5.9 s", s.avgNonceLabel)
        val empty = computeRunStats(emptyList())
        assertNull(empty.successRate)
        assertNull(empty.avgNonceMs)
        assertNull(empty.avgNonceLabel)
        assertNull(computeRunStats(listOf(StatsRun("x", RunOutcome.Failed, null))).avgNonceLabel)
    }

    @Test
    fun statsRunReadsNonceFromTranscript() {
        assertEquals(182, statsRunOf(entry(1, "success"), fixture("success")).nonceMs)
        assertNull(statsRunOf(entry(1, "success"), null).nonceMs)
        assertNull(statsRunOf(entry(1, "failed"), fixture("login-failed")).nonceMs)
    }

    private fun p(age: Int = 40, id: String = "123456789012") = Pilgrim("N", age, "M", "Aadhaar", id)

    @Test
    fun pilgrimChecks() {
        val ok = pilgrimChecks(listOf(p(), p(), p(), p()), donationInr = 40000)
        assertTrue(ok.all { it.ok })
        assertEquals("4 ≤ 4", ok[2].detail)
        val bad = pilgrimChecks(listOf(p(age = 0), p(id = "1234")), donationInr = 10000)
        assertFalse(bad[0].ok)
        assertFalse(bad[1].ok)
        assertFalse(bad[2].ok)
        assertEquals("2 ≤ 1", bad[2].detail)
        val none = pilgrimChecks(listOf(p()), donationInr = null)
        assertEquals("unavailable", none[2].detail)
        assertFalse(pilgrimChecks(emptyList(), 10000)[0].ok)
        assertFalse(pilgrimChecks(listOf(p(id = "12345678901a")))[1].ok)
    }

    private fun snap(name: String) = summarizeLog(fixture(name))
    private fun ids(name: String) = suggestionsFor(snap(name), fixture(name).split("\n")).map { it.id }

    @Test
    fun suggestions() {
        assertTrue("sold-out" in ids("rejected"))
        assertTrue("rate-limited" in ids("ratelimit"))
        assertTrue("payment-not-observed" in ids("payment-not-observed"))
        assertTrue("uncertain" in ids("unknown-result"))
        assertTrue("nonce-late" in ids("rejected")) // quota-open gap 23565727 ms
        assertTrue(ids("success").isEmpty())
    }

    @Test
    fun usernameCounts() {
        val plain = usernameStats(listOf(AppsScriptUser("a", 0, 0), AppsScriptUser("b", 1, 2)))
        assertEquals(2, plain.available)
        assertNull(plain.lockedByOthers)
        assertNull(plain.bookedToday)
        val rich = usernameStats(
            listOf(
                AppsScriptUser("a", 0, 0, locked = false, bookedToday = 1),
                AppsScriptUser("b", 0, 0, locked = true, lockedBy = "x", bookedToday = 2),
                AppsScriptUser("c", 0, 0, locked = true),
            ),
            thisPhone = "c",
        )
        assertEquals(1, rich.available)
        assertEquals(1, rich.lockedByOthers)
        assertEquals(3, rich.bookedToday)
        assertNull(usernameStats(emptyList()).lockedByOthers)
    }
}
