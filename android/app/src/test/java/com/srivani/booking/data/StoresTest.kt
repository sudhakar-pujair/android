package com.srivani.booking.data

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class StoresTest {
    @get:Rule
    val tmp = TemporaryFolder()

    private val sessionJson =
        """{"username":"Tester@X.com","userId":4242,"token":"tok","cookies":{"a":"b"},"createdAt":"2026-01-01T10:00:00.000Z","lastActiveAt":"2026-01-01T10:05:00+00:00"}"""

    @Test
    fun sessionMetaExposesOnlyNonSecretFields() {
        val m = SessionMeta.parse(sessionJson)!!
        assertEquals(SessionMeta("Tester@X.com", "4242", "2026-01-01T10:00:00.000Z", "2026-01-01T10:05:00+00:00"), m)
        assertFalse(m.toString().contains("tok"))
        assertTrue(m.matches(" tester@x.com "))
        assertFalse(m.matches("other@x.com"))
        assertFalse(m.matches(null))
        assertEquals(java.time.Instant.parse("2026-01-01T10:05:00Z").toEpochMilli(), m.lastActiveMillis())
    }

    @Test
    fun sessionMetaRejectsIncompleteOrBrokenSessions() {
        assertNull(SessionMeta.parse(null))
        assertNull(SessionMeta.parse("not json"))
        assertNull(SessionMeta.parse("""{"username":"a","userId":1}"""))
        assertNull(SessionMeta.parse("""{"username":"","userId":1,"token":"t"}"""))
        val noLast = SessionMeta.parse("""{"username":"a","userId":1,"token":"t","createdAt":"2026-01-01T00:00:00Z"}""")!!
        assertEquals("2026-01-01T00:00:00Z", noLast.lastActiveAt)
    }

    @Test
    fun inMemoryStorageRoundTrips() {
        val s = InMemorySessionStorage()
        assertNull(SessionMeta.read(s))
        s.writeSession(sessionJson)
        assertEquals("4242", SessionMeta.read(s)!!.userId)
        assertTrue(s.clearSession())
        assertNull(s.readSession())
    }

    @Test
    fun settingsRoundTripAndOverlayJson() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val repo = SettingsRepository(PreferenceDataStoreFactory.create(scope = scope) { File(tmp.root, "s.preferences_pb") })
        assertEquals(AppSettings(), repo.current())
        val s = AppSettings(
            sheetDoc = " DOC ", tabs = linkedMapOf("A1" to 0L, "B1" to 1945569101L), webapp = "https://w/exec",
            continueRaceCount = 5, theme = ThemeMode.DARK,
        )
        repo.save(s)
        val back = repo.current()
        assertEquals("DOC", back.sheetDoc)
        assertEquals(listOf("A1", "B1"), back.tabs!!.keys.toList())
        assertEquals(1945569101L, back.tabs!!["B1"])
        assertEquals(ThemeMode.DARK, back.theme)
        assertNull(back.loginDetailsWebapp)
        val json = JSONObject(back.toEngineSettingsJson())
        assertEquals("DOC", json.getJSONObject("sheet").getString("doc"))
        assertEquals(5, json.getInt("continue_race_count"))
        assertFalse(json.has("continue_lead_ms"))
        repo.save(AppSettings())
        assertNull(repo.current().sheetDoc)
        scope.cancel()
    }

    @Test
    fun scheduleSettingsRoundTripStayOutOfTheEngineJsonAndDefaultToAppConstants() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val repo = SettingsRepository(PreferenceDataStoreFactory.create(scope = scope) { File(tmp.root, "sched.preferences_pb") })
        assertEquals(1800, repo.current().leadSeconds)
        assertEquals(18000, repo.current().thresholdSeconds)
        assertEquals(600, repo.current().keepAliveSeconds)
        // seconds-scale values (the emulator E2E) are accepted by the repository
        repo.save(AppSettings(scheduleLeadSeconds = 15, scheduleThresholdSeconds = 20, scheduleKeepAliveSeconds = 10))
        val back = repo.current()
        assertEquals(15, back.scheduleLeadSeconds)
        assertEquals(20, back.scheduleThresholdSeconds)
        assertEquals(10, back.scheduleKeepAliveSeconds)
        assertEquals("{}", back.toEngineSettingsJson())
        assertEquals(1800, AppSettings().withDefaults("{}").scheduleLeadSeconds)
        assertEquals(15, back.withDefaults("{}").scheduleLeadSeconds)
        repo.save(AppSettings())
        assertNull(repo.current().scheduleLeadSeconds)
        scope.cancel()
    }

    @Test
    fun scheduleErrorEnforcesTheUiBounds() {
        assertNull(AppSettings().scheduleError())
        assertTrue(AppSettings(scheduleLeadSeconds = 30).scheduleError()!!.contains("Wake-up lead"))
        assertTrue(AppSettings(scheduleLeadSeconds = 7201, scheduleThresholdSeconds = 40000).scheduleError()!!.contains("Wake-up lead"))
        assertTrue(AppSettings(scheduleLeadSeconds = 1800, scheduleThresholdSeconds = 1860).scheduleError()!!.contains("threshold"))
        assertTrue(AppSettings(scheduleKeepAliveSeconds = 4).scheduleError()!!.contains("Keep-alive"))
        assertNull(AppSettings(scheduleLeadSeconds = 60, scheduleThresholdSeconds = 3600, scheduleKeepAliveSeconds = 900).scheduleError())
    }

    @Test
    fun scheduleStorePersistsOptionsOnlyAndTakesOnce() {
        val store = com.srivani.booking.domain.FileScheduleStore(File(tmp.root, "x/sched.json"))
        assertNull(store.read())
        val s = com.srivani.booking.domain.ScheduledStart("a@x.com", "A1", false, true, "UNION", true, true, 2, 2000L, 1000L)
        store.write(s)
        assertEquals(s, com.srivani.booking.domain.FileScheduleStore(File(tmp.root, "x/sched.json")).read())
        assertFalse(File(tmp.root, "x/sched.json").readText().contains("token", ignoreCase = true))
        assertFalse(File(tmp.root, "x/sched.json").readText().contains("password", ignoreCase = true))
        assertEquals(s, store.take())
        assertNull(store.take())
        assertNull(store.read())
    }

    @Test
    fun defaultsFillOnlyUnsetFields() {
        val defaults = """{"continue_race_count":3,"quota_refresh_seconds":120,"continue_lead_ms":0,
            "sheet":{"doc":"D0","webapp":"W0","login_details_webapp":"L0","tabs":{"A1":0,"A2":9}}}"""
        val eff = AppSettings(sheetDoc = "MINE", continueRaceCount = 7).withDefaults(defaults)
        assertEquals("MINE", eff.sheetDoc)
        assertEquals(7, eff.continueRaceCount)
        assertEquals(120, eff.quotaRefreshSeconds)
        assertEquals(0, eff.continueLeadMs)
        assertEquals("W0", eff.webapp)
        assertEquals(mapOf("A1" to 0L, "A2" to 9L), eff.tabs)
    }

    @Test
    fun runLogStampWritesListsAndReadsTranscripts() {
        // 2026-11-11 10:05:45.218 UTC is 15:35:45.218 IST.
        val ms = java.time.Instant.parse("2026-11-11T10:05:45.218Z").toEpochMilli()
        assertEquals("20261111-153545-218", bookingLogStamp(ms))
        assertEquals("2026-11-11T15:35:45.218+05:30", startedAtFromName("run-20261111-153545-218.log"))
        assertNull(startedAtFromName("notes.txt"))

        val store = RunLogStore(tmp.newFolder("logs"))
        val w = store.open(ms)
        w.write("[02] 15:00:00.000 Logging in as a@b.com (POST /v1/authenticate)...")
        w.write("     -> Login OK. Authenticated as userId 7.")
        w.close()
        store.open(ms - 86_400_000).also { it.write("[01] 09:00:00.000 x"); it.close() }
        File(tmp.root, "logs/booking/ignore.txt").writeText("x")
        val runs = store.list()
        assertEquals(listOf("run-20261111-153545-218.log", "run-20261110-153545-218.log"), runs.map { it.name })
        assertEquals("a@b.com", runs[0].username)
        assertEquals("incomplete", runs[0].resultStatus)
        assertTrue(store.read(runs[0].name)!!.contains("Login OK"))
        assertNull(store.read("../../etc/passwd"))
        assertFalse(store.delete("ignore.txt"))
        assertTrue(store.delete(runs[1].name))
        assertEquals(1, store.list().size)
    }

    @Test
    fun markerArchiveMovesMarkersWithoutDeletingThem() {
        val dir = tmp.newFolder("m")
        val logs = tmp.newFolder("l")
        val ms = java.time.Instant.parse("2026-11-11T10:05:45.218Z").toEpochMilli()
        val a = MarkerArchive(dir, logs) { ms }
        assertTrue(a.archive().isEmpty())
        a.attemptFile.writeText("{\"state\":\"failed\"}")
        a.paymentFile.writeText("{}")
        val moved = a.archive()
        assertEquals(2, moved.size)
        assertFalse(a.attemptFile.exists())
        assertFalse(a.paymentFile.exists())
        assertEquals("{\"state\":\"failed\"}", File(logs, "attempt/2026-11-11T10-05-45-218Z-srivani-attempt.json").readText())
        assertTrue(File(logs, "payment/2026-11-11T10-05-45-218Z-srivani-payment.json").isFile)
    }
}
