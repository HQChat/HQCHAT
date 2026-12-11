package hqchat.app.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp

/** The app's icons, drawn on a 24-unit grid; the same on Android and desktop. */
object Icons {
    private fun icon(name: String, path: String) =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f)
            .addPath(addPathNodes(path), fill = SolidColor(Color.Black))
            .build()

    /** A speech bubble: the chats tab, and the Android status-bar icon. */
    val chats = icon("chats", "M4,3h16a2,2 0,0 1,2 2v11a2,2 0,0 1,-2 2H9l-5,4v-4H4a2,2 0,0 1,-2 -2V5a2,2 0,0 1,2 -2z")

    /** A person. */
    val contacts = icon("contacts", "M12,12a4,4 0,1 0,0 -8a4,4 0,1 0,0 8zM4,20c0,-3.3 3.6,-6 8,-6s8,2.7 8,6v1H4z")

    /** Three sliders. */
    val settings =
        icon(
            "settings",
            "M3,5h9v2H3zM16,4h2v4h-2zM18,5h3v2h-3zM3,11h3v2H3zM8,10h2v4H8zM10,11h11v2H10zM3,17h11v2H3zM16,16h2v4h-2zM18,17h3v2h-3z",
        )
}
