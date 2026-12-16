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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import hqchat.app.Presentation
import hqchat.core.ConnState

// The iOS app's design (apps/apple/HQChat/Helpers/Design), drawn in Compose:
// one product on both phones.

/** The hqchat palette (Tokens.swift `HQColor`). */
object HQColor {
    val bgTop = Color(0xFF101116)
    val bgBottom = Color(0xFF16171D)
    val screen = Color(0xFF070809)
    val panel = Color(0xFF0A0B10)
    val green = Color(0xFF16C46E)
    val greenBright = Color(0xFF1BD676)
    val greenDeep = Color(0xFF0F7D49)
    val purple = Color(0xFF7B2FF7)
    val purpleLight = Color(0xFFA06BFF)
    val warning = Color(0xFFFFB23B)
    val danger = Color(0xFFFF5A3C)
    val dangerLight = Color(0xFFFF8A72)
    val dangerFill = Color(0xFF3A0F0A)
    val textPrimary = Color(0xFFEEF0F3)
    val textSecond = Color(0xFF9A9CA6)
    val textMuted = Color(0xFF83858F)
    val textDim = Color(0xFF8B8D96)
    val onGreen = Color(0xFF06140C)
    val textOnCard = Color(0xFFCDCFD6)
    val inkOnGreenBubble = Color(0xFFEAFFF4)
    val inkOnGreyBubble = Color(0xFFDFE1E8)
    val hairline = Color.White.copy(alpha = 0.08f)
    val fillSoft = Color.White.copy(alpha = 0.04f)
    val menu = Color(0xFF1B1C23)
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

/** The 3×3 grid logo (Identity.swift `HQLogoMark`): green top right, violet bottom left. */
@Composable
fun LogoMark(
    size: Dp = 56.dp,
    modifier: Modifier = Modifier,
) {
    Canvas(modifier.size(size).testTag("logo").semantics { contentDescription = "hqchat" }) {
        val s = this.size.width
        val corner = CornerRadius(s * 0.21f)
        drawRoundRect(HQColor.screen, cornerRadius = corner)
        drawRoundRect(Color.White.copy(alpha = 0.06f), cornerRadius = corner, style = Stroke(1.dp.toPx()))
        for ((color, shift) in listOf(HQColor.green to -0.18f, HQColor.purple to 0.18f)) {
            val c = Offset(s / 2 + s * shift, s / 2 + s * shift)
            drawCircle(Brush.radialGradient(listOf(color.copy(alpha = 0.45f), Color.Transparent), c, s * 0.5f), s * 0.5f, c)
        }
        val cell = s * 0.62f / 3
        val gap = cell * 0.18f
        val origin = (s - (cell * 3 + gap * 2)) / 2
        val lit = mapOf(2 to HQColor.green, 6 to HQColor.purple)
        for (i in 0 until 9) {
            val topLeft = Offset(origin + (i % 3) * (cell + gap), origin + (i / 3) * (cell + gap))
            val r = CornerRadius(cell * 0.18f)
            val color = lit[i]
            if (color == null) {
                drawRoundRect(Color.White.copy(alpha = 0.07f), topLeft, Size(cell, cell), r)
            } else {
                val mid = Offset(topLeft.x + cell / 2, topLeft.y + cell / 2)
                drawCircle(Brush.radialGradient(listOf(color.copy(alpha = 0.6f), Color.Transparent), mid, cell * 1.1f), cell * 1.1f, mid)
                drawRoundRect(
                    Brush.radialGradient(listOf(Color.White, color), Offset(topLeft.x + cell * 0.42f, topLeft.y + cell * 0.36f), cell),
                    topLeft,
                    Size(cell, cell),
                    r,
                )
            }
        }
    }
}

/** The "hq**chat**" wordmark. */
@Composable
fun Wordmark(size: TextUnit = 34.sp) {
    Text(
        buildAnnotatedString {
            withStyle(SpanStyle(fontWeight = FontWeight.Light)) { append("hq") }
            withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append("chat") }
        },
        Modifier.testTag("wordmark"),
        style = TextStyle(fontSize = size, letterSpacing = (-1).sp, color = Color.White),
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
        Text("hqchat", style = mono(size, FontWeight.Bold, HQColor.green))
        Text(":~/", style = mono(size, color = HQColor.textDim))
        Text(path, style = mono(size, FontWeight.SemiBold, HQColor.purpleLight), maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text("$", style = mono(size, color = HQColor.textDim))
    }
}

/** A tab root's top bar (Headers.swift `HQPromptHeader`): `hqchat:~/chats$ █` and the caller's status. */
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

/** A pushed screen's top bar (`HQSubScreenHeader`): `[<]` and the path one segment deeper. */
@Composable
fun SubHeader(
    path: String,
    onBack: () -> Unit,
    actions: @Composable RowScope.() -> Unit = {},
) {
    Column(Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 2.dp).testTag("prompt:$path"), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            BackControl(onBack)
            PromptPath(path, 15.sp, Modifier.weight(1f))
            actions()
        }
        Rule()
    }
}

/** `[<]`, a 44 dp target named "back". */
@Composable
fun BackControl(onBack: () -> Unit) {
    Box(
        Modifier.sizeIn(minWidth = 44.dp, minHeight = 44.dp).clickable(role = Role.Button, onClick = onBack).semantics(mergeDescendants = true) { contentDescription = "back" },
        contentAlignment = Alignment.Center,
    ) { Text("[<]", style = mono(15.sp, FontWeight.Bold, HQColor.green)) }
}

