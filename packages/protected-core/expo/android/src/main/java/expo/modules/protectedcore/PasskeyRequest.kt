package expo.modules.protectedcore

import org.json.JSONException
import org.json.JSONObject

/** A call that wants the secret of a passkey: what the system is asked, and where its answer goes. */
internal class PasskeyRequest private constructor(
  private val input: JSONObject,
  /** The request of WebAuthn, with the input the passkey gives its secret for. */
  val options: String,
) {
  /** The input of the call with the secret in place of the question. `answer` is that of the system. */
  fun filled(answer: String): String {
    val given = objectOf(answer)
    val credential = given?.optString("id").orEmpty()
    val output = given?.optJSONObject("clientExtensionResults")
      ?.optJSONObject("prf")
      ?.optJSONObject("results")
      ?.optString("first").orEmpty()
    if (!ID.matches(credential) || !OUTPUT.matches(output)) {
      throw CodeException("passkey_unsupported")
    }
    val secret = JSONObject()
      .put("type", "prf")
      .put("credential", credential.trimEnd('='))
      .put("output", JSONObject().put("\$b", output.trimEnd('=')))
    return input.put("secret", secret).toString()
  }

  companion object {
    /** `protected-chat recovery v1`, the same on every system. */
    private const val SALT = "cHJvdGVjdGVkLWNoYXQgcmVjb3ZlcnkgdjE"
    private val CALLS = setOf("recovery.create", "recovery.check", "recovery.restore")
    private val ID = Regex("[A-Za-z0-9_-]+=*")

    /** 32 bytes. Some systems pad them. */
    private val OUTPUT = Regex("[A-Za-z0-9_-]{43}=?")

    /** Null for every call that brings what it needs. */
    fun of(call: String, input: String): PasskeyRequest? {
      if (call !in CALLS) return null
      val given = objectOf(input) ?: return null
      val secret = given.optJSONObject("secret") ?: return null
      if (secret.optString("type") != "ask") return null
      val options = objectOf(secret.optString("options"))
      if (options == null || options.isEmpty("challenge") || options.isEmpty("rpId")) {
        throw CodeException("malformed")
      }
      val salt = JSONObject().put("eval", JSONObject().put("first", SALT))
      options.put("extensions", JSONObject().put("prf", salt))
      return PasskeyRequest(given, options.toString())
    }

    private fun JSONObject.isEmpty(name: String) = optString(name).isEmpty()

    private fun objectOf(text: String): JSONObject? =
      try {
        JSONObject(text)
      } catch (_: JSONException) {
        null
      }
  }
}
