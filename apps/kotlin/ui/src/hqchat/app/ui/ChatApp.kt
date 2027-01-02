package hqchat.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Chat
import hqchat.app.Contact
import hqchat.app.Presentation
import hqchat.core.ConnState
import kotlinx.coroutines.delay

/** What Settings shows of the open profile. */
data class Account(
    val username: String?,
    /** Where the key lives and what unlocks it, in words. */
    val protection: String,
    /** The key is kept in software: warned about. */
    val softwareOnly: Boolean,
    val keepConnected: Boolean,
    /** The username asked for, which the server will never give (taken meanwhile). */
    val usernameRejected: String? = null,
    /** The server holds no username for this profile: asked for before anything else. */
    val needsUsername: Boolean = false,
    /** Pictures the safety engine flags stay blurred, with no "show anyway". */
    val neverShowSensitive: Boolean = false,
    /** This build shows the switch between speed and hide. */
    val offersHide: Boolean = false,
    /** The profile is in hide mode: its traffic goes through ordinary web requests only. */
    val hide: Boolean = false,
)

/** What Settings does beyond the conversations. */
interface AccountActions {
    fun setKeepConnected(on: Boolean)

    suspend fun deleteAccount()

    fun resetAllData()

    fun lock()

    /** Never show a picture the safety engine flags: no "show anyway". */
    fun setNeverShowSensitive(on: Boolean) {}

    /** The person's mode: hide, or speed. The app never changes it by itself. */
    fun setHide(on: Boolean) {}

    /** Drops the link and opens it again, now. */
    fun reconnect() {}

    /** Claims [name] for this profile; throws what the server answered when it does not give it. */
    suspend fun chooseUsername(name: String) {}
}

/**
 * Hide mode with no link for [Presentation.NO_PRIVATE_LINK_AFTER_MS]: said on
 * every tab, with the way to the switch. Hide never falls back to a link a
 * network could recognise, and the app never changes mode by itself.
 */
@Composable
private fun NoPrivateLink(
    hide: Boolean,
    connection: ConnState,
    toSettings: () -> Unit,
) {
    val down = hide && connection != ConnState.CONNECTED
    var shown by remember { mutableStateOf(false) }
    LaunchedEffect(down) {
        shown = false
        if (down) {
            delay(Presentation.NO_PRIVATE_LINK_AFTER_MS)
            shown = true
        }
    }
    if (!shown) return
    Row(
        Modifier.fillMaxWidth().padding(start = HQMetric.gutter, end = 8.dp, top = 6.dp).testTag("no-private-link"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            "No private connection on this network. Hide mode never uses a link the network could recognise.",
            Modifier.weight(1f),
            style = ui(13.sp, color = HQColor.warning),
        )
        InlineAction("mode", toSettings, Modifier.testTag("no-private-link:mode"), tint = HQColor.warning)
    }
}

private sealed interface Route {
    data class Conversation(val peer: String) : Route

    /** One contact's screen: verification, what they may send, block, report, remove. */
    data class Person(val peer: String) : Route

    /** A safety number; [group] when it is a member's, who need not be a contact. */
    data class Verify(val peer: String, val group: String? = null) : Route

    data object AddContact : Route

    /** A group's conversation. */
    data class Group(val group: String) : Route

    /** A group's own screen: members, invitations, leaving. */
    data class GroupInfo(val group: String) : Route

    data class GroupMember(val group: String, val member: String) : Route

    /** Picking contacts to invite to a group. */
    data class GroupInvite(val group: String) : Route

    data object NewGroup : Route
}

private enum class Tab(val icon: ImageVector) {
    chats(Icons.chats),
    contacts(Icons.contacts),
    settings(Icons.settings),
}

