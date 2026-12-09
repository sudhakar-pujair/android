package com.srivani.booking.domain

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Test
import java.time.Instant

class StartPlannerTest {
    private val hour = 3_600_000L
    private val threshold = 5 * hour
    private val lead = 30 * 60_000L
    private val now = Instant.parse("2026-11-11T03:30:00Z").toEpochMilli() // 09:00:00 IST

    @Test
    fun releaseFarAwayIsScheduledThirtyMinutesBeforeTheRelease() {
        val release = now + 8 * hour + 30 * 60_000L
        assertEquals(StartPlan.Scheduled(release - lead), StartPlanner.plan(now, release, threshold, lead))
    }

    @Test
    fun nearPassedOrUnknownReleaseStartsImmediately() {
        assertEquals(StartPlan.Immediate, StartPlanner.plan(now, now + 4 * hour, threshold, lead))
        assertEquals(StartPlan.Immediate, StartPlanner.plan(now, now + threshold, threshold, lead))
        assertEquals(StartPlan.Immediate, StartPlanner.plan(now, now - hour, threshold, lead))
        assertEquals(StartPlan.Immediate, StartPlanner.plan(now, null, threshold, lead))
    }

    @Test
    fun leadNotShorterThanThresholdIsRejected() {
        for (l in listOf(threshold, threshold + 1)) {
            try {
                StartPlanner.plan(now, now + 9 * hour, threshold, l)
                fail("expected rejection")
            } catch (_: IllegalArgumentException) {
            }
        }
    }

    @Test
    fun parsesTheEnginesWhenLineAndAnchorsItToTodayInIst() {
        assertEquals("17:30:00", StartPlanner.parseReleaseLine("     -> Server-reported quota release time: 17:30:00 IST."))
        assertNull(StartPlanner.parseReleaseLine("Server did not report a quotaReleaseTime for today."))
        assertEquals(Instant.parse("2026-11-11T12:00:00Z").toEpochMilli(), StartPlanner.releaseEpochMs("17:30:00", now))
        // 23:30 UTC is already the next IST day (05:00): "today" follows IST.
        val late = Instant.parse("2026-11-11T23:30:00Z").toEpochMilli()
        assertEquals(Instant.parse("2026-11-12T04:30:00Z").toEpochMilli(), StartPlanner.releaseEpochMs("10:00:00", late))
        assertNull(StartPlanner.releaseEpochMs("25:99:00", now))
    }
}
