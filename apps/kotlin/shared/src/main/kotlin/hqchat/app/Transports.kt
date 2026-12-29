package hqchat.app

import hqchat.core.Endpoint
import hqchat.core.Method
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CertificatePinner
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.IOException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume

/**
 * How the app trusts the home server's TLS (MAS-2): the system's roots alone,
 * or also a pinned SubjectPublicKeyInfo SHA-256 (base64). A pin list that does
 * not parse refuses every connection: a typo must never fall back to trust.
 */
sealed interface PinPolicy {
    data object SystemTrust : PinPolicy

    data class Pinned(val sha256: Set<String>) : PinPolicy

    data object Misconfigured : PinPolicy

    companion object {
        /** `null` (no setting at all) is misconfigured; an empty list is system trust. */
        fun parse(raw: List<String>?): PinPolicy {
            if (raw == null) return Misconfigured
            if (raw.isEmpty()) return SystemTrust
            val pins = mutableSetOf<String>()
            for (entry in raw) {
                val bytes =
                    try {
                        Base64.getDecoder().decode(entry)
                    } catch (_: IllegalArgumentException) {
                        return Misconfigured
                    }
                if (bytes.size != 32) return Misconfigured
                pins += entry
            }
            return Pinned(pins)
        }
    }
}

private const val TIMEOUT_S = 15L

/** The client every request and WebSocket to [host] goes through, under [policy]. */
fun httpClient(
    policy: PinPolicy,
    host: String,
    base: OkHttpClient.Builder = OkHttpClient.Builder(),
): OkHttpClient {
    val builder =
        base
            .connectTimeout(TIMEOUT_S, TimeUnit.SECONDS)
            .readTimeout(TIMEOUT_S, TimeUnit.SECONDS)
            .writeTimeout(TIMEOUT_S, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false)
    when (policy) {
        PinPolicy.SystemTrust -> Unit
        is PinPolicy.Pinned ->
            builder.certificatePinner(
                CertificatePinner.Builder().apply { policy.sha256.forEach { add(host, "sha256/$it") } }.build(),
            )
        PinPolicy.Misconfigured ->
            builder.addInterceptor { throw IOException("a configured TLS pin is not a base64 SHA-256 digest: every connection is refused") }
    }
    return builder.build()
}

/**
 * Hide bodies through the client the API's requests ride (its trust and its
 * pins): on the network they are requests of the same app to the same host.
 * No cookie, no authorization, no redirect; an answer is read up to the
 * largest body a session allows, and one that has not come whole within the
 * time the engine gave is no answer.
 *
 * [origin] is where bodies go instead of the home server, on the path the
 * engine names: a stack with no web server in front of the gateway (the live
 * check).
 */
class OkHttpCarrier(client: OkHttpClient, private val origin: String? = null) : BodyCarrier {
    private val client = client.newBuilder().cookieJar(CookieJar.NO_COOKIES).followRedirects(false).followSslRedirects(false).build()

    override suspend fun carry(url: String, body: ByteArray, waitMs: UInt): HttpAnswer {
        val target = target(url) ?: return NO_ANSWER
        val request = Request.Builder().url(target).post(body.toRequestBody(OCTETS)).build()
        // The gateway holds a request open on purpose: the time allowed is the
        // engine's, for the whole exchange, not the client's own.
        val wait = waitMs.toLong()
        val call =
            client.newBuilder()
                .callTimeout(wait, TimeUnit.MILLISECONDS)
                .readTimeout(wait, TimeUnit.MILLISECONDS)
                .build()
                .newCall(request)
        return suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) = cont.resume(NO_ANSWER)

                    override fun onResponse(call: Call, response: Response) {
                        val answer =
                            try {
                                response.use { r -> r.bodyUpTo(MOST)?.let { HttpAnswer(r.code.coerceIn(0, 0xFFFF).toUShort(), it) } }
                            } catch (_: IOException) {
                                null
                            }
                        cont.resume(answer ?: NO_ANSWER)
                    }
                },
            )
        }
    }

    private fun target(url: String): HttpUrl? {
        val asked = url.toHttpUrlOrNull() ?: return null
        if (origin == null) return asked
        return origin.toHttpUrlOrNull()?.newBuilder()?.encodedPath(asked.encodedPath)?.build()
    }

    private companion object {
        /** The largest answer read: a session's bodies are 1 MiB at most. */
        const val MOST = 1L shl 20
        val OCTETS = "application/octet-stream".toMediaType()
        val NO_ANSWER = HttpAnswer(0u, ByteArray(0))
    }
}

