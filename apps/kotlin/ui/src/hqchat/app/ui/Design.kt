package hqchat.app.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsFocusedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Presentation
import hqchat.core.ConnState

// The iOS app's design (apps/apple/HQChat/Helpers/Design), drawn in Compose:
// one product on both phones.

/** The frncaa palette (Tokens.swift `HQColor`). */
object HQColor {
    val bgTop = Color(0xFF101116)
    val bgBottom = Color(0xFF16171D)
    val screen = Color(0xFF070809)
    val panel = Color(0xFF0A0B10)
    val green = Color(0xFF16C46E)
    val greenBright = Color(0xFF1BD676)
    val greenDeep = Color(0xFF0F7D49)
    val purple = Color(0xFF7B2FF7)
    val purpleLight = Color(0xFFAC7DFF)
    val warning = Color(0xFFFFB23B)
    val danger = Color(0xFFFF5A3C)
    val dangerLight = Color(0xFFFF8A72)
    val dangerFill = Color(0xFF3A0F0A)
    val textPrimary = Color(0xFFEEF0F3)
    val textSecond = Color(0xFFB6B8C2)
    val textMuted = Color(0xFFA2A4AE)
    val textDim = Color(0xFF9799A3)

    /** What a control that is off is written in. */
    val textOff = Color(0xFF8A8C96)
    val onGreen = Color(0xFF06140C)
    val textOnCard = Color(0xFFCDCFD6)
    val inkOnGreenBubble = Color(0xFFEAFFF4)
    val inkOnGreyBubble = Color(0xFFDFE1E8)
    val hairline = Color.White.copy(alpha = 0.10f)
    val fillSoft = Color.White.copy(alpha = 0.04f)
    val menu = Color(0xFF1B1C23)

    // Solid, so a card or a control reads the same over the backdrop's glows.
    val surface = Color(0xFF15161C)
    val surfaceBorder = Color.White.copy(alpha = 0.12f)
    val control = Color(0xFF22242D)
    val controlBorder = Color.White.copy(alpha = 0.34f)
    val controlOff = Color(0xFF1A1B21)
}

/**
 * The sizes controls are built on (Tokens.swift `HQMetric`). Nothing you can
 * press is smaller than [tap] either way: 48 dp, Android's own minimum, where
 * iOS has 44 pt.
 */
object HQMetric {
    val tap = 48.dp

    /** The one action a screen is for. */
    val primary = 52.dp

    /** Any other full-width button, and a field. */
    val control = 50.dp

    /** A small key inside a row or a card: this tall drawn, [tap] to hit. */
    val compact = 36.dp

    /** A row of a list or a group. */
    val row = 60.dp

    /** The one edge headers, cards, bubbles and the composer share. */
    val gutter = 16.dp
}

/** Monospace for anything machine-ish (keys, stamps, status, prompts); sans for prose. */
val Mono = FontFamily.Monospace

fun mono(
    size: TextUnit,
    weight: FontWeight = FontWeight.Medium,
    color: Color = Color.Unspecified,
) = TextStyle(fontFamily = Mono, fontSize = size, fontWeight = weight, color = color)

fun ui(
    size: TextUnit,
    weight: FontWeight = FontWeight.Normal,
    color: Color = Color.Unspecified,
) = TextStyle(fontSize = size, fontWeight = weight, color = color)

/** Always dark, square-cornered and green, as on iOS. */
@Composable
fun HQTheme(content: @Composable () -> Unit) {
    val scheme =
        darkColorScheme(
            primary = HQColor.green,
            onPrimary = HQColor.onGreen,
            primaryContainer = HQColor.greenDeep,
            onPrimaryContainer = HQColor.inkOnGreenBubble,
            secondary = HQColor.purpleLight,
            onSecondary = HQColor.textPrimary,
            background = HQColor.bgTop,
            onBackground = HQColor.textPrimary,
            surface = HQColor.bgTop,
            onSurface = HQColor.textPrimary,
            surfaceVariant = HQColor.panel,
            onSurfaceVariant = HQColor.textSecond,
            surfaceContainer = HQColor.bgBottom,
            surfaceContainerHigh = HQColor.menu,
            surfaceContainerHighest = HQColor.menu,
            outline = HQColor.textMuted,
            outlineVariant = HQColor.hairline,
            error = HQColor.danger,
            onError = HQColor.textPrimary,
        )
    val square = RoundedCornerShape(2.dp)
    MaterialTheme(
        colorScheme = scheme,
        shapes = Shapes(extraSmall = square, small = square, medium = square, large = RoundedCornerShape(4.dp), extraLarge = RoundedCornerShape(4.dp)),
        content = content,
    )
}

