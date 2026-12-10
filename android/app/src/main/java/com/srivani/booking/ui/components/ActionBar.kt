package com.srivani.booking.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.ui.Ui

/**
 * The dark rounded bottom bar (design `.cta`): bold [label] left, [trailing] right (amber by default).
 * The whole bar is the button. Tag: `action-bar`.
 */
@Composable
fun ActionBar(
    label: String,
    modifier: Modifier = Modifier,
    trailing: String? = null,
    trailingColor: Color? = null,
    background: Color? = null,
    enabled: Boolean = true,
    onClick: () -> Unit = {},
) {
    val c = Ui.colors
    Row(
        modifier.fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(background ?: c.bar)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .testTag("action-bar")
            .padding(14.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = c.barText, fontSize = 12.sp, fontWeight = FontWeight.Bold)
        if (trailing != null) {
            Text(trailing, color = trailingColor ?: c.barAccent, fontSize = 12.sp, fontWeight = FontWeight.Bold)
        }
    }
}
