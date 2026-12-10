package com.srivani.booking.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.horizontalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.domain.maskId
import com.srivani.booking.domain.maskUpi
import com.srivani.booking.domain.pilgrimChecks
import com.srivani.booking.ui.components.Chip
import com.srivani.booking.ui.components.CopyButton
import com.srivani.booking.ui.components.KeyValueRow
import com.srivani.booking.ui.components.ScreenFrame
import com.srivani.booking.ui.components.ScreenHeader
import com.srivani.booking.ui.components.SectionCard
import com.srivani.booking.ui.components.Tone
import com.srivani.booking.ui.components.UNAVAILABLE
import com.srivani.booking.ui.components.cardMargin
import com.srivani.booking.ui.components.clickableNoRipple

/** The pilgrims of the selected sheet tab (Aadhaar masked unless Show Aadhaar), payment and checks. */
@Composable
fun PilgrimsScreen(form: RunFormState, actions: RunActions, modifier: Modifier = Modifier) {
    val c = Ui.colors
    ScreenFrame(modifier) {
        ScreenHeader("Pilgrims", hint = "sheet tab ${form.tab.ifEmpty { UNAVAILABLE }}")
        Row(Modifier.padding(horizontal = 12.dp).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (t in form.tabs) Chip(t, t == form.tab, { actions.onTab(t) })
        }
        val n = form.pilgrims.size
        SectionCard(
            "$n pilgrims · $n tickets", "pilgrim-list", Modifier.cardMargin(), icon = "🧑🤝🧑",
            hint = if (form.showAadhaar) "Aadhaar shown" else "Aadhaar hidden", collapsible = false,
        ) {
            when (val p = form.preview) {
                PreviewState.Loading -> Text("Loading pilgrims...", color = c.muted, fontSize = 12.sp)
                is PreviewState.Error -> Text(p.message, color = c.red, fontSize = 12.sp, modifier = Modifier.testTag("pilgrims-error"))
                PreviewState.Idle -> if (n == 0) Text("No pilgrims on this tab", color = c.muted, fontSize = 12.sp)
            }
            for ((i, p) in form.pilgrims.withIndex()) {
                val id = if (form.showAadhaar) p.idProofNumber else maskId(p.idProofNumber)
                KeyValueRow("${i + 1}. ${p.name}", "${p.age} · ${p.gender} · ${p.idProofType} $id", tag = "pilgrim-$i")
            }
        }
        SectionCard("Payment", "pilgrim-payment", Modifier.cardMargin(), icon = "💳", collapsible = false) {
            val upi = form.upi
            KeyValueRow("UPI VPA", if (upi == null) UNAVAILABLE else if (form.showUpi) upi else maskUpi(upi), tone = if (upi == null) Tone.Muted else Tone.Normal, tag = "pilgrims-upi")
            if (upi != null) CopyButton(upi, Modifier.padding(top = 6.dp), tag = "copy-pilgrims-upi")
            KeyValueRow("Total", UNAVAILABLE, tone = Tone.Muted, tag = "pilgrims-total")
        }
        SectionCard("Checks", "pilgrim-checks", Modifier.cardMargin(), icon = "ℹ", collapsible = false) {
            for ((i, chk) in pilgrimChecks(form.pilgrims).withIndex()) {
                val tone = if (chk.detail == UNAVAILABLE) Tone.Muted else if (chk.ok) Tone.Ok else Tone.Red
                KeyValueRow(chk.label, chk.detail, tone = tone, tag = "check-$i")
            }
        }
        Row(Modifier.cardMargin().fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("↻ Reload sheet", color = c.text, fontSize = 12.sp, modifier = Modifier.clickableNoRipple(actions.onRefreshPreview).testTag("reload-sheet").padding(6.dp))
            Text(
                if (form.showAadhaar) "Hide Aadhaar" else "Show Aadhaar", color = c.text, fontSize = 12.sp,
                modifier = Modifier.clickableNoRipple { actions.onShowAadhaar(!form.showAadhaar) }.testTag("show-aadhaar").padding(6.dp),
            )
        }
    }
}
