package com.srivani.booking.domain

import com.srivani.booking.domain.CheckpointState.Current
import com.srivani.booking.domain.CheckpointState.Done
import com.srivani.booking.domain.CheckpointState.Failed
import com.srivani.booking.domain.CheckpointState.Skipped
import com.srivani.booking.domain.CheckpointState.Todo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class CheckpointsTest {
    private fun fixture(name: String) =
        File(javaClass.classLoader!!.getResource("fixtures/$name.log")!!.toURI()).readText()

    private fun states(name: String) = checkpointsOfTranscript(fixture(name)).checkpoints.map { it.state }

    @Test
    fun everyFixtureYieldsSevenCheckpointsAndNothingRunsAfterAFailure() {
        val dir = File(javaClass.classLoader!!.getResource("fixtures")!!.toURI())
        val names = dir.listFiles { f -> f.name.endsWith(".log") }!!.map { it.name.removeSuffix(".log") }
        assertTrue(names.size >= 15)
        for (n in names) {
            val p = checkpointsOfTranscript(fixture(n))
            assertEquals(n, 7, p.checkpoints.size)
            assertEquals(n, (1..7).toList(), p.checkpoints.map { it.n })
            assertEquals(n, CHECKPOINT_TITLES, p.checkpoints.map { it.title })
            val firstFailed = p.checkpoints.indexOfFirst { it.state == Failed }
            if (firstFailed >= 0) {
                assertTrue(n, p.checkpoints.drop(firstFailed + 1).all { it.state == Skipped })
            }
            assertTrue(n, p.label.endsWith(" / 7"))
        }
    }

    @Test
    fun success() {
        val p = checkpointsOfTranscript(fixture("success"))
        assertEquals(List(7) { Done }, p.checkpoints.map { it.state })
        assertEquals("7 / 7", p.label)
        assertNull(p.failed)
    }

    @Test
    fun rejectedFailsAtBookAndSkipsPayment() {
        val p = checkpointsOfTranscript(fixture("rejected"))
        assertEquals(listOf(Done, Done, Done, Done, Done, Failed, Skipped), p.checkpoints.map { it.state })
        assertEquals("5 / 7", p.label)
        assertEquals(6, p.failed!!.n)
        assertEquals("15:35:45.943", p.checkpoints[5].time)
        assertEquals("15:35:45.722", p.checkpoints[4].time)
        assertNull(p.checkpoints[6].time)
    }

    @Test
    fun loginFailed() {
        assertEquals(listOf(Done, Failed, Skipped, Skipped, Skipped, Skipped, Skipped), states("login-failed"))
    }

    @Test
    fun countdownStopped() {
        assertEquals(listOf(Done, Done, Done, Failed, Skipped, Skipped, Skipped), states("countdown-stopped"))
    }

    @Test
    fun paymentOutcomes() {
        assertEquals(listOf(Done, Done, Done, Done, Done, Done, Failed), states("payment-failed"))
        assertEquals(listOf(Done, Done, Done, Done, Done, Done, Failed), states("payment-conflict"))
        assertEquals(listOf(Done, Done, Done, Done, Done, Done, Current), states("payment-not-observed"))
        assertEquals(List(7) { Done }, states("razorpay-live"))
    }

    @Test
    fun soldOutAndRateLimitAndContinueError() {
        assertEquals(listOf(Done, Done, Done, Failed, Skipped, Skipped, Skipped), states("python-soldout"))
        assertEquals(listOf(Done, Done, Done, Done, Failed, Skipped, Skipped), states("ratelimit"))
        // continue-error: the release step is still active when the continue step fails.
        assertEquals(listOf(Done, Done, Done, Current, Failed, Skipped, Skipped), states("continue-error"))
    }

    @Test
    fun incompleteTranscriptHasTodoAndNoRunningCurrent() {
        val s = summarizeLog(fixture("na-release"))
        val p = buildCheckpoints(s, fixture("na-release").split("\n"))
        assertEquals(listOf(Done, Done, Done, Done, Todo, Todo, Todo), p.checkpoints.map { it.state })
    }

    @Test
    fun freshRunHasLoginCurrentAndLaterTodo() {
        val rs = RunSummary()
        rs.start(0)
        val p = buildCheckpoints(rs.snapshot())
        assertEquals(listOf(Done, Current, Todo, Todo, Todo, Todo, Todo), p.checkpoints.map { it.state })
        assertEquals("1 / 7", p.label)
    }

    @Test
    fun reserveStateIsSuppliedByTheController() {
        val s = summarizeLog(fixture("success"))
        val p = buildCheckpoints(s, emptyList(), reserve = Failed, reserveTime = "00:41", reserveDetail = "already locked")
        assertEquals(Failed, p.checkpoints[0].state)
        assertEquals("00:41", p.checkpoints[0].time)
        assertEquals("already locked", p.checkpoints[0].detail)
    }

    @Test
    fun prepareDetailCountsChecks() {
        val p = checkpointsOfTranscript(fixture("success"))
        assertTrue(p.checkpoints[2].detail.endsWith("checks"))
    }
}
