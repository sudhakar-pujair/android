package com.srivani.booking.domain

data class PilgrimCheck(val label: String, val ok: Boolean, val detail: String)

/** Engine default when the config sets no `donation_per_person`. */
const val DEFAULT_DONATION_PER_PERSON = 10_000

/**
 * The three checks on the Pilgrims page, mirroring the engine's validation
 * (age 1..120, 12-digit ID numbers, donation covers persons at [donationPerPerson] each).
 * [donationInr] null = no donation configured, then the persons check is based on the default per-person rate alone
 * and reports "unavailable".
 */
fun pilgrimChecks(
    pilgrims: List<Pilgrim>,
    donationInr: Int? = null,
    donationPerPerson: Int = DEFAULT_DONATION_PER_PERSON,
): List<PilgrimCheck> {
    val agesOk = pilgrims.isNotEmpty() && pilgrims.all { it.age in 1..120 }
    val idsOk = pilgrims.isNotEmpty() && pilgrims.all { p -> p.idProofNumber.length == 12 && p.idProofNumber.all { it in '0'..'9' } }
    val persons = pilgrims.size
    val persons3 = if (donationInr == null || donationPerPerson <= 0) {
        PilgrimCheck("Persons vs donation", false, "unavailable")
    } else {
        val allowed = donationInr / donationPerPerson
        PilgrimCheck("Persons vs donation", persons in 1..allowed, "$persons ≤ $allowed")
    }
    return listOf(
        PilgrimCheck("Ages", agesOk, if (agesOk) "all valid" else "check ages"),
        PilgrimCheck("ID numbers", idsOk, if (idsOk) "12 digits" else "must be 12 digits"),
        persons3,
    )
}
