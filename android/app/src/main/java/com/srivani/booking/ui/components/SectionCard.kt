package com.srivani.booking.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.ui.Ui

/**
 * White rounded card with an icon + title header and a right-hand hint (design `.acc`).
 * Tapping the header collapses it when [collapsible]. Test tags: `section-<tag>` (card),
 * `section-<tag>-header`; the state is exposed as `expanded` / `collapsed`.
 */
@Composable
fun SectionCard(
    title: String,
    tag: String,
    modifier: Modifier = Modifier,
    icon: String? = null,
    hint: String? = null,
    hintColor: Color? = null,
    collapsible: Boolean = true,
    initiallyExpanded: Boolean = true,
    onHeaderClick: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit = {},
) {
    val c = Ui.colors
    var expanded by rememberSaveable(tag) { mutableStateOf(initiallyExpanded) }
    Surface(
        modifier.fillMaxWidth().testTag("section-$tag"),
        shape = RoundedCornerShape(12.dp),
        color = c.card,
        border = BorderStroke(1.dp, c.border),
    ) {
        Column {
            Row(
                Modifier.fillMaxWidth()
                    .clickable(role = Role.Button) {
                        if (onHeaderClick != null) onHeaderClick() else if (collapsible) expanded = !expanded
                    }
                    .semantics { if (collapsible) stateDescription = if (expanded) "expanded" else "collapsed" }
                    .testTag("section-$tag-header")
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(Modifier.weight(1f, fill = false), verticalAlignment = Alignment.CenterVertically) {
                    if (icon != null) Text(icon, fontSize = 12.sp, modifier = Modifier.padding(end = 5.dp))
                    Text(title, color = c.text, fontSize = 12.sp, fontWeight = FontWeight.Bold)
                }
                val arrow = if (collapsible) (if (expanded) " ▴" else " ▾") else ""
                if (hint != null || arrow.isNotEmpty()) {
                    Text(
                        (hint ?: "") + arrow,
                        color = hintColor ?: c.hint, fontSize = 12.sp, fontWeight = FontWeight.Medium,
                        modifier = Modifier.padding(start = 8.dp),
                    )
                }
            }
            if (!collapsible || expanded) {
                Column(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 10.dp), content = content)
            }
        }
    }
}
