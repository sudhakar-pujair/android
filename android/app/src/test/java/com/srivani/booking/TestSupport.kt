package com.srivani.booking

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.math.BigDecimal
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections

/** Structural JSON value for comparisons (the test classpath's org.json may be the Android stub API). */
fun normalizeJson(v: Any?): Any? = when (v) {
    null, JSONObject.NULL -> "<null>"
    is JSONObject -> v.keys().asSequence().associateWith { normalizeJson(v.get(it)) }.toSortedMap()
    is JSONArray -> (0 until v.length()).map { normalizeJson(v.get(it)) }
    is Number -> BigDecimal(v.toString()).stripTrailingZeros()
    else -> v
}

/** Minimal loopback HTTP/1.0 server for client tests (the JDK's com.sun.net.httpserver is not on this classpath). */
class TinyHttp(private val respond: (query: String) -> Pair<Int, String>) : AutoCloseable {
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val port: Int get() = server.localPort
    val queries: MutableList<String> = Collections.synchronizedList(mutableListOf())

    private val thread = Thread {
        while (!server.isClosed) {
            val s: Socket = try {
                server.accept()
            } catch (_: Exception) {
                break
            }
            s.use { handle(it) }
        }
    }.also {
        it.isDaemon = true
        it.start()
    }

    private fun handle(s: Socket) {
        val reader = s.getInputStream().bufferedReader()
        val request = reader.readLine() ?: return
        while (true) if (reader.readLine().isNullOrEmpty()) break
        val target = request.split(" ")[1]
        val query = target.substringAfter('?', "")
        queries += query
        val (status, body) = respond(query)
        val bytes = body.toByteArray()
        val out = ByteArrayOutputStream()
        out.write("HTTP/1.1 $status X\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
        out.write(bytes)
        s.getOutputStream().write(out.toByteArray())
        s.getOutputStream().flush()
    }

    override fun close() {
        server.close()
    }
}
