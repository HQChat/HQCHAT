package hqchat.app.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import hqchat.app.Chat
import hqchat.app.android.R

/** What Settings shows of the open profile. */
data class Account(
    val username: String?,
    /** Where the key lives and what unlocks it, in words. */
    val protection: String,
    /** The key is kept in software: warned about. */
    val softwareOnly: Boolean,
    val keepConnected: Boolean,
    /** A username the server refused at sign-in (taken meanwhile). */
    val usernameRejected: String? = null,
)

/** What Settings does beyond the conversations. */
interface AccountActions {
    fun setKeepConnected(on: Boolean)

    suspend fun deleteAccount()

    fun resetAllData()

    fun lock()
}

private sealed interface Route {
    data class Conversation(val peer: String) : Route

    data class Verify(val peer: String) : Route

    data object AddContact : Route
}

private enum class Tab(val icon: Int) {
    chats(R.drawable.ic_notification),
    contacts(R.drawable.ic_tab_contacts),
    settings(R.drawable.ic_tab_settings),
}

/** The signed-in app: three tabs, and the screens pushed over them. */
@Composable
fun ChatApp(
    chat: Chat,
    account: Account,
    actions: AccountActions,
) {
    var tab by remember { mutableStateOf(Tab.chats) }
    var stack by remember { mutableStateOf(listOf<Route>()) }
    val push = { r: Route -> stack = stack + r }
    val pop = { stack = stack.dropLast(1) }
    BackHandler(enabled = stack.isNotEmpty()) { pop() }

    when (val top = stack.lastOrNull()) {
        is Route.Conversation ->
            Column(Modifier.fillMaxSize().safeDrawingPadding()) {
                ConversationScreen(chat, top.peer, back = pop, verify = { push(Route.Verify(top.peer)) })
            }
        is Route.Verify ->
            Column(Modifier.fillMaxSize().safeDrawingPadding()) { VerifyScreen(chat, top.peer, back = pop) }
        Route.AddContact ->
            Column(Modifier.fillMaxSize().safeDrawingPadding()) { AddContactScreen(chat, back = pop) }
        null ->
            Scaffold(
                bottomBar = {
                    NavigationBar {
                        for (t in Tab.entries) {
                            NavigationBarItem(
                                selected = t == tab,
                                onClick = { tab = t },
                                icon = { Icon(painterResource(t.icon), contentDescription = null) },
                                label = { Text(t.name) },
                                modifier = Modifier.testTag("tab:${t.name}"),
                            )
                        }
                    }
                },
            ) { padding ->
                Column(Modifier.fillMaxSize().padding(padding)) {
                    when (tab) {
                        Tab.chats -> ChatListScreen(chat, open = { push(Route.Conversation(it)) }, addContact = { tab = Tab.contacts })
                        Tab.contacts -> ContactsScreen(chat, open = { push(Route.Conversation(it)) }, add = { push(Route.AddContact) })
                        Tab.settings -> SettingsScreen(account, actions)
                    }
                }
            }
    }
}
