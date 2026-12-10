package com.srivani.booking.ui.components

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.ui.Ui
import kotlinx.coroutines.delay

fun copyToClipboard(context: Context, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    cm.setPrimaryClip(ClipData.newPlainText("text", text))
}

/** Pill that copies [text] to the clipboard (design `.copy`). Tag: [tag] (default `copy-button`). */
@Composable
fun CopyButton(
    text: String,
    modifier: Modifier = Modifier,
    tag: String = "copy-button",
    copy: (Context, String) -> Unit = ::copyToClipboard,
) {
    val c = Ui.colors
    val context = LocalContext.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1500)
            copied = false
        }
    }
    Text(
        if (copied) "Copied" else "Copy",
        color = c.text, fontSize = 11.sp, fontWeight = FontWeight.Bold,
        modifier = modifier
            .clip(RoundedCornerShape(8.dp))
            .background(c.soft)
            .clickable(role = Role.Button) {
                copy(context, text)
                copied = true
            }
            .testTag(tag)
            .padding(horizontal = 10.dp, vertical = 5.dp),
    )
}