/** The backdrop (Backdrop.swift): a dark gradient, a green and a violet glow, scanlines and a vignette. */
@Composable
fun Backdrop(
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    Box(
        modifier.fillMaxSize().drawBehind {
            drawRect(Brush.verticalGradient(listOf(HQColor.bgTop, HQColor.bgBottom)))
            val w = size.width
            val h = size.height
            for ((color, center) in listOf(HQColor.green to Offset(w * 0.12f, h * 0.08f), HQColor.purple to Offset(w * 0.92f, h * 0.95f))) {
                drawCircle(Brush.radialGradient(listOf(color.copy(alpha = 0.30f), Color.Transparent), center, w * 0.75f), w * 0.75f, center)
            }
            val line = Color.Black.copy(alpha = 0.18f)
            var y = 0f
            val step = 3.dp.toPx()
            while (y < h) {
                drawRect(line, Offset(0f, y), Size(w, 1f))
                y += step
            }
            drawRect(Brush.radialGradient(listOf(Color.Transparent, Color.Black.copy(alpha = 0.55f)), Offset(w / 2, h / 2), maxOf(w, h) * 0.75f))
        },
        content = content,
    )
}

/** The mark's grid and sizes in grid units: the app icon's drawing (`scripts/app-icon.mjs`). */
const val LOGO_GRID = 60f
const val LOGO_CELL = 5f
const val LOGO_CORE = 12f
const val LOGO_SHADOW = 1.5f

/** Cell centres from the tile's centre, clockwise from the top: whole points of a circle of radius 17. */
val LOGO_RING = listOf(
    0 to -17, 8 to -15, 15 to -8, 17 to 0, 15 to 8, 8 to 15,
    0 to 17, -8 to 15, -15 to 8, -17 to 0, -15 to -8, -8 to -15,
)

/** The Frncaa mark (Identity.swift `HQLogoMark`): a ring of twelve square cells around one green core, each with a flat shadow. */
@Composable
fun LogoMark(
    size: Dp = 56.dp,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier.size(size).testTag("logo").semantics { contentDescription = "frncaa" }) {
        val s = this.size.width
        val corner = CornerRadius(s * 0.21f)
        drawRoundRect(HQColor.screen, cornerRadius = corner)
        drawRoundRect(Color.White.copy(alpha = 0.06f), cornerRadius = corner, style = Stroke(1.dp.toPx()))
        val unit = s / LOGO_GRID
        val middle = LOGO_GRID / 2
        val faces = LOGO_RING.map { (x, y) -> Triple(Offset(x.toFloat(), y.toFloat()), LOGO_CELL, HQColor.textPrimary) } +
            Triple(Offset.Zero, LOGO_CORE, HQColor.greenBright)
        fun square(color: Color, centre: Offset, side: Float, shift: Float) = drawRect(
            color,
            Offset((middle + centre.x - side / 2 + shift) * unit, (middle + centre.y - side / 2 + shift) * unit),
            Size(side * unit, side * unit),
        )
        for ((centre, side, _) in faces) square(HQColor.greenDeep, centre, side, LOGO_SHADOW)
        for ((centre, side, color) in faces) square(color, centre, side, 0f)
    }
}

/** The "frncaa" wordmark: the name in lowercase, bold, as the site writes it. */
@Composable
fun Wordmark(size: TextUnit = 34.sp) {
    Text(
        "frncaa",
        Modifier.testTag("wordmark"),
        style = TextStyle(fontSize = size, fontWeight = FontWeight.Bold, letterSpacing = (-1).sp, color = Color.White),
    )
}

/** A dashed rule: the separator this UI uses instead of a divider. */
@Composable
fun Rule(
    modifier: Modifier = Modifier,
    color: Color = HQColor.hairline,
) {
    Canvas(modifier.fillMaxWidth().height(1.dp)) {
        drawLine(color, Offset(0f, size.height / 2), Offset(size.width, size.height / 2), 1.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx())))
    }
}

@Composable
private fun Blink(content: @Composable () -> Unit) {
    val blink = rememberInfiniteTransition(label = "cursor")
    val alpha by blink.animateFloat(1f, 0.15f, infiniteRepeatable(tween(500, easing = LinearEasing), RepeatMode.Reverse), label = "cursor")
    Box(Modifier.alpha(alpha)) { content() }
}

