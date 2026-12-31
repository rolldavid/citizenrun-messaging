package expo.modules.protectedcore

import org.json.JSONException
import org.json.JSONObject

/** What the system is asked for: the request of WebAuthn, whose extensions are ours alone. */
internal object PasskeyRequest {
  /** `protected-chat recovery v1`, the same on every system. */
  private const val SALT = "cHJvdGVjdGVkLWNoYXQgcmVjb3ZlcnkgdjE"

  /** The face, the finger or the code of the phone, whatever the request says. */
  private const val VERIFICATION = "userVerification"
  private const val REQUIRED = "required"
  private const val SELECTION = "authenticatorSelection"

  fun asking(options: String): String =
    whole(options) { it.isThere("rpId") }.put(VERIFICATION, REQUIRED).toString()

  fun making(options: String): String {
    val given = whole(options) { given ->
      val user = given.optJSONObject("user")
      given.optJSONObject("rp")?.isThere("id") == true &&
        user?.isThere("id") == true &&
        user.isThere("name")
    }
    val chosen = given.optJSONObject(SELECTION) ?: JSONObject()
    return given.put(SELECTION, chosen.put(VERIFICATION, REQUIRED)).toString()
  }

  private fun whole(options: String, isWhole: (JSONObject) -> Boolean): JSONObject {
    val given = objectOf(options)
    if (given == null || !given.isThere("challenge") || !isWhole(given)) {
      throw CodeException("malformed")
    }
    val salt = JSONObject().put("eval", JSONObject().put("first", SALT))
    return given.put("extensions", JSONObject().put("prf", salt))
  }
}

/** A text that is not empty. */
internal fun JSONObject.isThere(name: String) = (opt(name) as? String).orEmpty().isNotEmpty()

internal fun objectOf(text: String): JSONObject? =
  try {
    JSONObject(text)
  } catch (_: JSONException) {
    null
  }