/** The link's status as a chip (ConnectionStatus.swift): `SECURE`, `LINK..`, `AUTH..`, `DOWN`. */
@Composable
fun StatusChip(state: ConnState) {
    val color =
        when (state) {
            ConnState.CONNECTED -> HQColor.green
            ConnState.CONNECTING, ConnState.AUTHENTICATING -> HQColor.warning
            ConnState.OFFLINE -> HQColor.textMuted
        }
    val label = Presentation.statusLabel(state)
    Row(
        Modifier.border(1.dp, color.copy(alpha = 0.35f)).padding(horizontal = 8.dp, vertical = 4.dp).semantics(mergeDescendants = true) { contentDescription = label },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(Modifier.size(6.dp).background(color, CircleShape))
        Text(Presentation.statusCode(state), style = mono(10.5.sp, FontWeight.Bold, color).copy(letterSpacing = 1.sp), maxLines = 1)
    }
}

/** A squircle avatar with initials over the panel, a brand glow and an optional online dot. */
@Composable
fun Avatar(
    name: String,
    size: Dp = 44.dp,
    glow: Color = HQColor.purple,
    online: Boolean? = null,
) {
    val shape = RoundedCornerShape(size * 0.17f)
    val textSize = with(LocalDensity.current) { (size * 0.34f).toSp() }
    Box(Modifier.size(size)) {
        Box(
            Modifier
                .size(size)
                .clip(shape)
                .background(HQColor.panel)
                .background(Brush.radialGradient(listOf(glow.copy(alpha = 0.5f), Color.Transparent)))
                .border(1.dp, HQColor.hairline, shape),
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

/** The solid green-gradient button (`HQPrimaryButtonStyle`). */
@Composable
fun PrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    height: Dp = 48.dp,
) {
    Box(
        modifier
            .fillMaxWidth()
            .heightIn(min = height)
            .alpha(if (enabled) 1f else 0.45f)
            .background(Brush.linearGradient(listOf(HQColor.greenBright, HQColor.greenDeep)))
            .border(1.dp, HQColor.green.copy(alpha = 0.75f))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) { Text(text, style = ui(15.sp, FontWeight.Bold, HQColor.onGreen)) }
}

/** The outlined neutral button (`HQSecondaryButtonStyle`), or the red one for what cannot be undone. */
@Composable
fun OutlineButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    danger: Boolean = false,
    enabled: Boolean = true,
) {
    Box(
        modifier
            .fillMaxWidth()
            .heightIn(min = 44.dp)
            .alpha(if (enabled) 1f else 0.45f)
            .background(if (danger) HQColor.dangerFill else Color.White.copy(alpha = 0.07f))
            .border(1.dp, if (danger) HQColor.danger else Color.White.copy(alpha = 0.28f))
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, style = mono(13.5.sp, if (danger) FontWeight.Bold else FontWeight.SemiBold, if (danger) HQColor.dangerLight else HQColor.textPrimary))
    }
}

/** An action inside a card or a row (`HQInlineActionStyle`): `accept`, `[change]`. */
@Composable
fun InlineAction(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = HQColor.green,
) {
    Box(
        modifier
            .sizeIn(minHeight = 36.dp)
            .background(tint.copy(alpha = 0.10f))
            .border(1.dp, tint.copy(alpha = 0.55f))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) { Text(text, style = mono(12.sp, FontWeight.Bold, tint)) }
}

/** A monospace section label above a field or a card (`HQFieldLabel`). */
@Composable
fun FieldLabel(
    text: String,
    modifier: Modifier = Modifier,
    tint: Color = HQColor.textDim,
) {
    Text(text.uppercase(), modifier, style = mono(11.sp, FontWeight.SemiBold, tint).copy(letterSpacing = 1.5.sp))
}

/** A card (`hqCard`): faint fill and hairline border; an accent lights the border and a left rail. */
fun Modifier.card(
    accent: Color? = null,
    padding: Dp = 14.dp,
): Modifier =
    this
        .fillMaxWidth()
        .background(accent?.copy(alpha = 0.05f) ?: HQColor.fillSoft, RectangleShape)
        .border(1.dp, accent?.copy(alpha = 0.40f) ?: HQColor.hairline)
        .drawBehind { if (accent != null) drawRect(accent, size = Size(2.dp.toPx(), size.height)) }
        .padding(padding)

/** The line you type on (`HQTextField`): a caret that lights on focus, an optional prefix, one underline. */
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
) {
    val interaction = remember { MutableInteractionSource() }
    val focused by interaction.collectIsFocusedAsState()
    val style = (if (monospaced) mono(15.sp, FontWeight.Normal, HQColor.textPrimary) else ui(15.sp, color = HQColor.textPrimary))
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
                    .heightIn(min = 48.dp)
                    .background(Color.White.copy(alpha = if (focused) 0.055f else 0.03f))
                    .drawBehind {
                        val thick = (if (focused) 1.5.dp else 1.dp).toPx()
                        drawRect(if (focused) HQColor.green else Color.White.copy(alpha = 0.16f), Offset(0f, size.height - thick), Size(size.width, thick))
                    }.padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    caret ?: if (focused) "▸" else "▹",
                    Modifier.padding(end = 8.dp),
                    style = mono(13.sp, FontWeight.Bold, if (focused) HQColor.greenBright else HQColor.textDim),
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
        Text(title, style = ui(15.sp, FontWeight.SemiBold, HQColor.textPrimary), textAlign = TextAlign.Center)
        Text(message, style = ui(13.sp, color = HQColor.textMuted), textAlign = TextAlign.Center)
        if (action != null && onAction != null) PrimaryButton(action, onAction, Modifier.padding(top = 4.dp).width(240.dp))
    }
}