@Composable
private fun PromptPath(
    path: String,
    size: TextUnit,
    modifier: Modifier = Modifier,
) {
    Row(modifier.semantics(mergeDescendants = true) { heading() }, verticalAlignment = Alignment.CenterVertically) {
        Text("frncaa", style = mono(size, FontWeight.Bold, HQColor.green))
        Text(":~/", style = mono(size, color = HQColor.textDim))
        Text(path, style = mono(size, FontWeight.SemiBold, HQColor.purpleLight), maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text("$", style = mono(size, color = HQColor.textDim))
    }
}

/** A tab root's top bar (Headers.swift `HQPromptHeader`): `frncaa:~/chats$ █` and the caller's status. */
@Composable
fun PromptHeader(
    path: String,
    trailing: @Composable RowScope.() -> Unit = {},
) {
    Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 2.dp).testTag("prompt:$path"), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp).heightIn(min = 32.dp), verticalAlignment = Alignment.CenterVertically) {
            // The path takes what it needs; the status gets the rest.
            PromptPath(path, 16.sp)
            Blink { Text(" █", style = mono(16.sp, color = HQColor.green)) }
            Spacer(Modifier.weight(1f).width(8.dp))
            trailing()
        }
        Rule()
    }
}

/** A pushed screen's top bar (`HQSubScreenHeader`): the way back on a key, and the path one segment deeper. */
@Composable
fun SubHeader(
    path: String,
    onBack: () -> Unit,
    actions: @Composable RowScope.() -> Unit = {},
) {
    Column(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 2.dp).testTag("prompt:$path"), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = HQMetric.gutter), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            BackControl(onBack)
            PromptPath(path, 15.sp, Modifier.weight(1f))
            actions()
        }
        Rule()
    }
}

/** The way back: a green chevron on a key, named "back"; [bare] inside a bar that is itself the surface. */
@Composable
fun BackControl(
    onBack: () -> Unit,
    bare: Boolean = false,
) {
    IconControl(Icons.back, "back", onBack, tint = HQColor.green, bare = bare)
}

/**
 * An icon-only control on a square key (`HQIconButton`): a bare glyph on the
 * backdrop reads as decoration, on a key it reads as something to press.
 * [solid] is the green key of the control that sends; [bare] drops the key for
 * a bar that is itself the surface (the conversation's header), where a row of
 * keys reads as a row of boxes. Always [HQMetric.tap] square to hit.
 */
@Composable
fun IconControl(
    icon: ImageVector,
    description: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = HQColor.textPrimary,
    solid: Boolean = false,
    bare: Boolean = false,
    enabled: Boolean = true,
) {
    val fill =
        when {
            bare -> SolidColor(Color.Transparent)
            !enabled -> SolidColor(HQColor.controlOff)
            solid -> Brush.verticalGradient(listOf(HQColor.greenBright, HQColor.green))
            else -> SolidColor(HQColor.control)
        }
    val outline =
        when {
            bare -> Color.Transparent
            !enabled -> Color.White.copy(alpha = 0.14f)
            solid -> HQColor.greenBright
            else -> HQColor.controlBorder
        }
    Box(
        modifier
            .size(HQMetric.tap)
            .background(fill)
            .border(1.dp, outline)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            icon,
            contentDescription = null,
            Modifier.size(if (bare) 26.dp else 22.dp),
            tint = if (!enabled) HQColor.textOff else if (solid) HQColor.onGreen else tint,
        )
    }
}

/**
 * The link's status as a chip (ConnectionStatus.swift): `SECURE`, `LINK..`,
 * `AUTH..`, `DOWN`; in hide mode it names the mode in every state. Pressed, it
 * says so in words, with [reconnect] when there is no link.
 */
