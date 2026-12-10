package com.srivani.booking.ui

import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.em
import androidx.compose.ui.text.TextStyle
import androidx.compose.material3.Typography
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import com.srivani.booking.data.ThemeMode

/** The design's palette (docs/design/html/f.css), light and a dark variant in the same style. */
data class AppColors(
    val dark: Boolean,
    val bg: Color,
    val card: Color,
    val border: Color,
    val text: Color,
    val muted: Color,
    val hint: Color,
    /** Dashed row divider and neutral fills. */
    val soft: Color,
    val fieldBorder: Color,
    val ok: Color,
    val amber: Color,
    val red: Color,
    /** Filled dots and history cells. */
    val okFill: Color,
    val amberFill: Color,
    val redFill: Color,
    val chip: Color,
    val chipOn: Color,
    val chipOnText: Color,
    val bar: Color,
    val barText: Color,
    val barAccent: Color,
    val barDisabled: Color,
    val barDanger: Color,
    val dangerBg: Color,
    val dangerText: Color,
    val okBg: Color,
    val okText: Color,
    val logBg: Color,
    val logText: Color,
    val navBg: Color,
)

val LightColors = AppColors(
    dark = false,
    bg = Color(0xFFFAFAF7), card = Color.White, border = Color(0xFFE7E5E4),
    text = Color(0xFF1C1917), muted = Color(0xFF78716C), hint = Color(0xFFA8A29E),
    soft = Color(0xFFF0EEE9), fieldBorder = Color(0xFFD6D3D1),
    ok = Color(0xFF15803D), amber = Color(0xFFB45309), red = Color(0xFFB91C1C),
    okFill = Color(0xFF16A34A), amberFill = Color(0xFFD97706), redFill = Color(0xFFDC2626),
    chip = Color(0xFFF0EEE9), chipOn = Color(0xFF1C1917), chipOnText = Color.White,
    bar = Color(0xFF1C1917), barText = Color.White, barAccent = Color(0xFFFCD34D),
    barDisabled = Color(0xFFA8A29E), barDanger = Color(0xFFB91C1C),
    dangerBg = Color(0xFFFEE2E2), dangerText = Color(0xFF991B1B),
    okBg = Color(0xFFDCFCE7), okText = Color(0xFF166534),
    logBg = Color(0xFFFAFAF9), logText = Color(0xFF44403C), navBg = Color.White,
)

val DarkColors = AppColors(
    dark = true,
    bg = Color(0xFF141311), card = Color(0xFF1F1D1B), border = Color(0xFF3A3633),
    text = Color(0xFFF5F5F4), muted = Color(0xFFA8A29E), hint = Color(0xFF78716C),
    soft = Color(0xFF2E2B28), fieldBorder = Color(0xFF57534E),
    ok = Color(0xFF4ADE80), amber = Color(0xFFFBBF24), red = Color(0xFFF87171),
    okFill = Color(0xFF16A34A), amberFill = Color(0xFFD97706), redFill = Color(0xFFDC2626),
    chip = Color(0xFF2E2B28), chipOn = Color(0xFFF5F5F4), chipOnText = Color(0xFF1C1917),
    bar = Color(0xFF0C0A09), barText = Color(0xFFF5F5F4), barAccent = Color(0xFFFCD34D),
    barDisabled = Color(0xFF57534E), barDanger = Color(0xFFB91C1C),
    dangerBg = Color(0xFF3F1D1D), dangerText = Color(0xFFFCA5A5),
    okBg = Color(0xFF14341F), okText = Color(0xFF86EFAC),
    logBg = Color(0xFF191817), logText = Color(0xFFD6D3D1), navBg = Color(0xFF1F1D1B),
)

val LocalAppColors = staticCompositionLocalOf { LightColors }

/** `Ui.colors` inside any composable under [AppTheme]. */
object Ui {
    val colors: AppColors
        @Composable @ReadOnlyComposable get() = LocalAppColors.current
}

@Composable
fun AppTheme(mode: ThemeMode, content: @Composable () -> Unit) {
    val dark = when (mode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val c = if (dark) DarkColors else LightColors
    val scheme = if (dark) {
        darkColorScheme(
            primary = c.text, onPrimary = Color(0xFF1C1917), background = c.bg, onBackground = c.text,
            surface = c.card, onSurface = c.text, surfaceVariant = c.soft, onSurfaceVariant = c.muted,
            outline = c.fieldBorder, error = c.red, surfaceContainer = c.card, surfaceContainerHigh = c.card,
        )
    } else {
        lightColorScheme(
            primary = c.text, onPrimary = Color.White, background = c.bg, onBackground = c.text,
            surface = c.card, onSurface = c.text, surfaceVariant = c.soft, onSurfaceVariant = c.muted,
            outline = c.fieldBorder, error = c.red, surfaceContainer = c.card, surfaceContainerHigh = c.card,
        )
    }
    CompositionLocalProvider(LocalAppColors provides c) {
        MaterialTheme(colorScheme = scheme, typography = DesignTypography, content = content)
    }
}

/** CSS `line-height: normal` (about 1.2 em) and no extra letter spacing, as in the design (f.css); M3 defaults are 24 sp / 0.5 sp. */
private fun TextStyle.css() = copy(lineHeight = 1.2.em, letterSpacing = 0.sp)
private val DesignTypography = Typography().let { t ->
    Typography(
        displayLarge = t.displayLarge.css(), displayMedium = t.displayMedium.css(), displaySmall = t.displaySmall.css(),
        headlineLarge = t.headlineLarge.css(), headlineMedium = t.headlineMedium.css(), headlineSmall = t.headlineSmall.css(),
        titleLarge = t.titleLarge.css(), titleMedium = t.titleMedium.css(), titleSmall = t.titleSmall.css(),
        bodyLarge = t.bodyLarge.css(), bodyMedium = t.bodyMedium.css(), bodySmall = t.bodySmall.css(),
        labelLarge = t.labelLarge.css(), labelMedium = t.labelMedium.css(), labelSmall = t.labelSmall.css(),
    )
}
