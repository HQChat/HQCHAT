// The core through its Kotlin bindings, driven as the app's shell drives it:
// the same three cases as core/swift/HQChatCore/Tests (HQChatCoreTests.swift),
// on a KeyVault over the platform's P-256 (the Keystore vault has the same
// shape) and a Store over a map. They run twice: on the host JVM (`gradle
// test` in core/kotlin, against the host build of the core) and on Android
// (`gradle connectedCheck`, against the .so the app ships).

package hqchat.core

import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import javax.crypto.KeyAgreement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

class SoftwareVault : KeyVault {
    private var key: KeyPair? = null
    private var secret: ByteArray? = null

    @Volatile var locked = false

    @Synchronized
    override fun create(): Tier {
        if (key == null) {
            key = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
            secret = ByteArray(32).also { SecureRandom().nextBytes(it) }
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
        if (locked) throw VaultException.Locked()
        if (ephemeralPublic.size != 65 || ephemeralPublic[0] != 4.toByte()) throw VaultException.Missing()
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
        val s = secret ?: throw VaultException.Missing()
        if (locked) throw VaultException.Locked()
        return s.copyOf()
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

    val count: Int @Synchronized get() = blobs.size
}

class HQChatCoreTest {
    private val config = Config(serverUrl = "https://hqchat.test", profileId = "p1", device = Device.ANDROID, hqnPins = emptyList())
    private val peerA = "a".repeat(64)

    @Test
    fun theApiVersionMatchesTheBindings() {
        assertEquals(1u, coreApiVersion())
    }

    @Test
    fun anIdentityIsCreatedSealedAndSignInStarts() {
        val store = MapStore()
        Engine(config, SoftwareVault(), store).use { engine ->
            assertEquals(listOf<Effect>(Effect.TierChanged(Tier.SOFTWARE)), engine.createIdentity(System.currentTimeMillis()))
            assertEquals(3, store.count, "the identity, its prekey schedule and what messages change are stored, sealed")

            val started = engine.start(0, NetworkInfo(key = "wifi", expensive = false))
            val posts = started.filterIsInstance<Effect.Http>().filter { it.method == Method.POST }
                .map { it.path + " " + it.body.decodeToString().take(7) }
            assertEquals("/auth/init {\"epoch", posts.firstOrNull())
        }
    }

    @Test
    fun theUnlockGoesThroughTheVaultAndLockingClosesTheState() {
        val vault = SoftwareVault()
        val store = MapStore()
        Engine(config, vault, store).use { it.createIdentity(System.currentTimeMillis()) }

        Engine(config, vault, store).use { restarted ->
            vault.locked = true
            assertFailsWith<CoreException.Locked> { restarted.unlock(0) }
            vault.locked = false
            assertEquals(listOf<Effect>(Effect.FriendsChanged), restarted.unlock(0))
            assertEquals(emptyList(), restarted.history(peerA, null, 5u))
            assertFailsWith<CoreException.NotAFriend> { restarted.sendText("b".repeat(64), "hi", 0) }
            restarted.lock()
            assertNull(runCatching { restarted.history(peerA, null, 5u) }.getOrNull(), "locked again")
        }
    }

    @Test
    fun aGroupIsCreatedWrittenToAndReadBack() {
        val now = System.currentTimeMillis()
        val gid = "c".repeat(64)
        Engine(config, SoftwareVault(), MapStore()).use { engine ->
            engine.createIdentity(now)
            val me = engine.myId()!!
            assertEquals(emptyList(), engine.groups())
            assertEquals(emptyList(), engine.groupInvites())
            assertEquals(emptyList(), engine.groupHistory(gid, null, 5u))
            assertFailsWith<CoreException.State> { engine.sendGroupText(gid, "hi", now) }
            assertFailsWith<CoreException.State> { engine.leaveGroup(gid, now) }
            assertFailsWith<CoreException.State> { engine.inviteToGroup(gid, peerA) }

            val effects = engine.createGroup("Friends")
            val ask = effects.filterIsInstance<Effect.ActionStarted>().single { it.action == Action.GROUP_CREATE }.ask
            val asked = effects.filterIsInstance<Effect.Http>().single { it.path == "/groups/create" }
            val answer =
                """{"group":{"id":"$gid","version":1,"admin":"$me","members":[{"id":"$me","mailbox_id":"${"d".repeat(64)}"}],"invited":[]}}"""
            val created = engine.onHttp(asked.req, 200u, answer.encodeToByteArray(), now)
            assertEquals(true, created.contains(Effect.GroupsChanged))
            assertEquals(true, created.contains(Effect.ActionDone(Action.GROUP_CREATE, ask)))

            val group = engine.groups().single()
            assertEquals(gid, group.id)
            assertEquals("Friends", group.name)
            assertEquals(me, group.admin)
            assertEquals(listOf(me to true), group.members.map { it.id to it.me })
            assertEquals(false, group.left)

            val sent = engine.sendGroupText(gid, "hello", now).filterIsInstance<Effect.MessageAdded>().single().message
            assertEquals(gid, sent.group)
            assertEquals(me, sent.peer)
            assertEquals("hello", sent.text)
            assertEquals(0u, sent.recipients)
            assertEquals(listOf(sent.msgId to gid), engine.groupHistory(gid, null, 5u).map { it.msgId to it.group })
            engine.markGroupRead(gid)
        }
    }

    @Test
    fun whatIsNotOfAGroupSaysSo() {
        val message = Message(msgId = "1", peer = peerA, outgoing = false, text = "hi", at = 1, delivery = null)
        assertNull(message.group)
        assertEquals(0u, message.missed)
        assertNull(Effect.MediaReady(peerA, "1").group)
        assertNull(Effect.MediaFailed(peerA, "1", MediaFailure.GONE).group)
    }
}