/** HTTP through OkHttp. Unreachable, refused by the pinning, or timed out: status 0. */
class OkHttpPerformer(private val client: OkHttpClient) : HttpPerformer {
    override suspend fun perform(method: Method, url: String, bearer: String?, body: ByteArray): HttpAnswer {
        val request =
            try {
                Request.Builder().url(url).apply {
                    header("Content-Type", "application/json")
                    if (bearer != null) header("Authorization", "Bearer $bearer")
                    when (method) {
                        Method.GET -> get()
                        Method.POST -> post(body.toRequestBody())
                    }
                }.build()
            } catch (_: IllegalArgumentException) {
                return UNREACHABLE
            }
        return suspendCancellableCoroutine { cont ->
            val call = client.newCall(request)
            cont.invokeOnCancellation { call.cancel() }
            call.enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) = cont.resume(UNREACHABLE)

                    override fun onResponse(call: Call, response: Response) {
                        val answer =
                            try {
                                response.use { HttpAnswer(it.code.coerceIn(0, 0xFFFF).toUShort(), it.body.bytes()) }
                            } catch (_: IOException) {
                                UNREACHABLE
                            }
                        cont.resume(answer)
                    }
                },
            )
        }
    }

    private companion object {
        val UNREACHABLE = HttpAnswer(0u, ByteArray(0))
    }
}

/**
 * The engine's connections: raw TCP for hqn/1 (the core speaks Noise over it
 * and pins the gateway's key itself), and an OkHttp WebSocket for WSS, under
 * the app's pinned client.
 */
class PlatformConnections(private val client: OkHttpClient) : ConnectionFactory {
    // The broker connection lives for hours: no read timeout; MQTT keeps it alive.
    private val socketClient by lazy { client.newBuilder().readTimeout(0, TimeUnit.SECONDS).build() }

    override fun open(endpoint: Endpoint, events: ConnectionEvents): ByteConnection =
        when (endpoint) {
            is Endpoint.Tcp -> TcpConnection(endpoint.host, endpoint.port.toInt(), events)
            is Endpoint.Wss -> WebSocketConnection(endpoint.url, socketClient, events)
        }
}

/** The first end wins, and an end the shell asked for is not reported. */
private class Ending(private val events: ConnectionEvents) {
    private val finished = AtomicBoolean(false)

    /** The shell closed it: nothing is reported after this. */
    fun closedByShell() = finished.set(true)

    fun finish(failure: String?) {
        if (finished.compareAndSet(false, true)) events.closed(failure)
    }

    val isOver: Boolean get() = finished.get()
}

/** Raw TCP. Reports opened once connected, every chunk read, and one close. */
private class TcpConnection(host: String, port: Int, private val events: ConnectionEvents) : ByteConnection {
    private val socket = Socket()
    private val ending = Ending(events)
    private val writer = Executors.newSingleThreadExecutor { Thread(it, "hqchat-tcp-write").apply { isDaemon = true } }

    @Volatile private var out: OutputStream? = null

    init {
        Thread({ run(host, port) }, "hqchat-tcp-read").apply { isDaemon = true }.start()
    }

    private fun run(host: String, port: Int) {
        try {
            socket.connect(InetSocketAddress(host, port), (TIMEOUT_S * 1000).toInt())
            socket.tcpNoDelay = true
            out = socket.getOutputStream()
            if (ending.isOver) return socket.close()
            events.opened()
            val input = socket.getInputStream()
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                if (n > 0 && !ending.isOver) events.received(buffer.copyOf(n))
            }
            finish(null)
        } catch (e: IOException) {
            finish(e.message ?: e.javaClass.simpleName)
        }
    }

    override fun write(bytes: ByteArray) {
        writer.execute {
            val stream = out ?: return@execute finish("written before it opened")
            try {
                stream.write(bytes)
                stream.flush()
            } catch (e: IOException) {
                finish(e.message ?: e.javaClass.simpleName)
            }
        }
    }

    override fun close() {
        ending.closedByShell()
        shut()
    }

    private fun finish(failure: String?) {
        shut()
        ending.finish(failure)
    }

    private fun shut() {
        writer.shutdown()
        try {
            socket.close()
        } catch (_: IOException) {
            // Closing a socket that failed: nothing left to release.
        }
    }
}

/** MQTT over a WebSocket ("mqtt" subprotocol), binary frames only. */
private class WebSocketConnection(url: String, client: OkHttpClient, private val events: ConnectionEvents) : ByteConnection {
    private val ending = Ending(events)
    private val socket: WebSocket?

    init {
        val request =
            try {
                Request.Builder().url(url).header("Sec-WebSocket-Protocol", "mqtt").build()
            } catch (_: IllegalArgumentException) {
                null
            }
        socket = request?.let { client.newWebSocket(it, Listener()) }
        if (socket == null) {
            ending.finish("not a URL")
        } else {
            // OkHttp queues sends until the handshake completes, and a failed
            // handshake reports a failure: the engine can write at once.
            events.opened()
        }
    }

    private inner class Listener : WebSocketListener() {
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (!ending.isOver) events.received(bytes.toByteArray())
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            webSocket.cancel()
            ending.finish("a text frame")
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            ending.finish(null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = ending.finish(null)

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            ending.finish(t.message ?: t.javaClass.simpleName)
        }
    }

    override fun write(bytes: ByteArray) {
        val s = socket ?: return
        if (!s.send(bytes.toByteString())) ending.finish("the socket refused a frame")
    }

    override fun close() {
        ending.closedByShell()
        socket?.close(1000, null)
    }
}
