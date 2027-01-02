package hqchat.app.android

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import hqchat.app.AppError
import hqchat.app.ChatStore
import hqchat.app.Deployment
import hqchat.app.Profile
import hqchat.app.Profiles
import hqchat.app.UsernameClaim
import hqchat.app.ui.Account
import hqchat.app.ui.AccountActions
import hqchat.app.words
import hqchat.core.Action
import hqchat.core.ConnState
import hqchat.core.Effect
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/**
 * The app above the screens: which profile is open, making one, deleting the
 * account, erasing the device, and the settings that are the app's rather
 * than the profile's. One per process, so a session outlives its activity
 * (a push wake, the keep-connected service).
 */
class AppModel(
    private val app: HQChatApp,
    private val serverUrl: String = Deployment.SERVER_URL,
    prefsName: String = "profiles",
    /** This build shows the mode's switch; without it every profile runs in speed mode. */
    private val offersHide: Boolean = Deployment.OFFERS_HIDE,
) : AccountActions {
    sealed interface Phase {
        data object Onboarding : Phase

        data class Ready(val session: Session) : Phase

        /** The profile on this phone did not open; [reason] says why, in words. */
        data class Failed(val reason: String) : Phase
    }

    private val prefs = app.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
    private val settings = app.getSharedPreferences("$prefsName.settings", Context.MODE_PRIVATE)
    val profiles = Profiles(Prefs(prefs))
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val _phase = MutableStateFlow<Phase>(Phase.Onboarding)
    val phase: StateFlow<Phase> = _phase.asStateFlow()
    private val _account = MutableStateFlow(Account(
            null,
            "",
            softwareOnly = false,
            keepConnected = settings.getBoolean(KEEP_CONNECTED, false),
            neverShowSensitive = settings.getBoolean(NEVER_SHOW_SENSITIVE, false),
            offersHide = offersHide,
        ))
    val account: StateFlow<Account> = _account.asStateFlow()

    /** The server refused this build (426): the app asks for an update. */
    private val _updateRequired = MutableStateFlow(false)
    val updateRequired: StateFlow<Boolean> = _updateRequired.asStateFlow()

    private val session: Session? get() = (_phase.value as? Phase.Ready)?.session

    @Volatile private var claiming = false

    private val notices =
        object : ChatStore.Notices {
            private val notifier = Notifier(app)

            // In front, the screens show it; a notification is for when the app is not.
            override fun message(from: String) {
                if (!app.inForeground) notifier.showMessage(from)
            }

            override fun firstContact() {
                if (!app.inForeground) notifier.showFirstContact()
            }

            override fun invite(from: String) {
                if (!app.inForeground) notifier.showInvite(from)
            }

            override fun groupMessage(group: String) {
                if (!app.inForeground) notifier.showGroupMessage(group)
            }

            override fun groupInvite(from: String) {
                if (!app.inForeground) notifier.showGroupInvite(from)
            }
        }

    init {
        profiles.current()?.let(::open)
    }

    /**
     * Makes a profile and its identity, then opens it, in hide mode when the
     * person said at first run that the network is not to be trusted: its
     * first connection is already in that mode. Nothing is left behind if it
     * fails.
     */
    suspend fun create(
        username: String,
        hide: Boolean = false,
    ) {
        val profile = profiles.create(username).let { if (offersHide && hide) it.copy(hide = true).also(profiles::update) else it }
        val s =
            try {
                sessionFor(profile).also { it.store.createIdentity() }
            } catch (e: Exception) {
                wipe(profile)
                profiles.remove(profile.id)
                Log.w(TAG, "a profile was not made: ${e.javaClass.simpleName}")
                throw AppError.from(e)
            }
        val made = profile.copy(clientId = s.store.state.value.myId)
        profiles.update(made)
        ready(s)
    }

    private fun open(profile: Profile) {
        try {
            ready(sessionFor(profile))
        } catch (e: Exception) {
            Log.w(TAG, "a profile was not opened: ${e.javaClass.simpleName}")
            _phase.value = Phase.Failed(e.words())
        }
    }

    /** Opens the profile that did not open, again. */
    fun retry() {
        profiles.current()?.let(::open)
    }

    /** A profile's session, in the mode it chose where this build offers the choice. */
    private fun sessionFor(profile: Profile) = Session(app, profile, serverUrl, notices, ::neverShowSensitive, hide = offersHide && profile.hide)

    private fun ready(s: Session) {
        s.onEffect = { effect -> scope.launch { onEffect(s, effect) } }
        s.store.onAccountDeleted = { scope.launch { forget(s.profile.id) } }
        _phase.value = Phase.Ready(s)
        refreshAccount()
        s.start()
    }

    private suspend fun onEffect(
        s: Session,
        effect: Effect,
    ) {
        when {
            effect is Effect.Connection && effect.state == ConnState.CONNECTED -> claimUsername(s)
            // The server holds no username for this account: asked for again.
            effect is Effect.ActionFailed && effect.code == "USERNAME_REQUIRED" -> {
                usernames(s).lost(s.profile.id)
                refreshAccount()
            }
            effect is Effect.ActionFailed && effect.action == Action.SIGN_IN && effect.status.toInt() == 426 -> _updateRequired.value = true
        }
    }

    private fun usernames(s: Session) = UsernameClaim(profiles) { s.store.setUsername(it) }

    /**
     * The username asked for at onboarding, claimed at the first sign-in. One
     * the server will never give leaves the profile needing a username, which
     * the app asks for before anything else.
     */
    private suspend fun claimUsername(s: Session) {
        if (claiming) return
        claiming = true
        try {
            usernames(s).atSignIn(s.profile.id)?.let { refused -> _account.update { it.copy(usernameRejected = refused) } }
        } finally {
            claiming = false
            refreshAccount()
        }
    }

    override suspend fun chooseUsername(name: String) {
        val s = session ?: return
        usernames(s).choose(s.profile.id, name)
        _account.update { it.copy(usernameRejected = null) }
        refreshAccount()
    }

    private fun refreshAccount() {
        val s = session ?: return
        val profile = profiles.all().firstOrNull { it.id == s.profile.id }
        val (protection, softwareOnly) = s.protection()
        _account.update {
            it.copy(
                username = profile?.username,
                needsUsername = profile?.needsUsername == true,
                protection = protection,
                softwareOnly = softwareOnly,
                hide = s.hide,
            )
        }
    }

    fun foreground() {
        session?.foreground()
        if (settings.getBoolean(KEEP_CONNECTED, false)) KeepConnected.start(app)
    }

    fun background() {
        session?.background()
    }

    override fun setKeepConnected(on: Boolean) {
        settings.edit().putBoolean(KEEP_CONNECTED, on).apply()
        if (on) KeepConnected.start(app) else KeepConnected.stop(app)
        _account.update { it.copy(keepConnected = on) }
    }

    private fun neverShowSensitive(): Boolean = settings.getBoolean(NEVER_SHOW_SENSITIVE, false)

    override fun setNeverShowSensitive(on: Boolean) {
        settings.edit().putBoolean(NEVER_SHOW_SENSITIVE, on).apply()
        _account.update { it.copy(neverShowSensitive = on) }
    }

    /** Kept with the profile, and the engine changes link at once. */
    override fun setHide(on: Boolean) {
        val s = session ?: return
        if (!offersHide) return
        profiles.all().firstOrNull { it.id == s.profile.id }?.let { profiles.update(it.copy(hide = on)) }
        s.choose(on)
        _account.update { it.copy(hide = on) }
    }

    override fun reconnect() {
        session?.reconnect()
    }

    override suspend fun deleteAccount() {
        val s = session ?: return
        s.store.deleteAccount()
        forget(s.profile.id)
    }

    override fun resetAllData() {
        close()
        profiles.all().forEach(::wipe)
        prefs.edit().clear().apply()
        settings.edit().clear().apply()
        KeepConnected.stop(app)
        _account.value = Account(null, "", softwareOnly = false, keepConnected = false, neverShowSensitive = false, offersHide = offersHide)
        _phase.value = Phase.Onboarding
    }

    override fun lock() {
        val s = session ?: return
        scope.launch { s.store.lock() }
    }

    /** The account is gone (deleted here, or the server says so): the profile goes, and the next one opens. */
    private fun forget(profileId: String) {
        val s = session?.takeIf { it.profile.id == profileId }
        val profile = profiles.all().firstOrNull { it.id == profileId } ?: return
        s?.close()
        wipe(profile)
        profiles.remove(profileId)
        _phase.value = Phase.Onboarding
        profiles.current()?.let(::open)
    }

    /** A profile's keys and files on this phone. */
    private fun wipe(profile: Profile) {
        runCatching { KeystoreVault(app, profile.id).destroy() }
        runCatching { AppPaths.profile(app, profile.id).toFile().deleteRecursively() }
    }

    /** Closes the open session; the profiles stay. */
    fun close() {
        session?.close()
        _phase.value = Phase.Onboarding
    }

    private class Prefs(private val prefs: SharedPreferences) : Profiles.Storage {
        override fun read(key: String): String? = prefs.getString(key, null)

        @SuppressLint("ApplySharedPref")
        override fun write(
            key: String,
            value: String?,
        ) {
            // Committed, not applied: a profile made is on disk before its keys are used.
            prefs.edit().apply { if (value == null) remove(key) else putString(key, value) }.commit()
        }
    }

    private companion object {
        const val TAG = "frncaa"
        const val KEEP_CONNECTED = "keep_connected"
        const val NEVER_SHOW_SENSITIVE = "never_show_sensitive"
    }
}
