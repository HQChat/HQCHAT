package hqchat.app.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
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

    /** A padlock. */
    val lock = icon("lock", "M6,10V8a6,6 0,0 1,12 0v2h1a1,1 0,0 1,1 1v10a1,1 0,0 1,-1 1H5a1,1 0,0 1,-1 -1V11a1,1 0,0 1,1 -1zM8.5,10h7V8a3.5,3.5 0,0 0,-7 0z")

    /** A key: a ring and a toothed shaft. */
    val key = icon("key", "M8,5a5,5 0,1 1,0 10a5,5 0,1 1,0 -10zM8,8.5a1.5,1.5 0,1 0,0 3a1.5,1.5 0,1 0,0 -3zM12.5,11h9.5v2.5h-2v3h-2.5v-3h-5z")

    /** As [icon], with every shape drawn over an earlier one cut out of it. */
    private fun cut(name: String, vararg paths: String) =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f)
            .apply { for (p in paths) addPath(addPathNodes(p), fill = SolidColor(Color.Black), pathFillType = PathFillType.EvenOdd) }
            .build()

    /** A chevron pointing back. */
    val back = icon("back", "M16.5,6L10.5,12l6,6l-2,2L6.5,12l8,-8z")

    /** A chevron pointing on: the row opens a screen. */
    val forward = icon("forward", "M7.5,6L13.5,12l-6,6l2,2L17.5,12l-8,-8z")

    /** An arrow up and out: the row leaves the app. */
    val external = icon("external", "M9,5h10v10h-2.5V9.3L7,18.8L5.2,17L14.7,7.5H9z")

    /** A paper plane: send. */
    val send = icon("send", "M3,20.5L22,12L3,3.5L3,10l13,2l-13,2z")

    /** A framed picture: send a photo or video. */
    val photo = cut("photo", "M3,5h18v14H3zM5,7h14v10H5zM7,15.5l3.5,-4.5l2.5,3l2,-2l2.5,3.5zM15,8.5h2.5V11H15z")

    val plus = icon("plus", "M11,4h2v7h7v2h-7v7h-2v-7H4v-2h7z")

    val check = icon("check", "M9.5,17.5L4,12l1.8,-1.8l3.7,3.7l8.7,-8.7L20,7z")

    /** A shield with a check: the key is verified. */
    val shieldOk = cut("shieldOk", "M12,2l8,3v6c0,5 -3.4,9.3 -8,11c-4.6,-1.7 -8,-6 -8,-11V5zM10.8,15.6L7.4,12.2l1.4,-1.4l2,2l4.4,-4.4l1.4,1.4z")

    /** A shield with an exclamation mark: nothing proves the key yet. */
    val shieldWarn = cut("shieldWarn", "M12,2l8,3v6c0,5 -3.4,9.3 -8,11c-4.6,-1.7 -8,-6 -8,-11V5zM11,7h2v6.5h-2zM11,15h2v2h-2z")

    /** Four blocks: the safety number. */
    val number = icon("number", "M4,4h7v7H4zM13,4h7v7h-7zM4,13h7v7H4zM13,13h7v7h-7z")

    /** An arrow that turns back on itself: reset. */
    val reset = icon("reset", "M8,3.5L3,8l5,4.5zM8,6.75h10.5v12H6v-2.5h10V9.25H8z")

    val flag = icon("flag", "M5,3h2.2v18H5zM7.2,4h12l-3,4.5l3,4.5h-12z")

    /** A barred circle: block. */
    val block =
        cut(
            "block",
            "M12,3a9,9 0,1 0,0 18a9,9 0,1 0,0 -18zM12,5.5a6.5,6.5 0,1 1,0 13a6.5,6.5 0,1 1,0 -13z",
            "M6.5,8.3L8.3,6.5L17.5,15.7L15.7,17.5z",
        )

    val trash = icon("trash", "M9,3h6v2h5v2.2H4V5h5zM6,9h12l-1,12H7z")

    /** Renaming: a pencil. */
    val pencil = icon("pencil", "M4,16.5V20h3.5L18,9.5L14.5,6zM15.7,4.8l3.5,3.5l1.6,-1.6a1,1 0,0 0,0 -1.4l-2.1,-2.1a1,1 0,0 0,-1.4 0z")

    /** Leaving: an arrow out of a doorway. */
    val leave = icon("leave", "M4,3h9v2.5H6.5v13H13V21H4zM15,7.5l4.5,4.5L15,16.5l-1.8,-1.8l1.5,-1.5H9v-2.4h5.7l-1.5,-1.5z")

    val bell = icon("bell", "M12,3a6,6 0,0 1,6 6v5l2,3v1H4v-1l2,-3V9a6,6 0,0 1,6 -6zM10,20h4a2,2 0,0 1,-4 0z")

    /** A page of text. */
    val page = cut("page", "M6,3h8l4,4v14H6zM8,10h8v1.6H8zM8,13.2h8v1.6H8zM8,16.4h5v1.6H8z")

    /** Three sliders. */
    val settings =
        icon(
            "settings",
            "M3,5h9v2H3zM16,4h2v4h-2zM18,5h3v2h-3zM3,11h3v2H3zM8,10h2v4H8zM10,11h11v2H10zM3,17h11v2H3zM16,16h2v4h-2zM18,17h3v2h-3z",
        )
}
