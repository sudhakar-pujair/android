package com.srivani.booking.ui.components

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.ui.Ui

/** Value colour variants of a [KeyValueRow] (design `.ok .am .rd .mu`). */
enum class Tone { Normal, Ok, Amber, Red, Muted }

/** Text shown for any value the app cannot obtain. Never replaced by a guess. */
const val UNAVAILABLE = "unavailable"

@Composable
fun toneColor(tone: Tone): Color {
    val c = Ui.colors
    return when (tone) {
        Tone.Normal -> c.text
        Tone.Ok -> c.ok
        Tone.Amber -> c.amber
        Tone.Red -> c.red
        Tone.Muted -> c.hint
    }
}

/** Label left, value right, dashed line above (design `.row`). Tag: `row-<tag>`; value node: `row-<tag>-value`. */
@Composable
fun KeyValueRow(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
    tone: Tone = Tone.Normal,
    tag: String? = null,
) {
    KeyValueRow(label, modifier, tag) {
        Text(
            value,
            color = toneColor(tone),
            fontSize = 12.sp,
            fontWeight = if (tone == Tone.Normal || tone == Tone.Muted) FontWeight.Normal else FontWeight.SemiBold,
            textAlign = TextAlign.End,
            modifier = if (tag != null) Modifier.testTag("row-$tag-value") else Modifier,
        )
    }
}

/** Same row with arbitrary content (a picker, a toggle, an input) on the right. */
@Composable
fun KeyValueRow(
    label: String,
    modifier: Modifier = Modifier,
    tag: String? = null,
    right: @Composable () -> Unit,
) {
    val c = Ui.colors
    val line = c.soft
    Row(
        modifier.fillMaxWidth()
            .drawBehind {
                drawLine(
                    line, Offset(0f, 0f), Offset(size.width, 0f), strokeWidth = 1.dp.toPx(),
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx())),
                )
            }
            .then(if (tag != null) Modifier.testTag("row-$tag") else Modifier)
            .padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = c.muted, fontSize = 12.sp, modifier = Modifier.weight(1f, fill = false))
        Row(Modifier.padding(start = 8.dp), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
            right()
        }
    }
}
