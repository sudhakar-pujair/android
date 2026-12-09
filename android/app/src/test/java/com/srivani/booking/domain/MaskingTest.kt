package com.srivani.booking.domain

import org.junit.Assert.assertEquals
import org.junit.Test

class MaskingTest {
    @Test
    fun maskIdKeepsTheLastFourOfLongNumbers() {
        assertEquals("********9012", maskId("123456789012"))
        assertEquals("*2345", maskId("12345"))
    }

    @Test
    fun maskIdHidesShortNumbersCompletely() {
        assertEquals("", maskId(""))
        assertEquals("*", maskId("1"))
        assertEquals("****", maskId("1234"))
    }

    @Test
    fun maskUpiHidesTheHandleButKeepsTheBank() {
        assertEquals("*****@okbank", maskUpi("asha1@okbank"))
        assertEquals("@bank", maskUpi("@bank"))
        assertEquals("*@", maskUpi("a@"))
    }

    @Test
    fun maskUpiUsesTheLastAt() {
        assertEquals("***@c", maskUpi("a@b@c"))
    }

    @Test
    fun maskUpiWithoutAtHidesEverythingAndEmptyIsUnchanged() {
        assertEquals("*****", maskUpi("12345"))
        assertEquals("", maskUpi(""))
    }
}
