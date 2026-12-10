package com.srivani.booking.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.domain.Checkpoint
import com.srivani.booking.domain.CheckpointState
import com.srivani.booking.ui.Ui

/** Subtitle shown for a checkpoint that has no live detail yet (design r1 copy). */
val CHECKPOINT_HINTS: List<String> = listOf(
    "sheet lock held by this phone",
    "saved session · keep-alive",
    "profile · quota · amount · bank (8 checks)",
    "refresh before release · read slot time",
    "parallel · first success wins",
    "srivaniCurrentDayDarshanBooking",
    "checkout in app · sheet marked booked",
)

/** State name used for the `stateDescription` semantics of an item. */
fun CheckpointState.semanticName(): String = when (this) {
    CheckpointState.Done -> "done"
    CheckpointState.Current -> "current"
    CheckpointState.Todo -> "todo"
    CheckpointState.Failed -> "failed"
    CheckpointState.Skipped -> "skipped"
}

/**
 * Vertical numbered timeline. Item tag `checkpoint-<n>` with `stateDescription` done/current/todo/failed/skipped.
 * Done: green tick + time + detail. Current: amber ring. Todo: grey. Failed: red cross + reason. Skipped: grey, "skipped".
 */
@Composable
fun CheckpointTimeline(checkpoints: List<Checkpoint>, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth().testTag("checkpoint-timeline")) {
        checkpoints.forEachIndexed { i, cp -> CheckpointItem(cp, last = i == checkpoints.lastIndex) }
    }
}

@Composable
private fun CheckpointItem(cp: Checkpoint, last: Boolean) {
    val c = Ui.colors
    val subtitle = when {
        cp.state == CheckpointState.Skipped -> "skipped"
        cp.detail.isNotBlank() -> cp.detail
        else -> CHECKPOINT_HINTS.getOrElse(cp.n - 1) { "" }
    }
    val titleColor = when (cp.state) {
        CheckpointState.Current -> c.amber
        CheckpointState.Todo, CheckpointState.Skipped -> c.hint
        CheckpointState.Failed -> c.red
        else -> c.text
    }
    Row(
        Modifier.fillMaxWidth().height(IntrinsicSize.Min)
            .semantics(mergeDescendants = true) { stateDescription = cp.state.semanticName() }
            .testTag("checkpoint-${cp.n}"),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(Modifier.fillMaxHeight().width(22.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Icon(cp)
            if (!last) {
                Box(
                    Modifier.padding(top = 2.dp).width(2.dp).weight(1f)
                        .background(if (cp.state == CheckpointState.Done) c.okFill else c.border),
                )
            }
        }
        Column(Modifier.weight(1f).padding(top = 2.dp, bottom = 9.dp)) {
            Text(cp.title, color = titleColor, fontSize = 12.5.sp, fontWeight = FontWeight.Bold)
            Text(subtitle, color = c.muted, fontSize = 11.sp)
        }
        if (!cp.time.isNullOrBlank()) {
            Text(cp.time, color = c.hint, fontSize = 10.5.sp, modifier = Modifier.padding(top = 4.dp))
        }
    }
}

@Composable
private fun Icon(cp: Checkpoint) {
    val c = Ui.colors
    val base = Modifier.size(22.dp).clip(CircleShape)
    when (cp.state) {
        CheckpointState.Done -> Box(base.background(c.okFill), Alignment.Center) { Glyph("✓", androidx.compose.ui.graphics.Color.White) }
        CheckpointState.Failed -> Box(base.background(c.redFill), Alignment.Center) { Glyph("✕", androidx.compose.ui.graphics.Color.White) }
        CheckpointState.Current -> Box(
            base.background(c.card).border(BorderStroke(3.dp, c.amberFill), CircleShape), Alignment.Center,
        ) { Glyph(cp.n.toString(), c.amberFill) }
        else -> Box(
            base.background(c.soft).border(BorderStroke(1.dp, c.border), CircleShape), Alignment.Center,
        ) { Glyph(cp.n.toString(), c.hint) }
    }
}

@Composable
private fun Glyph(text: String, color: androidx.compose.ui.graphics.Color) {
    Text(text, color = color, fontSize = 11.sp, fontWeight = FontWeight.Bold)
}
