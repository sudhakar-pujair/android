package com.srivani.booking.service

import com.srivani.booking.service.TimeoutPolicy.Decision
import org.junit.Assert.assertEquals
import org.junit.Test

class TimeoutPolicyTest {
    @Test
    fun idleServiceJustStops() {
        assertEquals(Decision.STOP_SERVICE, TimeoutPolicy.decide(running = false, bookingPostSent = false))
        assertEquals(Decision.STOP_SERVICE, TimeoutPolicy.decide(running = false, bookingPostSent = true))
    }

    @Test
    fun waitingRunBeforeThePostIsStopped() {
        assertEquals(Decision.STOP_RUN, TimeoutPolicy.decide(running = true, bookingPostSent = false))
    }

    @Test
    fun runIsNeverCancelledOnceTheBookingPostWasSent() {
        assertEquals(Decision.KEEP_RUN_DETACHED, TimeoutPolicy.decide(running = true, bookingPostSent = true))
    }
}
