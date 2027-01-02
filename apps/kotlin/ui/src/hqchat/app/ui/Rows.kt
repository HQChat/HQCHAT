package hqchat.app.ui

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// The rows settings and a contact's screen are made of (Rows.swift): a titled
// card, and in it rows that are each one control, as wide as the card and at
// least HQMetric.row tall. Nothing to aim at: the row is the target.

/** A titled card of rows (`HQGroup`), with an optional line under it. */
@Composable
fun Group(
    title: String? = null,
    tint: Color = HQColor.textSecond,
    footer: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (title != null) FieldLabel(title, Modifier.padding(start = 2.dp).semantics { heading() }, tint)
        Column(Modifier.card(padding = 0.dp), content = content)
        if (footer != null) Text(footer, Modifier.padding(horizontal = 2.dp), style = ui(13.sp, color = HQColor.textMuted))
    }
}

/** The hairline between two rows of a group, starting where their text does. */
@Composable
fun RowDivider() {
    Box(Modifier.fillMaxWidth().padding(start = 14.dp).height(1.dp).background(HQColor.hairline))
}

/** An icon on a tinted square (`HQIconTile`): what a row is about, at a glance. */
@Composable
fun IconTile(
    icon: ImageVector,
    tint: Color = HQColor.green,
    size: Dp = 36.dp,
) {
    Box(Modifier.size(size).background(tint.copy(alpha = 0.14f)).border(1.dp, tint.copy(alpha = 0.5f)), contentAlignment = Alignment.Center) {
        Icon(icon, contentDescription = null, Modifier.size(size * 0.5f), tint = tint)
    }
}

/** What a row ends in: a chevron when it opens a screen, an arrow when it leaves the app. */
enum class Trailing { NONE, CHEVRON, EXTERNAL }

@Composable
private fun RowText(
    title: String,
    subtitle: String?,
    titleColor: Color,
    modifier: Modifier,
) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(title, style = ui(16.sp, FontWeight.SemiBold, titleColor))
        if (subtitle != null) Text(subtitle, style = ui(13.sp, color = HQColor.textMuted))
    }
}

/** A row that does something when pressed (`HQActionRow`): the whole row is the button. */
@Composable
fun ActionRow(
    icon: ImageVector,
    title: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = HQColor.green,
    subtitle: String? = null,
    trailing: Trailing = Trailing.NONE,
    titleColor: Color = HQColor.textPrimary,
) {
    Row(
        modifier.fillMaxWidth().heightIn(min = HQMetric.row).clickable(role = Role.Button, onClick = onClick).padding(horizontal = 14.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        IconTile(icon, tint)
        RowText(title, subtitle, titleColor, Modifier.weight(1f))
        when (trailing) {
            Trailing.NONE -> Unit
            Trailing.CHEVRON -> Icon(Icons.forward, contentDescription = null, Modifier.size(18.dp), tint = HQColor.textSecond)
            Trailing.EXTERNAL -> Icon(Icons.external, contentDescription = null, Modifier.size(18.dp), tint = HQColor.textSecond)
        }
    }
}

/** A row that only says something (`HQNavRow` with nothing to press). */
@Composable
fun InfoRow(
    icon: ImageVector,
    title: String,
    subtitle: String?,
    modifier: Modifier = Modifier,
    tint: Color = HQColor.green,
) {
    Row(
        modifier.fillMaxWidth().heightIn(min = HQMetric.row).padding(horizontal = 14.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        IconTile(icon, tint)
        RowText(title, subtitle, HQColor.textPrimary, Modifier.weight(1f))
    }
}

/**
 * A switch whose whole row is the control (`HQSwitchRow`): the system switch
 * is hit only on its 52 dp track. Drawn square, like everything else; a
 * screen reader still meets a switch.
 */
@Composable
fun SwitchRow(
    title: String,
    checked: Boolean,
    onChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    tint: Color = HQColor.green,
    inset: Dp = 14.dp,
) {
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = HQMetric.row)
            .toggleable(value = checked, role = Role.Switch, onValueChange = onChange)
            .padding(horizontal = inset, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        RowText(title, subtitle, HQColor.textPrimary, Modifier.weight(1f))
        val x by animateDpAsState(if (checked) 24.dp else 2.dp, label = "switch")
        Box(
            Modifier
                .size(52.dp, 30.dp)
                .background(if (checked) tint.copy(alpha = 0.30f) else HQColor.control)
                .border(1.dp, if (checked) tint else HQColor.controlBorder),
        ) {
            Box(Modifier.offset(x = x, y = 2.dp).size(26.dp).background(if (checked) tint else HQColor.textMuted))
        }
    }
}
