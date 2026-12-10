package com.srivani.booking.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.ui.Ui

/**
 * Page background, a scrolling column and an optional bottom bar floating above the nav bar.
 * The content scrolls under no bar: it gets bottom padding the height of the bar.
 */
@Composable
fun ScreenFrame(
    modifier: Modifier = Modifier,
    bar: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = Ui.colors
    Box(modifier.fillMaxSize().background(c.bg)) {
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                .padding(top = 8.dp, bottom = if (bar != null) 84.dp else 16.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
            content = content,
        )
        if (bar != null) {
            Box(Modifier.align(Alignment.BottomCenter).padding(horizontal = 10.dp, vertical = 8.dp)) { bar() }
        }
    }
}

/** Title left, small hint right (design `.hd`). */
@Composable
fun ScreenHeader(title: String, modifier: Modifier = Modifier, hint: String? = null, hintColor: Color? = null, trailing: (@Composable () -> Unit)? = null) {
    val c = Ui.colors
    Row(
        modifier.fillMaxWidth().padding(horizontal = 14.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.Bottom,
    ) {
        Text(title, color = c.text, fontSize = 18.sp, fontWeight = FontWeight.Bold, modifier = Modifier.testTag("screen-title"))
        if (trailing != null) trailing()
        else if (hint != null) Text(hint, color = hintColor ?: c.muted, fontSize = 11.sp)
    }
}

/** Horizontal margin of the cards, as in the design (10 dp). */
fun Modifier.cardMargin(): Modifier = this.padding(horizontal = 10.dp)

/** Click with the default semantics of a button. */
fun Modifier.clickableNoRipple(onClick: () -> Unit): Modifier =
    this.clickable(role = androidx.compose.ui.semantics.Role.Button, onClick = onClick)
