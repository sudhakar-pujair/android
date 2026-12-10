package com.srivani.booking.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.ui.Ui

/** Bordered select (design `.sel`) with a dropdown. Tag: `picker-<tag>`; options are plain text nodes. */
@Composable
fun SelectBox(
    value: String,
    options: List<String>,
    onPick: (String) -> Unit,
    tag: String,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    emptyText: String = "none",
    onOpen: () -> Unit = {},
) {
    val c = Ui.colors
    var open by remember { mutableStateOf(false) }
    Box(modifier) {
        Row(
            Modifier
                .widthIn(min = 90.dp, max = 190.dp)
                .clip(RoundedCornerShape(8.dp))
                .border(BorderStroke(1.dp, c.fieldBorder), RoundedCornerShape(8.dp))
                .clickable(enabled = enabled, role = Role.DropdownList) { open = true; onOpen() }
                .testTag("picker-$tag")
                .padding(horizontal = 9.dp, vertical = 5.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                value, color = if (enabled) c.text else c.hint, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false),
            )
            Text("▾", color = c.hint, fontSize = 12.sp)
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            if (options.isEmpty()) {
                DropdownMenuItem(text = { Text(emptyText) }, onClick = { open = false }, enabled = false)
            }
            for (o in options) {
                DropdownMenuItem(text = { Text(o) }, onClick = { open = false; onPick(o) })
            }
        }
    }
}

/** Bordered text input (design `.inp`), right aligned. Tag: `field-<tag>`. */
@Composable
fun FieldBox(
    value: String,
    onChange: (String) -> Unit,
    tag: String,
    modifier: Modifier = Modifier.widthIn(min = 110.dp),
    enabled: Boolean = true,
    number: Boolean = false,
    singleLine: Boolean = true,
    minLines: Int = 1,
    placeholder: String = "",
) {
    val c = Ui.colors
    BasicTextField(
        value = value,
        onValueChange = onChange,
        enabled = enabled,
        singleLine = singleLine,
        minLines = minLines,
        textStyle = TextStyle(color = c.text, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.End),
        cursorBrush = SolidColor(c.text),
        keyboardOptions = if (number) KeyboardOptions(keyboardType = KeyboardType.Number) else KeyboardOptions.Default,
        modifier = modifier.testTag("field-$tag"),
        decorationBox = { inner ->
            Box(
                Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .border(BorderStroke(1.dp, c.fieldBorder), RoundedCornerShape(8.dp))
                    .padding(horizontal = 9.dp, vertical = 5.dp),
                contentAlignment = Alignment.CenterEnd,
            ) {
                if (value.isEmpty() && placeholder.isNotEmpty()) {
                    Text(placeholder, color = c.hint, fontSize = 12.sp, textAlign = TextAlign.End)
                }
                inner()
            }
        },
    )
}

/** The design's pill toggle (`.tg`). Tag: `toggle-<tag>`; exposes toggleable semantics. */
@Composable
fun PillToggle(checked: Boolean, onChange: (Boolean) -> Unit, tag: String, modifier: Modifier = Modifier, enabled: Boolean = true) {
    val c = Ui.colors
    Box(
        modifier
            .size(width = 34.dp, height = 20.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(if (checked) c.chipOn else c.fieldBorder)
            .toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = onChange)
            .testTag("toggle-$tag"),
    ) {
        Box(
            Modifier
                .align(if (checked) Alignment.CenterEnd else Alignment.CenterStart)
                .padding(2.dp)
                .size(16.dp)
                .clip(CircleShape)
                .background(if (checked) c.chipOnText else androidx.compose.ui.graphics.Color.White),
        )
    }
}
