package com.srivani.booking

import android.content.Context
import androidx.test.platform.app.InstrumentationRegistry
import com.chaquo.python.Python
import com.srivani.booking.data.PythonRuntime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Before
import org.junit.Test

class EngineSmokeTest {
    private lateinit var py: Python

    @Before
    fun setUp() {
        val ctx: Context = InstrumentationRegistry.getInstrumentation().targetContext
        py = PythonRuntime.ensureStarted(ctx)
    }

    @Test
    fun importsEngineAndDependencies() {
        for (name in listOf("srivani_booking", "srivani_booking.srivani_booking", "brotli", "httpx", "filelock", "zoneinfo")) {
            assertNotNull(name, py.getModule(name))
        }
        // tzdata must resolve an IANA zone on device
        val tz = py.getModule("zoneinfo").callAttr("ZoneInfo", "Asia/Kolkata")
        assertNotNull(tz)
    }

    @Test
    fun engineHelpExitsWithUsageStatus() {
        // The engine prints usage and exits 2 for --help.
        val rc = py.getModule("srivani_android.runner").callAttr("engine_help").toInt()
        assertEquals(2, rc)
    }

    @Test
    fun concurrentEnsureStartedStartsPythonOnce() {
        val ctx: Context = InstrumentationRegistry.getInstrumentation().targetContext
        val results = java.util.concurrent.ConcurrentLinkedQueue<Python>()
        val threads = (1..8).map { Thread { results.add(PythonRuntime.ensureStarted(ctx)) } }
        threads.forEach { it.start() }
        threads.forEach { it.join() }
        assertEquals(8, results.size)
        org.junit.Assert.assertTrue(PythonRuntime.startCount <= 1)
    }
}
