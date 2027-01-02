package hqchat.app.android

import android.util.Log
import hqchat.app.ChatStore
import hqchat.app.CoreShell
import hqchat.app.Deployment
import hqchat.app.EngineReads
import hqchat.app.FileStore
import hqchat.app.KeyProtection
import hqchat.app.OkHttpCarrier
import hqchat.app.OkHttpMediaTransfer
import hqchat.app.OkHttpPerformer
import hqchat.app.PinPolicy
import hqchat.app.PlatformConnections
import hqchat.app.Profile
import hqchat.app.Push
import hqchat.app.httpClient
import hqchat.app.mediaClient
import hqchat.core.Config
import hqchat.core.ConnState
import hqchat.core.Device
import hqchat.core.Effect
import hqchat.core.Engine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.net.URI

/**
 * One open profile: its engine on its Keystore vault and its files, the shell
 * that carries out the engine's effects, and the store the screens read. It
 * reconnects on a push wake or a network change, and registers the FCM token
 * each time it signs in.
 */
class Session(
    private val app: HQChatApp,
    val profile: Profile,
    serverUrl: String,
    notices: ChatStore.Notices,
    /** The user chose never to see a picture the safety engine flags. */
    neverShowSensitive: () -> Boolean = { false },
    /** The mode the engine starts in: the profile's choice. */
    hide: Boolean = false,
) : AutoCloseable {
    val vault = KeystoreVault(app, profile.id)
    private val files = FileStore(AppPaths.profile(app, profile.id))
    private val engine =
        Engine(
            Config(
                serverUrl = serverUrl,
                profileId = profile.id,
                device = Device.ANDROID,
                hqnPins = Deployment.HQN_KEY_PINS,
                mediaUrl = Deployment.MEDIA_URL,
                moderationKey = Deployment.MODERATION_KEY,
                hide = hide,
            ),
            vault,
            files,
        )
    private val client = httpClient(PinPolicy.parse(Deployment.PINNED_SPKI_SHA256), URI(serverUrl).host.orEmpty())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val registry = Push.Registry()

    private val shell: CoreShell =
        CoreShell(
            engine = engine,
            baseUrl = serverUrl,
            http = OkHttpPerformer(client),
            connections = PlatformConnections(client),
            // Its own client: presigned URLs never meet the API's pins or connections.
            // A blob goes up from where the store keeps it, not from memory.
            media = OkHttpMediaTransfer(mediaClient(), files::file),
            // The API's client, with its pins: hide bodies go to the same host.
            carrier = OkHttpCarrier(client),
            // The store unlocks the engine itself, so it knows it is unlocked: nothing left for the shell.
            askToUnlock = { reason ->
                store.unlock(reason)
                false
            },
            onEffect = { store.apply(it) },
            onUploadProgress = { msgId, sent, total -> store.uploadProgress(msgId, sent, total) },
        )

    val store =
        ChatStore(
            EngineReads(engine),
            { shell.perform(it.body) },
            UnlockPrompt(app::currentActivity, vault::gate)::ask,
            notices,
            canReportFiles = Deployment.MODERATION_KEY != null,
            // Which failure, never its text: logcat is not private to the app.
            note = { what, e -> Log.w("frncaa", "$what: ${e.javaClass.simpleName}") },
        )

    /** The sandbox, the safety engine and the photo picker, for the screens. */
    val media = AndroidMedia(app, store, neverShowSensitive)

    /** Every effect, after the store took it (the app model: the username claim, an update required). */
    var onEffect: ((Effect) -> Unit)? = null

    private val network = NetworkMonitor(app) { _, info -> shell.networkChanged(info) }
    private val wake = app.onWake { shell.timerFired() }
    private val tokens = app.onPushToken(::register)

    init {
        store.username = profile.username ?: profile.desiredUsername
        store.onEffect = { effect ->
            if (effect is Effect.Connection && effect.state == ConnState.CONNECTED) {
                // A new sign-in: the server may have dropped the token, so it is sent again.
                registry.signedIn()
                app.lastToken?.let(::register)
            }
            onEffect?.invoke(effect)
        }
    }

    fun start() = shell.start(network.current())

    /** Drops the link and opens it again, as the person asked. */
    fun reconnect() {
        shell.stop()
        start()
    }

    /** The mode the engine is in. */
    @Volatile
    var hide: Boolean = hide
        private set

    /** The person's switch: the engine closes the link of the mode it leaves and opens the other's. */
    fun choose(hide: Boolean) {
        this.hide = hide
        scope.launch { shell.perform { engine, now -> engine.setMode(hide, now) } }
    }

    /** The app came to the front: the engine looks at its timers now, then online and the unlock. */
    fun foreground() {
        shell.timerFired()
        scope.launch { store.enterForeground() }
    }

    /** The app left the front: offline, and the keys are dropped until the next unlock. */
    fun background() {
        scope.launch { store.enterBackground() }
    }

    /** Where the key lives and what unlocks it, in words; whether that is software only. */
    fun protection(): Pair<String, Boolean> {
        val residence = runCatching { vault.residence() }.getOrDefault(KeyProtection.Residence.UNKNOWN)
        val gate = runCatching { vault.gate() }.getOrNull()
        val where =
            when (residence) {
                KeyProtection.Residence.STRONGBOX -> "Kept in StrongBox, this phone's security chip"
                KeyProtection.Residence.TEE -> "Kept in this phone's secure hardware"
                KeyProtection.Residence.SOFTWARE -> "Kept in software"
                KeyProtection.Residence.UNKNOWN -> "Kept in the Android Keystore"
            }
        val how =
            when (gate) {
                KeyProtection.Gate.BIOMETRIC -> ", unlocked with your fingerprint or face."
                KeyProtection.Gate.CREDENTIAL -> ", unlocked with your screen lock."
                null -> "."
            }
        return where + how to (residence == KeyProtection.Residence.SOFTWARE)
    }

    private fun register(raw: String) {
        if (store.state.value.connection != ConnState.CONNECTED) return
        val token = Push.fcmToken(raw) ?: return
        if (!registry.shouldRegister(raw)) return
        registry.registered(raw)
        scope.launch { store.registerPush(token) }
    }

    override fun close() {
        wake.close()
        tokens.close()
        network.close()
        shell.close()
        store.close()
        scope.cancel()
        engine.close()
    }
}
