package expo.modules.protectedcore

/** The functions of the library. Text is UTF-8 in byte arrays. */
internal object Native {
  init {
    System.loadLibrary("protected_core_phone")
  }

  /** Puts the device into `device[0]`. */
  @JvmStatic external fun open(input: ByteArray, key: ByteArray, device: LongArray): ByteArray

  @JvmStatic external fun call(device: Long, name: ByteArray, input: ByteArray): ByteArray

  @JvmStatic external fun close(device: Long)
}

/** Carries one of the codes of the interface and nothing else. */
internal class CodeException(val code: String) : Exception(code)

/** The core of one device. It is used by one thread after the other. */
internal class Device(input: String, key: ByteArray) {
  val id: String
  private var core: Long

  init {
    val device = LongArray(1)
    id = read(Native.open(input.toByteArray(), key, device))
    core = device[0]
  }

  @Synchronized
  fun call(name: String, input: String): String {
    if (core == 0L) throw CodeException("internal")
    return read(Native.call(core, name.toByteArray(), input.toByteArray()))
  }

  @Synchronized
  fun close() {
    Native.close(core)
    core = 0L
  }

  private fun read(given: ByteArray): String {
    val text = String(given, 1, given.size - 1, Charsets.UTF_8)
    if (given[0] != 0.toByte()) throw CodeException(text)
    return text
  }
}
