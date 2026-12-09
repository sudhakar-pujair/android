package com.srivani.booking.data

import com.srivani.booking.TinyHttp
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.net.URLDecoder

class RemoteClientsTest {
    private var server: TinyHttp? = null
    private var status = 200
    private var body = "{\"ok\":true}"
    private val requests get() = server!!.queries
    private val base get() = "http://127.0.0.1:${server!!.port}/exec"

    @Before
    fun setUp() {
        server = TinyHttp { status to body }
    }

    @After
    fun tearDown() = server!!.close()

    private fun query(i: Int = 0): Map<String, String> = requests[i].split("&").associate {
        val (k, v) = it.split("=", limit = 2)
        k to URLDecoder.decode(v, "UTF-8")
    }

    @Test
    fun listDropsPasswordsAndMapsBookedCount() = runBlocking {
        body = """{"ok":true,"usernames":[{"username":"a@x.com","password":"SECRET","attempts":2,"bookedCount":3},{"username":"b@x.com","password":"p"},{"password":"p"}]}"""
        val rows = AppsScriptClient().list(base)
        assertEquals(listOf(AppsScriptUser("a@x.com", 2, 3), AppsScriptUser("b@x.com", null, 0)), rows)
        assertFalse(rows.toString().contains("SECRET"))
        assertEquals("list", query()["action"])
    }

    @Test
    fun lockUnlockBookedUseTheContract() = runBlocking {
        val c = AppsScriptClient()
        assertEquals(LockResult(true), c.lock(base, "a+b@x.com"))
        assertEquals("lock", query(0)["action"])
        assertEquals("a+b@x.com", query(0)["username"])
        body = """{"ok":false,"error":"already_locked"}"""
        assertEquals(LockResult(false, "already_locked"), c.lock(base, "a@x.com"))
        body = """{"ok":false}"""
        assertEquals(LockResult(false, "lock failed"), c.lock(base, "a@x.com"))
        body = """{"ok":true}"""
        assertTrue(c.unlock(base, "a@x.com"))
        assertTrue(c.booked(base, "a@x.com", 0))
        assertEquals("booked", query(4)["action"])
        assertEquals("0", query(4)["tickets"])
    }

    @Test
    fun errorsNameOnlyTheActionNeverTheUsername() = runBlocking {
        status = 500
        try {
            AppsScriptClient().lock(base, "secret.user@x.com")
            fail()
        } catch (e: RemoteException) {
            assertEquals("apps script responded 500 (action=lock)", e.message)
        }
        status = 200
        body = "<html>"
        try {
            AppsScriptClient().unlock(base, "secret.user@x.com")
            fail()
        } catch (e: RemoteException) {
            assertEquals("apps script returned a non-JSON body (action=unlock)", e.message)
        }
        server!!.close()
        try {
            AppsScriptClient().unlock(base, "secret.user@x.com")
            fail()
        } catch (e: RemoteException) {
            assertEquals("apps script request failed (action=unlock)", e.message)
        }
    }

    @Test
    fun loginDetailsSendsEncodedRowAndNeverLeaksPasswordInErrors() = runBlocking {
        val row = LoginDetailsRow("pixel-8", "a@x.com", "p&w d", 3)
        assertEquals(AppendResult(true), LoginDetailsClient().append(base, row))
        val q = query()
        assertEquals("p&w d", q["password"])
        assertEquals("pixel-8", q["hostname"])
        assertEquals("3", q["tickets"])
        assertFalse(row.toString().contains("p&w"))
        body = """{"ok":false,"error":"sheet missing"}"""
        assertEquals(AppendResult(false, "sheet missing"), LoginDetailsClient().append(base, row))
        status = 503
        try {
            LoginDetailsClient().append(base, row)
            fail()
        } catch (e: RemoteException) {
            assertEquals("login details responded 503", e.message)
        }
    }
}
