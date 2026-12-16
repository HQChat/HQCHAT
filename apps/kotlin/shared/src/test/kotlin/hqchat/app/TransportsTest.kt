// The shell's transports against real local servers: HTTP and the WebSocket
// through OkHttp (MockWebServer, TLS from a held certificate), raw TCP on a
// ServerSocket; and certificate pinning, the one check between this client and
// anyone holding a certificate a system root vouches for (TLSPinningTests.swift).

package hqchat.app

import hqchat.core.Endpoint
import hqchat.core.Method
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.net.ServerSocket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

class TransportsTest {
    private val server = MockWebServer()
    private val serverCert = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
    private val otherCert = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()

    @AfterTest
    fun stop() = server.close()

    private fun tlsServer() {
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(serverCert).build().sslSocketFactory())
        server.start()
    }

    /** A client that trusts the test certificate as a system root would, under [policy]. */
    private fun client(policy: PinPolicy): OkHttpClient {
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(serverCert.certificate).build()
        val base = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager)
        return httpClient(policy, "localhost", base)
    }

    private fun pin(cert: HeldCertificate): String =
        Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256").digest(cert.certificate.publicKey.encoded))

    // ── The policy ──────────────────────────────────────────────────────────

    @Test
    fun noPinsMeansSystemTrustAndABadPinRefusesEverything() {
        assertEquals(PinPolicy.SystemTrust, PinPolicy.parse(emptyList()))
        assertEquals(PinPolicy.Misconfigured, PinPolicy.parse(null))
        assertEquals(PinPolicy.Misconfigured, PinPolicy.parse(listOf("not base64!")))
        assertEquals(PinPolicy.Misconfigured, PinPolicy.parse(listOf(Base64.getEncoder().encodeToString(ByteArray(31)))))
        val good = pin(serverCert)
        assertEquals(PinPolicy.Pinned(setOf(good)), PinPolicy.parse(listOf(good, good)))
    }

    // ── HTTP ────────────────────────────────────────────────────────────────

    @Test
    fun aPostCarriesTheBodyTheBearerAndJson() =
        runBlocking {
            tlsServer()
            server.enqueue(MockResponse.Builder().code(201).body("{\"ok\":true}").build())
            val answer =
                OkHttpPerformer(client(PinPolicy.SystemTrust))
                    .perform(Method.POST, server.url("/auth/init").toString(), "t0ken", "{\"kem\":1}".encodeToByteArray())
            assertEquals(201.toUShort(), answer.status)
            assertEquals("{\"ok\":true}", answer.body.decodeToString())
            val seen = server.takeRequest()
            assertEquals("POST", seen.method)
            assertEquals("Bearer t0ken", seen.headers["Authorization"])
            assertEquals("application/json", seen.headers["Content-Type"]?.substringBefore(';'))
            assertEquals("{\"kem\":1}", seen.body?.utf8())
        }

    @Test
    fun aGetHasNoBodyAndNoBearerWhenNoneIsGiven() =
        runBlocking {
            tlsServer()
            server.enqueue(MockResponse.Builder().code(200).build())
            OkHttpPerformer(client(PinPolicy.SystemTrust)).perform(Method.GET, server.url("/friends").toString(), null, ByteArray(0))
            val seen = server.takeRequest()
            assertEquals("GET", seen.method)
            assertEquals(null, seen.headers["Authorization"])
        }

    @Test
    fun anUnreachableServerIsStatusZero() =
        runBlocking {
            val port = ServerSocket(0).use { it.localPort }
            val answer = OkHttpPerformer(client(PinPolicy.SystemTrust)).perform(Method.GET, "https://localhost:$port/", null, ByteArray(0))
            assertEquals(0.toUShort(), answer.status)
        }

    @Test
    fun theRightPinConnectsAndAnyOtherKeyIsRefused() =
        runBlocking {
            tlsServer()
            repeat(3) { server.enqueue(MockResponse.Builder().code(200).build()) }
            val url = server.url("/").toString()
            val right = OkHttpPerformer(client(PinPolicy.Pinned(setOf(pin(serverCert)))))
            assertEquals(200.toUShort(), right.perform(Method.GET, url, null, ByteArray(0)).status)
            val wrong = OkHttpPerformer(client(PinPolicy.Pinned(setOf(pin(otherCert)))))
            assertEquals(0.toUShort(), wrong.perform(Method.GET, url, null, ByteArray(0)).status, "a key not pinned is refused")
            val broken = OkHttpPerformer(client(PinPolicy.Misconfigured))
            assertEquals(0.toUShort(), broken.perform(Method.GET, url, null, ByteArray(0)).status, "a bad pin refuses everything")
        }

    // ── Connections ─────────────────────────────────────────────────────────

    private class Recorder {
        val events = CopyOnWriteArrayList<String>()
        val bytes = CopyOnWriteArrayList<ByteArray>()
        val callbacks =
            ConnectionEvents(
                opened = { events += "opened" },
                received = { bytes += it; events += "bytes" },
                closed = { events += "closed:${it ?: "remote"}" },
            )
    }

    @Test
    fun aWebSocketSpeaksMqttInBinaryFrames() {
        tlsServer()
        val serverGot = CopyOnWriteArrayList<ByteString>()
        var protocol: String? = null
        server.enqueue(
            MockResponse.Builder().webSocketUpgrade(
                object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        webSocket.send(byteArrayOf(0x20, 0x02, 0, 0).toByteString())
                    }

                    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                        serverGot += bytes
                        webSocket.close(1000, null)
                    }
                },
            ).build(),
        )
        val recorder = Recorder()
        val url = server.url("/mqtt").toString().replaceFirst("https", "wss")
        val conn = PlatformConnections(client(PinPolicy.SystemTrust)).open(Endpoint.Wss(url), recorder.callbacks)
        eventually("the server's frame") { recorder.bytes.isNotEmpty() }
        assertContentEquals(byteArrayOf(0x20, 0x02, 0, 0), recorder.bytes.first())
        conn.write(byteArrayOf(0x10, 0x00))
        eventually("the close") { recorder.events.any { it.startsWith("closed") } }
        protocol = server.takeRequest().headers["Sec-WebSocket-Protocol"]
        assertEquals("mqtt", protocol)
        assertEquals(listOf(byteArrayOf(0x10, 0x00).toByteString()), serverGot)
        assertEquals("opened", recorder.events.first())
        assertEquals(1, recorder.events.count { it.startsWith("closed") }, "one close is reported")
    }

    @Test
    fun aTcpConnectionCarriesBytesBothWaysAndReportsTheRemoteClose() {
        ServerSocket(0).use { listener ->
            thread {
                listener.accept().use { s ->
                    val got = ByteArray(3)
                    s.getInputStream().readNBytes(got, 0, 3)
                    s.getOutputStream().write(got.reversedArray())
                    s.getOutputStream().flush()
                }
            }
            val recorder = Recorder()
            val conn = PlatformConnections(client(PinPolicy.SystemTrust)).open(Endpoint.Tcp("127.0.0.1", listener.localPort.toUShort()), recorder.callbacks)
            eventually("the open") { "opened" in recorder.events }
            conn.write(byteArrayOf(1, 2, 3))
            eventually("the remote close") { recorder.events.any { it.startsWith("closed") } }
            assertContentEquals(byteArrayOf(3, 2, 1), recorder.bytes.reduce { a, b -> a + b })
            assertEquals("closed:remote", recorder.events.last())
        }
    }

    @Test
    fun aCloseTheShellAskedForIsNotReported() {
        ServerSocket(0).use { listener ->
            thread { runCatching { listener.accept().use { it.getInputStream().read() } } }
            val recorder = Recorder()
            val conn = PlatformConnections(client(PinPolicy.SystemTrust)).open(Endpoint.Tcp("127.0.0.1", listener.localPort.toUShort()), recorder.callbacks)
            eventually("the open") { "opened" in recorder.events }
            conn.close()
            Thread.sleep(200)
            assertTrue(recorder.events.none { it.startsWith("closed") }, "the shell's own close is not echoed: ${recorder.events}")
        }
    }

    @Test
    fun aRefusedTcpConnectionFailsWithAReason() {
        val port = ServerSocket(0).use { it.localPort }
        val recorder = Recorder()
        PlatformConnections(client(PinPolicy.SystemTrust)).open(Endpoint.Tcp("127.0.0.1", port.toUShort()), recorder.callbacks)
        eventually("the failure") { recorder.events.isNotEmpty() }
        val only = recorder.events.single()
        assertTrue(only.startsWith("closed:") && only != "closed:remote", only)
        assertIs<String>(only)
    }
}