@Composable
fun StatusChip(
    state: ConnState,
    hide: Boolean = false,
    reconnect: () -> Unit = {},
) {
    var open by remember { mutableStateOf(false) }
    val color =
        when (state) {
            ConnState.CONNECTED -> HQColor.green
            ConnState.CONNECTING, ConnState.AUTHENTICATING -> HQColor.warning
            ConnState.OFFLINE -> HQColor.textMuted
        }
    val label = Presentation.statusLabel(state, hide)
    Box(
        Modifier
            .sizeIn(minWidth = HQMetric.tap, minHeight = HQMetric.tap)
            .clickable(role = Role.Button, onClickLabel = "show the connection") { open = true }
            .semantics { contentDescription = label }
            .testTag("status-chip"),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            Modifier.background(HQColor.control).border(1.dp, color.copy(alpha = 0.6f)).padding(horizontal = 9.dp, vertical = 6.dp).clearAndSetSemantics {},
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Box(Modifier.size(6.dp).background(color, CircleShape))
            Text(Presentation.statusCode(state, hide), style = mono(12.sp, FontWeight.Bold, color).copy(letterSpacing = 1.sp), maxLines = 1)
        }
    }
    if (open) {
        val down = state == ConnState.OFFLINE
        AlertDialog(
            onDismissRequest = { open = false },
            containerColor = HQColor.menu,
            title = { Text("connection", style = ui(18.sp, FontWeight.SemiBold, HQColor.textPrimary)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(label, Modifier.testTag("status-words"), style = ui(16.sp, FontWeight.SemiBold, color))
                    if (down) Text("Messages you write are kept and go when the connection is back.", style = ui(15.sp, color = HQColor.textOnCard))
                }
            },
            confirmButton = {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlineButton("close", { open = false }, Modifier.weight(1f))
                    if (down) {
                        OutlineButton(
                            "reconnect",
                            {
                                open = false
                                reconnect()
                            },
                            Modifier.weight(1f).testTag("reconnect"),
                        )
                    }
                }
            },
        )
    }
}

/**
 * A squircle avatar with initials over the panel, a brand glow and an optional
 * online dot. The name is always beside it, so a screen reader gets only what
 * the dot says.
 */
@Composable
fun Avatar(
    name: String,
    size: Dp = 44.dp,
    glow: Color = HQColor.purple,
    online: Boolean? = null,
) {
    val shape = RoundedCornerShape(size * 0.17f)
    val textSize = with(LocalDensity.current) { (size * 0.34f).toSp() }
    Box(Modifier.size(size).clearAndSetSemantics { if (online == true) contentDescription = "online" }) {
        Box(
            Modifier
                .size(size)
                .clip(shape)
                .background(HQColor.panel)
                .background(Brush.radialGradient(listOf(glow.copy(alpha = 0.5f), Color.Transparent)))
                .border(1.dp, glow.copy(alpha = 0.55f), shape),
            contentAlignment = Alignment.Center,
        ) { Text(Presentation.initials(name), style = ui(textSize, FontWeight.SemiBold, Color.White)) }
        if (online != null) {
            Box(
                Modifier
                    .align(Alignment.BottomEnd)
                    .offset(x = -size * 0.04f, y = -size * 0.04f)
                    .size(size * 0.18f)
                    .background(if (online) HQColor.green else Color.Gray, CircleShape)
                    .border(size * 0.03f, HQColor.screen, CircleShape),
            )
        }
    }
}

/**
 * What every button is drawn on: a fill and an outline, so it reads as a key
 * to press over any backdrop, and a plain dark key when it is off (never a
 * faded one, which reads as decoration).
 */
@Composable
private fun Key(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier,
    enabled: Boolean,
    height: Dp,
    fill: Brush,
    outline: Color,
    ink: Color,
    style: TextStyle,
    icon: ImageVector?,
) {
    val color = if (enabled) ink else HQColor.textOff
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = height)
            .background(if (enabled) fill else SolidColor(HQColor.controlOff))
            .border(1.dp, if (enabled) outline else Color.White.copy(alpha = 0.14f))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 14.dp),
        horizontalArrangement = Arrangement.spacedBy(9.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (icon != null) Icon(icon, contentDescription = null, Modifier.size(18.dp), tint = color)
        // A second line for large text or a narrow screen: a label cut short says nothing.
        Text(text, Modifier.weight(1f, fill = false).padding(vertical = 6.dp), style = style.copy(color = color), maxLines = 2, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center)
    }
}

/** The solid green key (`HQPrimaryButtonStyle`): the one action a screen is for. */
@Composable
fun PrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    height: Dp = HQMetric.primary,
    icon: ImageVector? = null,
) {
    Key(text, onClick, modifier, enabled, height, Brush.verticalGradient(listOf(HQColor.greenBright, HQColor.green)), HQColor.greenBright, HQColor.onGreen, ui(16.sp, FontWeight.Bold), icon)
}

