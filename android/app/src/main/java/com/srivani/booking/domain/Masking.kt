package com.srivani.booking.domain

/** Same as the engine's `mask_id`: everything hidden but the last 4 characters (all hidden when 4 or fewer). */
fun maskId(number: String): String =
    if (number.length <= 4) "*".repeat(number.length) else "*".repeat(number.length - 4) + number.takeLast(4)

/** Same as the dashboard's `maskUpi`: hide the part before the last "@"; a value without "@" is hidden entirely. */
fun maskUpi(value: String): String {
    if (value.isEmpty()) return value
    val at = value.lastIndexOf('@')
    return if (at == -1) "*".repeat(value.length) else "*".repeat(at) + value.substring(at)
}
