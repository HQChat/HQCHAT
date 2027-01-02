// What the shell tests drive the real engine with: a software vault, a map
// store, and fake HTTP and connections (CoreShellTests.swift's fakes).

package hqchat.app

import hqchat.core.Endpoint
import hqchat.core.KeyVault
import hqchat.core.Method
import hqchat.core.Store
import hqchat.core.Tier
import hqchat.core.UnlockReason
import hqchat.core.VaultException
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import javax.crypto.KeyAgreement

class SoftwareVault : KeyVault {
    private var key: KeyPair? = null

    @Synchronized
    override fun create(): Tier {
        if (key == null) {
            key = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        }
        return Tier.SOFTWARE
    }

    @Synchronized
    override fun devicePublicKey(): ByteArray {
        val public = key?.public as? ECPublicKey ?: throw VaultException.Missing()
        return byteArrayOf(4) + fixed(public.w.affineX) + fixed(public.w.affineY)
    }

    @Synchronized
    override fun agree(ephemeralPublic: ByteArray): ByteArray {
        val pair = key ?: throw VaultException.Missing()
        val params = (pair.public as ECPublicKey).params
        val point = ECPoint(BigInteger(1, ephemeralPublic.copyOfRange(1, 33)), BigInteger(1, ephemeralPublic.copyOfRange(33, 65)))
        val peer = KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(point, params))
        return KeyAgreement.getInstance("ECDH").run {
            init(pair.private)
            doPhase(peer, true)
            generateSecret()
        }
    }

    @Synchronized
    override fun stateSecret(): ByteArray {
        val pair = key ?: throw VaultException.Missing()
        return MessageDigest.getInstance("SHA-256").digest(pair.private.encoded)
    }

    override fun tier(): Tier = Tier.SOFTWARE

    private fun fixed(n: BigInteger): ByteArray {
        val raw = n.toByteArray().dropWhile { it == 0.toByte() }.toByteArray()
        return ByteArray(32 - raw.size) + raw
    }
}

class MapStore : Store {
    private val blobs = sortedMapOf<String, ByteArray>()

    @Synchronized override fun get(key: String): ByteArray? = blobs[key]

    @Synchronized override fun put(key: String, value: ByteArray) {
        blobs[key] = value
    }

    @Synchronized override fun append(key: String, value: ByteArray) {
        blobs[key] = (blobs[key] ?: ByteArray(0)) + value
    }

    @Synchronized override fun delete(key: String) {
        blobs.remove(key)
    }

    @Synchronized override fun list(prefix: String): List<String> = blobs.keys.filter { it.startsWith(prefix) }
}

/** Records every request and answers each with [status] (0: unreachable). */
class FakeHttp(private val status: UShort = 0u) : HttpPerformer {
    data class Seen(val method: Method, val url: String, val bearer: String?)

    private val seen = mutableListOf<Seen>()
    val requests: List<Seen> @Synchronized get() = seen.toList()

    override suspend fun perform(method: Method, url: String, bearer: String?, body: ByteArray): HttpAnswer {
        synchronized(this) { seen.add(Seen(method, url, bearer)) }
        return HttpAnswer(status, ByteArray(0))
    }
}

/** Records every body it is asked to carry and answers each with [answer]. */
class FakeCarrier(private val answer: HttpAnswer = HttpAnswer(200u, byteArrayOf(1, 2, 3))) : BodyCarrier {
    class Seen(val url: String, val body: ByteArray, val waitMs: UInt)

    private val seen = mutableListOf<Seen>()
    val carried: List<Seen> @Synchronized get() = seen.toList()

    override suspend fun carry(url: String, body: ByteArray, waitMs: UInt): HttpAnswer {
        synchronized(this) { seen.add(Seen(url, body, waitMs)) }
        return answer
    }
}

object NoConnections : ConnectionFactory {
    override fun open(endpoint: Endpoint, events: ConnectionEvents): ByteConnection =
        object : ByteConnection {
            override fun write(bytes: ByteArray) {}

            override fun close() {}
        }
}

class Prompts(private val answer: Boolean) {
    private val reasons = mutableListOf<UnlockReason>()
    val asked: List<UnlockReason> @Synchronized get() = reasons.toList()

    fun ask(reason: UnlockReason): Boolean {
        synchronized(this) { reasons.add(reason) }
        return answer
    }
}

/** Waits up to two seconds for [done]. */
fun eventually(what: String, done: () -> Boolean) {
    repeat(200) {
        if (done()) return
        Thread.sleep(10)
    }
    check(done()) { "timed out waiting for $what" }
}
