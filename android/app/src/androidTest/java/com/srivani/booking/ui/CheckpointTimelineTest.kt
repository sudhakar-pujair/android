package com.srivani.booking.ui

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import com.srivani.booking.data.ThemeMode
import com.srivani.booking.domain.Checkpoint
import com.srivani.booking.domain.CheckpointState
import com.srivani.booking.ui.components.CheckpointTimeline
import org.junit.Rule
import org.junit.Test

class CheckpointTimelineTest {
    @get:Rule
    val rule = createComposeRule()

    private fun state(n: Int, expected: String) =
        rule.onNodeWithTag("checkpoint-$n").assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, expected))

    @Test
    fun rendersEveryStateWithItsTimeAndDetail() {
        val items = listOf(
            Checkpoint(1, "Reserve username", CheckpointState.Done, "00:41", "lock held"),
            Checkpoint(2, "TTD login", CheckpointState.Current, null, ""),
            Checkpoint(3, "Prepare", CheckpointState.Todo),
            Checkpoint(4, "Countdown & quota refresh", CheckpointState.Failed, "09:01:00", "stopped by user"),
            Checkpoint(5, "Get nonce (/dms/continue)", CheckpointState.Skipped),
        )
        rule.setContent { AppTheme(ThemeMode.DARK) { CheckpointTimeline(items) } }
        state(1, "done")
        state(2, "current")
        state(3, "todo")
        state(4, "failed")
        state(5, "skipped")
        rule.onNodeWithText("00:41").assertExists()
        rule.onNodeWithText("lock held").assertExists()
        rule.onNodeWithText("stopped by user").assertExists()
        rule.onNodeWithText("skipped").assertExists()
    }
}
