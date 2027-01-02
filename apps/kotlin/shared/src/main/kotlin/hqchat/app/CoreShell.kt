package hqchat.app

import hqchat.core.CloseReason
import hqchat.core.CoreException
import hqchat.core.Effect
import hqchat.core.Endpoint
import hqchat.core.Engine
import hqchat.core.Header
import hqchat.core.Method
import hqchat.core.NetworkInfo
import hqchat.core.UnlockReason
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import java.net.URI
import java.net.URISyntaxException
import java.util.concurrent.Executors

/** A server's answer: status 0 when it could not be reached, which the engine reads as unreachable. */
class HttpAnswer(val status: UShort, val body: ByteArray)

/** One request to the home server. Never throws: a failure is status 0. */
fun interface HttpPerformer {
    suspend fun perform(method: Method, url: String, bearer: String?, body: ByteArray): HttpAnswer
}

/**
 * One body of the hide carrier (hqh/1), posted to the home server's domain:
 * bytes out, bytes back, no authorization and no cookie. Never throws: no
 * answer within [waitMs] is status 0.
 */
fun interface BodyCarrier {
    suspend fun carry(url: String, body: ByteArray, waitMs: UInt): HttpAnswer
}

/**
 * Moves sealed media blobs to and from the media domain: never the home
 * server's client, never a cookie or an authorization. Never throws: a
 * failure is status 0.
 */
interface MediaTransfer {
    /**
     * PUTs the blob the store keeps under [key] to the presigned [url] with
     * exactly [headers], from the disk: a sealed video is not read into
     * memory to be sent. [sent] hears, as the bytes leave, how many have
     * and of how many.
     */
    suspend fun upload(
        url: String,
        headers: List<Header>,
        key: String,
        sent: (Long, Long) -> Unit = { _, _ -> },
    ): UShort

    /** GETs [url], reading at most [maxBytes]: status 0 past it. */
    suspend fun download(url: String, maxBytes: ULong): HttpAnswer
}

/** An open connection, as the engine sees it: bytes out, and a close. */
interface ByteConnection {
    fun write(bytes: ByteArray)

    fun close()
}

/**
 * What a connection reports back; each may be called from any thread.
 * [closed] is for the peer or the network closing it, never for a [ByteConnection.close] the shell asked for.
 */
class ConnectionEvents(
    val opened: () -> Unit,
    val received: (ByteArray) -> Unit,
    val closed: (failure: String?) -> Unit,
)

/** Opens the engine's connections: raw TCP for hqn/1, a pinned WebSocket for WSS. */
fun interface ConnectionFactory {
    fun open(endpoint: Endpoint, events: ConnectionEvents): ByteConnection
}

/**
 * Carries out the core Engine's effects and hands every effect to the app
 * (the Apple shell's CoreShell, in Kotlin).
 *
 * The engine decides everything (sign-in, the friend graph, the broker
 * session, the ratchet); the shell only does what it is told: HTTP requests,
 * opening, writing and closing the broker connection, waking the engine at its
 * timer, and asking for the unlock when it needs the device key. Every engine
 * call and every piece of the shell's own state (open connections, the timer)
 * lives on one thread, so effects are carried out in the order they came.
 *
 * @param askToUnlock prompts the user (biometrics or the device credential) so
 *   the vault can use the device key; true to go ahead with the unlock.
 * @param onEffect every effect, after the shell carried out its part, on the
 *   shell's thread; the app updates its UI from these.
 */
