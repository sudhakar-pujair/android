package com.srivani.booking.ui

import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.srivani.booking.domain.maskId
import com.srivani.booking.domain.maskUpi
import com.srivani.booking.ui.components.CopyButton
import com.srivani.booking.ui.components.KeyValueRow
import com.srivani.booking.ui.components.ScreenFrame
import com.srivani.booking.ui.components.ScreenHeader
import com.srivani.booking.ui.components.SectionCard
import com.srivani.booking.ui.components.Tone
import com.srivani.booking.ui.components.UNAVAILABLE
import com.srivani.booking.ui.components.cardMargin
import com.srivani.booking.ui.components.clickableNoRipple

/** The pilgrims of the selected sheet tab (masked unless Show Aadhaar). The full Pilgrims page follows in a later step. */
@Composable
fun PilgrimsScreen(form: RunFormState, actions: RunActions, modifier: Modifier = Modifier) {
    val c = Ui.colors
    ScreenFrame(modifier) {
        ScreenHeader("Pilgrims", hint = form.tab.ifEmpty { UNAVAILABLE })
        SectionCard("Pilgrims (${form.pilgrims.size})", "pilgrim-list", Modifier.cardMargin(), icon = "🧑‍🤝‍🧑", collapsible = false) {
            when (val p = form.preview) {
                PreviewState.Loading -> Text("Loading pilgrims...", color = c.muted, fontSize = 12.sp)
                is PreviewState.Error -> Text(p.message, color = c.red, fontSize = 12.sp)
                PreviewState.Idle -> {}
            }
            for ((i, p) in form.pilgrims.withIndex()) {
                val id = if (form.showAadhaar) p.idProofNumber else maskId(p.idProofNumber)
                KeyValueRow(p.name, "${p.age} · ${p.gender} · ${p.idProofType} $id", tag = "pilgrim-$i")
            }
            Text(
                "Reload sheet", color = c.text, fontSize = 12.sp,
                modifier = Modifier.padding(top = 8.dp).clickableNoRipple(actions.onRefreshPreview),
            )
        }
        SectionCard("Payment", "pilgrim-payment", Modifier.cardMargin(), icon = "💳", collapsible = false) {
            val upi = form.upi
            KeyValueRow("UPI", if (upi == null) UNAVAILABLE else if (form.showUpi) upi else maskUpi(upi), tone = if (upi == null) Tone.Muted else Tone.Normal, tag = "pilgrims-upi")
            if (upi != null) CopyButton(upi, Modifier.padding(top = 6.dp), tag = "copy-pilgrims-upi")
        }
    }
}
