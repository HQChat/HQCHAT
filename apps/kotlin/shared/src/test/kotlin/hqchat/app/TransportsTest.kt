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
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.Buffer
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

    // ── Hide bodies ─────────────────────────────────────────────────────────

    private val sync get() = server.url("/sync").toString()

    @Test
    fun aHideBodyIsPostedAsBytesWithNothingThatNamesTheClient() =
        runBlocking {
            tlsServer()
            val answer = ByteArray(3_000) { 4 }
            server.enqueue(MockResponse.Builder().code(200).body(Buffer().write(answer)).build())
            val body = ByteArray(16_384) { it.toByte() }
            val got = OkHttpCarrier(client(PinPolicy.SystemTrust)).carry(sync, body, 5_000u)
            assertEquals(200.toUShort(), got.status)
            assertContentEquals(answer, got.body)
            val seen = server.takeRequest()
            assertEquals("POST", seen.method)
            assertEquals("/sync", seen.url.encodedPath)
            assertEquals("application/octet-stream", seen.headers["Content-Type"])
            assertEquals(null, seen.headers["Authorization"])
            assertEquals(null, seen.headers["Cookie"])
            assertContentEquals(body, seen.body?.toByteArray())
        }

    @Test
    fun aRefusalComesBackWithItsStatusAndBody() =
        runBlocking {
            tlsServer()
            server.enqueue(MockResponse.Builder().code(404).body("{\"error\":\"Not found\"}").build())
            val got = OkHttpCarrier(client(PinPolicy.SystemTrust)).carry(sync, byteArrayOf(1), 5_000u)
            assertEquals(404.toUShort(), got.status)
            assertEquals("{\"error\":\"Not found\"}", got.body.decodeToString())
        }

    @Test
    fun anAnswerPastTheLargestBodyIsNoAnswer() =
        runBlocking {
            tlsServer()
            val most = 1 shl 20
            server.enqueue(MockResponse.Builder().code(200).body(Buffer().write(ByteArray(most + 1))).build())
            server.enqueue(MockResponse.Builder().code(200).body(Buffer().write(ByteArray(most))).build())
            val carrier = OkHttpCarrier(client(PinPolicy.SystemTrust))
            val past = carrier.carry(sync, byteArrayOf(1), 5_000u)
            assertEquals(0.toUShort(), past.status)
            assertEquals(0, past.body.size)
            val fits = carrier.carry(sync, byteArrayOf(1), 5_000u)
            assertEquals(200.toUShort(), fits.status)
            assertEquals(most, fits.body.size)
        }

    @Test
    fun aHideBodyIsNeverRedirected() =
        runBlocking {
            tlsServer()
            server.enqueue(MockResponse.Builder().code(302).addHeader("Location", server.url("/elsewhere").toString()).build())
            server.enqueue(MockResponse.Builder().code(200).body("followed").build())
            val got = OkHttpCarrier(client(PinPolicy.SystemTrust)).carry(sync, byteArrayOf(1), 5_000u)
            assertEquals(302.toUShort(), got.status)
            assertEquals(1, server.requestCount)
        }

    @Test
    fun noAnswerWithinTheTimeTheEngineGaveOrNoServerAtAllIsStatusZero() =
        runBlocking {
            tlsServer()
            // The server takes the request and says nothing.
            server.enqueue(MockResponse.Builder().onResponseStart(SocketEffect.Stall).build())
            val started = System.nanoTime()
            val silent = OkHttpCarrier(client(PinPolicy.SystemTrust)).carry(sync, byteArrayOf(1), 300u)
            assertEquals(0.toUShort(), silent.status)
            assertTrue(System.nanoTime() - started < 5_000_000_000L, "bounded by the engine's time, not the client's 15 seconds")
            val port = ServerSocket(0).use { it.localPort }
            val gone = OkHttpCarrier(client(PinPolicy.SystemTrust)).carry("https://localhost:$port/sync", byteArrayOf(1), 2_000u)
            assertEquals(0.toUShort(), gone.status)
            val notAUrl = OkHttpCarrier(client(PinPolicy.SystemTrust)).carry("not a url", byteArrayOf(1), 2_000u)
            assertEquals(0.toUShort(), notAUrl.status)
        }

    @Test
    fun aHideBodyGoesThroughThePinnedClientAndNoOther() =
        runBlocking {
            tlsServer()
            server.enqueue(MockResponse.Builder().code(200).build())
            val wrong = OkHttpCarrier(client(PinPolicy.Pinned(setOf(pin(otherCert))))).carry(sync, byteArrayOf(1), 5_000u)
            assertEquals(0.toUShort(), wrong.status)
            assertEquals(0, server.requestCount)
            val right = OkHttpCarrier(client(PinPolicy.Pinned(setOf(pin(serverCert))))).carry(sync, byteArrayOf(1), 5_000u)
            assertEquals(200.toUShort(), right.status)
        }

    @Test
    fun aStackWithNoWebServerNamesWhereBodiesGoAndThePathStaysTheEngines() =
        runBlocking {
            server.start()
            server.enqueue(MockResponse.Builder().code(200).body("here").build())
            val origin = server.url("/").toString()
            val direct = OkHttpCarrier(OkHttpClient(), origin)
            val got = direct.carry("https://hqchat.test/sync", byteArrayOf(1), 5_000u)
            assertEquals("here", got.body.decodeToString())
            assertEquals("/sync", server.takeRequest().url.encodedPath)
            // An origin that is no URL sends nothing anywhere.
            val nowhere = OkHttpCarrier(OkHttpClient(), "not a url").carry("https://hqchat.test/sync", byteArrayOf(1), 1_000u)
            assertEquals(0.toUShort(), nowhere.status)
            assertEquals(1, server.requestCount)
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