/** The neutral key (`HQSecondaryButtonStyle`), or the red one for what cannot be undone. */
@Composable
fun OutlineButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    danger: Boolean = false,
    enabled: Boolean = true,
    icon: ImageVector? = null,
) {
    Key(
        text,
        onClick,
        modifier,
        enabled,
        HQMetric.control,
        SolidColor(if (danger) HQColor.dangerFill else HQColor.control),
        if (danger) HQColor.danger else HQColor.controlBorder,
        if (danger) HQColor.dangerLight else HQColor.textPrimary,
        ui(15.sp, FontWeight.SemiBold),
        icon,
    )
}

/**
 * A small key inside a card or a row (`HQCompactButtonStyle`): `accept`,
 * `retry`. Drawn [HQMetric.compact] tall, and [HQMetric.tap] either way to
 * hit. A [tint] colours it; none makes it the neutral key.
 */
@Composable
fun InlineAction(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color? = HQColor.green,
) {
    Box(
        modifier.sizeIn(minWidth = HQMetric.tap, minHeight = HQMetric.tap).clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .heightIn(min = HQMetric.compact)
                .background(tint?.copy(alpha = 0.16f) ?: HQColor.control)
                .border(1.dp, tint?.copy(alpha = 0.75f) ?: HQColor.controlBorder)
                .padding(horizontal = 12.dp),
            contentAlignment = Alignment.Center,
        ) { Text(text, style = ui(14.sp, FontWeight.SemiBold, tint ?: HQColor.textPrimary), maxLines = 1) }
    }
}

/** A monospace section label above a field or a card (`HQFieldLabel`). */
@Composable
fun FieldLabel(
    text: String,
    modifier: Modifier = Modifier,
    tint: Color = HQColor.textDim,
) {
    Text(text.uppercase(), modifier, style = mono(12.sp, FontWeight.SemiBold, tint).copy(letterSpacing = 1.5.sp))
}

/** A card (`hqCard`): a solid surface and an outline; an accent lights the outline and a left rail. */
fun Modifier.card(
    accent: Color? = null,
    padding: Dp = 14.dp,
): Modifier =
    this
        .fillMaxWidth()
        .background(HQColor.surface, RectangleShape)
        .border(1.dp, accent?.copy(alpha = 0.50f) ?: HQColor.surfaceBorder)
        .drawBehind { if (accent != null) drawRect(accent, size = Size(3.dp.toPx(), size.height)) }
        .padding(padding)

/** The field you type in (`HQTextField`): a box with an outline that turns green on focus, a caret, an optional prefix. */
@Composable
fun LineField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    prefix: String? = null,
    monospaced: Boolean = false,
    singleLine: Boolean = true,
    maxLines: Int = 1,
    caret: String? = null,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    enabled: Boolean = true,
    minHeight: Dp = HQMetric.control,
) {
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val style = (if (monospaced) mono(16.sp, FontWeight.Normal, HQColor.textPrimary) else ui(16.sp, color = HQColor.textPrimary))
    BasicTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = modifier.fillMaxWidth(),
        enabled = enabled,
        textStyle = style,
        singleLine = singleLine,
        maxLines = if (singleLine) 1 else maxLines,
        keyboardOptions = keyboardOptions,
        interactionSource = interaction,
        cursorBrush = SolidColor(HQColor.green),
        decorationBox = { inner ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = minHeight)
                    .background(HQColor.surface)
                    .border(if (focused) 1.5.dp else 1.dp, if (focused) HQColor.green else HQColor.controlBorder)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    caret ?: if (focused) "▸" else "▹",
                    Modifier.padding(end = 8.dp),
                    style = mono(14.sp, FontWeight.Bold, if (focused) HQColor.greenBright else HQColor.textSecond),
                )
                if (prefix != null) Text(prefix, style = style.copy(color = HQColor.textMuted))
                Box(Modifier.weight(1f)) {
                    if (value.isEmpty()) Text(placeholder, style = style.copy(color = HQColor.textMuted))
                    inner()
                }
            }
        },
    )
}

/** An empty screen (`HQEmptyState`): the logo dimmed, a title, a line, and maybe a way forward. */
@Composable
fun EmptyState(
    title: String,
    message: String,
    action: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Column(
        Modifier.fillMaxSize().padding(horizontal = 32.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        LogoMark(54.dp, Modifier.alpha(0.55f))
        Text(title, style = ui(17.sp, FontWeight.SemiBold, HQColor.textPrimary), textAlign = TextAlign.Center)
        Text(message, style = ui(14.sp, color = HQColor.textMuted), textAlign = TextAlign.Center)
        if (action != null && onAction != null) PrimaryButton(action, onAction, Modifier.padding(top = 4.dp).width(260.dp), icon = Icons.plus)
    }
}