class CoreShell(
    val engine: Engine,
    baseUrl: String,
    private val http: HttpPerformer,
    private val connections: ConnectionFactory,
    /** Media blobs; none answers every transfer with status 0. */
    private val media: MediaTransfer? = null,
    /** Posts the bodies an engine in hide mode asks for; none answers each with status 0, and hide mode stays offline. */
    private val carrier: BodyCarrier? = null,
    private val clock: () -> Long = System::currentTimeMillis,
    private val askToUnlock: suspend (UnlockReason) -> Boolean,
    private val onEffect: (Effect) -> Unit,
    /** For a message's file on its way up: the message, the bytes that have left and how many there are. */
    private val onUploadProgress: ((String, Long, Long) -> Unit)? = null,
) : AutoCloseable {
    private val base: URI? = runCatching { URI(baseUrl) }.getOrNull()
    private val executor = Executors.newSingleThreadExecutor { Thread(it, "hqchat-core-shell").apply { isDaemon = true } }
    private val loop = executor.asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + loop)
    private val open = HashMap<ULong, ByteConnection>()
    private var timer: Job? = null

    /** Signs in and connects, or asks for the unlock first. */
    fun start(network: NetworkInfo) = post { handle(engine.start(clock(), network)) }

    /** The network changed (Wi-Fi to mobile data, a VPN, …). */
    fun networkChanged(network: NetworkInfo) = post { handle(engine.onNetworkChanged(network, clock())) }

    /** Wakes the engine now, as its timer would: after a push wake, or when the app comes back. */
    fun timerFired() = post { tick() }

    /**
     * Runs a user command (send, invite, accept, …) on the shell's thread and
     * carries out its effects. Errors (locked, not a friend, …) go back to the caller.
     */
    suspend fun perform(command: (Engine, Long) -> List<Effect>): List<Effect> =
        withContext(loop) { command(engine, clock()).also(::handle) }

    /** Closes every connection and stops the timer; the engine keeps its state. */
    fun stop() = post { stopNow() }

    /** Stops, then ends the shell's thread. The engine is the caller's to close. */
    override fun close() {
        runBlocking(loop) { stopNow() }
        scope.cancel()
        executor.shutdown()
    }

    private fun post(block: () -> Unit) {
        scope.launch { block() }
    }

    private fun stopNow() {
        timer?.cancel()
        timer = null
        open.values.forEach { it.close() }
        open.clear()
    }

    private fun handle(effects: List<Effect>) {
        for (effect in effects) {
            carryOut(effect)
            onEffect(effect)
        }
    }

    private fun carryOut(effect: Effect) {
        when (effect) {
            is Effect.Http -> request(effect)
            is Effect.Carry -> carry(effect)
            is Effect.Open -> connect(effect.conn, effect.endpoint)
            is Effect.Write -> open[effect.conn]?.write(effect.bytes)
            // The engine closed it: no onClosed goes back.
            is Effect.Close -> open.remove(effect.conn)?.close()
            is Effect.Timer -> schedule(effect.at)
            is Effect.NeedUnlock -> scope.launch { unlock(effect.reason) }
            is Effect.Upload -> upload(effect)
            is Effect.Download -> download(effect)
            else -> Unit
        }
    }

    /** [path] on the home server, or null when the two make no URL. */
    private fun onServer(path: String): String? =
        try {
            base?.resolve(path)?.toString()
        } catch (_: IllegalArgumentException) {
            null
        } catch (_: URISyntaxException) {
            null
        }

    private fun carry(effect: Effect.Carry) {
        val via = carrier
        val url = onServer(effect.path)
        // No carrier, or a path that makes no URL: no answer came.
        if (via == null || url == null) {
            handle(engine.onHttp(effect.req, 0u, ByteArray(0), clock()))
            return
        }
        scope.launch {
            val answer = via.carry(url, effect.body, effect.waitMs)
            handle(engine.onHttp(effect.req, answer.status, answer.body, clock()))
        }
    }

    private fun request(effect: Effect.Http) {
        val url = onServer(effect.path)
        if (url == null) {
            handle(engine.onHttp(effect.req, 0u, ByteArray(0), clock()))
            return
        }
        scope.launch {
            val answer = http.perform(effect.method, url, effect.authorization, effect.body)
            handle(engine.onHttp(effect.req, answer.status, answer.body, clock()))
        }
    }

    private fun upload(effect: Effect.Upload) {
        val transfer = media ?: return handle(engine.onUploaded(effect.job, 0u, clock()))
        scope.launch {
            val msgId = effect.msgId
            val status =
                transfer.upload(effect.url, effect.headers, effect.key) { sent, total ->
                    if (msgId != null) onUploadProgress?.invoke(msgId, sent, total)
                }
            handle(engine.onUploaded(effect.job, status, clock()))
        }
    }

    private fun download(effect: Effect.Download) {
        val transfer = media ?: return handle(engine.onDownloaded(effect.job, 0u, ByteArray(0)))
        scope.launch {
            val answer = transfer.download(effect.url, effect.maxBytes)
            handle(engine.onDownloaded(effect.job, answer.status, answer.body))
        }
    }

    private fun connect(conn: ULong, endpoint: Endpoint) {
        val events =
            ConnectionEvents(
                opened = { post { if (conn in open) handle(engine.onOpened(conn, clock())) } },
                received = { bytes -> post { if (conn in open) handle(engine.onBytes(conn, bytes, clock())) } },
                closed = { failure ->
                    post {
                        if (open.remove(conn) != null) {
                            val reason = failure?.let { CloseReason.Failed(it) } ?: CloseReason.Remote
                            handle(engine.onClosed(conn, reason, clock()))
                        }
                    }
                },
            )
        open[conn] = connections.open(endpoint, events)
    }

    private fun schedule(at: Long) {
        timer?.cancel()
        val wait = (at - clock()).coerceAtLeast(0)
        timer =
            scope.launch {
                delay(wait)
                tick()
            }
    }

    private fun tick() = handle(engine.tick(clock()))

    private suspend fun unlock(reason: UnlockReason) {
        if (!askToUnlock(reason)) return
        // A vault that still refuses surfaces again as NeedUnlock; nothing more to do here.
        try {
            handle(engine.unlock(clock()))
        } catch (_: CoreException) {
            return
        }
    }
}
