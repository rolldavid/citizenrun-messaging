package expo.modules.protectedcore

import org.json.JSONArray
import org.json.JSONObject

/** What a passkey gave for the chats. It goes to the core and to nobody else. */
internal class PasskeySecret(val credential: String, val output: String)

/**
 * What a passkey said, taken from the answer of the system field by field. What JavaScript gets is made of
 * the fields named here and of nothing else, so the secret has no way into it.
 */
internal class PasskeyAnswer private constructor(
  /** The answer of WebAuthn, for signing in. */
  private val words: JSONObject,
  val secret: PasskeySecret?,
  /** Whether the system says that this passkey can give one. Null: it was not made just now. */
  private val canGiveSecret: Boolean?,
) {
  /** For JavaScript. `held`: the name under which the secret waits, null when there is none. */
  fun text(held: String?): String {
    val name = held?.let { JSONObject().put("type", "asked").put("id", it) }
    val given = JSONObject().put("answer", words.toString()).put("secret", name ?: JSONObject.NULL)
    if (canGiveSecret != null) given.put("canGiveSecret", canGiveSecret)
    return given.toString()
  }

  companion object {
    private val BYTES = Regex("[A-Za-z0-9_-]+=*")

    /** 32 bytes. Some systems pad them. */
    private val OUTPUT = Regex("[A-Za-z0-9_-]{43}=?")
    private val LETTERS = (('A'..'Z') + ('a'..'z') + ('0'..'9') + '-' + '_').joinToString("")
    private val WORD = Regex("[a-z-]{1,32}")
    private val ATTACHMENTS = setOf("platform", "cross-platform")

    fun asked(json: String): PasskeyAnswer {
      val (given, response) = parts(json)
      val said = JSONObject()
        .put("clientDataJSON", response.bytes("clientDataJSON"))
        .put("authenticatorData", response.bytes("authenticatorData"))
        .put("signature", response.bytes("signature"))
      if (response.isThere("userHandle")) said.put("userHandle", response.bytes("userHandle"))
      val secret = secretOf(given)
      return PasskeyAnswer(words(given, said, secret), secret, null)
    }

    fun made(json: String): PasskeyAnswer {
      val (given, response) = parts(json)
      val said = JSONObject()
        .put("clientDataJSON", response.bytes("clientDataJSON"))
        .put("attestationObject", response.bytes("attestationObject"))
      val transports = response.optJSONArray("transports")
      if (transports != null) {
        val named = (0 until transports.length()).map { transports.opt(it) }
        said.put("transports", JSONArray(named.filter { it is String && WORD.matches(it) }))
      }
      val secret = secretOf(given)
      val words = words(given, said, secret)
      return PasskeyAnswer(words, secret, secret != null || prf(given)?.opt("enabled") == true)
    }

    private fun parts(json: String): Pair<JSONObject, JSONObject> {
      val given = objectOf(json)
      val response = given?.optJSONObject("response")
      if (given == null || response == null) throw CodeException("passkey_unsupported")
      return given to response
    }

    private fun words(given: JSONObject, response: JSONObject, secret: PasskeySecret?): JSONObject {
      val id = given.bytes("id")
      // No passkey puts the secret there by the rules, and here alone can it be seen.
      val fields = response.keys().asSequence().map { response.get(it) }.filterIsInstance<String>()
      if (secret != null && (fields + id).any { it.holds(secret.output) }) {
        throw CodeException("passkey_unsupported")
      }
      val words = JSONObject().put("id", id).put("rawId", id).put("type", "public-key")
      val attachment = given.optString("authenticatorAttachment")
      if (attachment in ATTACHMENTS) words.put("authenticatorAttachment", attachment)
      return words.put("response", response).put("clientExtensionResults", JSONObject())
    }

    private fun prf(given: JSONObject): JSONObject? =
      given.optJSONObject("clientExtensionResults")?.optJSONObject("prf")

    private fun secretOf(given: JSONObject): PasskeySecret? {
      val output = prf(given)?.optJSONObject("results")?.optString("first").orEmpty()
      if (!OUTPUT.matches(output)) return null
      return PasskeySecret(given.bytes("id"), output.trimEnd('='))
    }

    /** Whether the bytes of the one stand somewhere among those of the other. */
    private fun String.holds(other: String) = latin(this).contains(latin(other))

    /** What a text in base64url stands for, one letter for each byte. */
    private fun latin(text: String): String {
      val whole = StringBuilder(text.length)
      var bits = 0
      var count = 0
      for (letter in text) {
        bits = (bits shl 6 or LETTERS.indexOf(letter)) and 0xFFFF
        count += 6
        if (count < 8) continue
        count -= 8
        whole.append((bits shr count and 0xFF).toChar())
      }
      return whole.toString()
    }

    private fun JSONObject.bytes(name: String): String {
      val text = (opt(name) as? String).orEmpty()
      if (!BYTES.matches(text)) throw CodeException("passkey_unsupported")
      return text.trimEnd('=')
    }
  }
}
