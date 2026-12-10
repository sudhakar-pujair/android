package com.srivani.booking.domain

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LogViewTest {
    private val text = "[01] Loading\n[02] debug: internal\n[03] Payment via WLPG\nSTOPPED\n"

    @Test
    fun tabsSplitTheTranscript() {
        assertEquals(listOf("[01] Loading", "[03] Payment via WLPG", "STOPPED"), linesForTab(text, LogTab.Booking))
        assertEquals(4, linesForTab(text, LogTab.Debug).size)
        assertEquals(listOf("[03] Payment via WLPG"), linesForTab(text, LogTab.Payment))
    }

    @Test
    fun shareTextNeverCarriesPasswordOrToken() {
        val raw = "login password=hunter2secret ok\n" +
            "{\"token\": \"abc.def.ghi\", \"userId\": 1}\n" +
            "ttd-auth-token: tok-12345\nAuthorization: Bearer eyJhbGciOi.payload.sig\n" +
            "typed Sup3rSecret here\nHTTP 200"
        val out = redactForShare(raw, listOf("Sup3rSecret"))
        for (secret in listOf("hunter2secret", "abc.def.ghi", "tok-12345", "eyJhbGciOi", "Sup3rSecret")) {
            assertFalse("leaked $secret", out.contains(secret))
        }
        assertTrue(out.contains("HTTP 200"))
        assertTrue(out.contains("\"userId\": 1"))
    }

    @Test
    fun plainTranscriptIsUnchanged() {
        assertEquals(text, redactForShare(text))
    }
}