/** The signed-in app: three tabs, and the screens pushed over them, on the hqchat backdrop. */
@Composable
fun ChatApp(
    chat: Chat,
    account: Account,
    actions: AccountActions,
    /** The platform's media: the sandbox, the safety engine and the photo picker. */
    media: MediaSupport? = null,
) {
    var tab by remember { mutableStateOf(Tab.chats) }
    var stack by remember { mutableStateOf(listOf<Route>()) }
    val push = { r: Route -> stack = stack + r }
    val pop = { stack = stack.dropLast(1) }
    // A conversation and its contact's screen lead to each other; going to the
    // one you came from goes back to it, so they never pile up.
    val go = { r: Route -> stack = if (stack.dropLast(1).lastOrNull() == r) stack.dropLast(1) else stack + r }
    val state by chat.state.collectAsState()
    // A username is required: nothing else shows until the server has given one.
    if (account.needsUsername) {
        ChooseUsername(account.usernameRejected, state.connection, actions::chooseUsername, hide = account.hide, reconnect = actions::reconnect, reset = actions::resetAllData)
        return
    }
    SystemBack(enabled = stack.isNotEmpty()) { pop() }

    Backdrop {
        when (val top = stack.lastOrNull()) {
            is Route.Conversation ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) {
                    ConversationScreen(chat, top.peer, back = pop, person = { go(Route.Person(top.peer)) }, media = media)
                }
            is Route.Person ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) {
                    ContactScreen(
                        chat,
                        top.peer,
                        back = pop,
                        message = { go(Route.Conversation(top.peer)) },
                        verify = { push(Route.Verify(top.peer)) },
                        // Back to the tab it started from: their conversation is gone too.
                        removed = { stack = emptyList() },
                        media = media,
                    )
                }
            is Route.Verify ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) { VerifyScreen(chat, top.peer, back = pop, group = top.group) }
            Route.AddContact ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) { AddContactScreen(chat, back = pop) }
            is Route.Group ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) {
                    GroupConversationScreen(
                        chat,
                        top.group,
                        back = pop,
                        info = { go(Route.GroupInfo(top.group)) },
                        member = { push(Route.GroupMember(top.group, it)) },
                        media = media,
                    )
                }
            is Route.GroupInfo ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) {
                    GroupScreen(
                        chat,
                        top.group,
                        back = pop,
                        member = { push(Route.GroupMember(top.group, it)) },
                        invite = { push(Route.GroupInvite(top.group)) },
                        // Back to the tab it started from: its conversation is gone too.
                        gone = { stack = emptyList() },
                    )
                }
            is Route.GroupMember ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) {
                    GroupMemberScreen(
                        chat,
                        top.group,
                        top.member,
                        back = pop,
                        contact = { push(Route.Person(top.member)) },
                        verify = { push(Route.Verify(top.member, top.group)) },
                        media = media,
                    )
                }
            is Route.GroupInvite ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) { InviteToGroupScreen(chat, top.group, back = pop) }
            Route.NewGroup ->
                Column(Modifier.fillMaxSize().safeDrawingPadding()) {
                    // The form gives way to the group it made.
                    NewGroupScreen(chat, back = pop, made = { stack = stack.dropLast(1) + Route.Group(it) })
                }
            null ->
                Scaffold(
                    containerColor = Color.Transparent,
                    bottomBar = {
                        NavigationBar(containerColor = HQColor.screen.copy(alpha = 0.92f), tonalElevation = 0.dp) {
                            for (t in Tab.entries) {
                                val badge =
                                    when (t) {
                                        Tab.chats -> (state.unread + state.groupsUnread).toInt()
                                        Tab.contacts -> state.contacts.count { it.kind == Contact.Kind.INVITE_RECEIVED } + state.groupInvites.size
                                        Tab.settings -> 0
                                    }
                                NavigationBarItem(
                                    selected = t == tab,
                                    onClick = { tab = t },
                                    icon = {
                                        BadgedBox(badge = { if (badge > 0) Badge(containerColor = HQColor.greenBright, contentColor = HQColor.onGreen) { Text(badge.toString()) } }) {
                                            Icon(t.icon, contentDescription = null)
                                        }
                                    },
                                    label = { Text(t.name, style = mono(12.sp, FontWeight.SemiBold)) },
                                    colors =
                                        NavigationBarItemDefaults.colors(
                                            selectedIconColor = HQColor.green,
                                            selectedTextColor = HQColor.green,
                                            indicatorColor = HQColor.green.copy(alpha = 0.12f),
                                            unselectedIconColor = HQColor.textMuted,
                                            unselectedTextColor = HQColor.textMuted,
                                        ),
                                    modifier = Modifier.testTag("tab:${t.name}"),
                                )
                            }
                        }
                    },
                ) { padding ->
                    Column(Modifier.fillMaxSize().padding(padding)) {
                        PromptHeader(tab.name) { StatusChip(state.connection, account.hide, actions::reconnect) }
                        NoPrivateLink(account.hide, state.connection, toSettings = { tab = Tab.settings })
                        when (tab) {
                            Tab.chats ->
                                ChatListScreen(
                                    chat,
                                    open = { push(Route.Conversation(it)) },
                                    addContact = { tab = Tab.contacts },
                                    openGroup = { push(Route.Group(it)) },
                                    newGroup = { push(Route.NewGroup) },
                                )
                            Tab.contacts -> ContactsScreen(chat, open = { push(Route.Person(it)) }, add = { push(Route.AddContact) })
                            Tab.settings -> SettingsScreen(account, actions)
                        }
                    }
                }
        }
    }
}
