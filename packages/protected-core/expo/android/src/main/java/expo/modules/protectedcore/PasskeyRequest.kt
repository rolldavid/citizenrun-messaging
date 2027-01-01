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
  private const val EXTENSIONS = "extensions"

  /** `isForChats`: the passkey is asked for its secret. An ordinary sign-in makes none. */
  fun asking(options: String, isForChats: Boolean): String {
    val given = whole(options) { it.isThere("rpId") }.put(VERIFICATION, REQUIRED)
    return given.put(EXTENSIONS, if (isForChats) salted() else JSONObject()).toString()
  }

  /** Without `isForChats` it only says whether it could give one. */
  fun making(options: String, isForChats: Boolean): String {
    val given = whole(options) { given ->
      val user = given.optJSONObject("user")
      given.optJSONObject("rp")?.isThere("id") == true &&
        user?.isThere("id") == true &&
        user.isThere("name")
    }
    val chosen = given.optJSONObject(SELECTION) ?: JSONObject()
    given.put(SELECTION, chosen.put(VERIFICATION, REQUIRED))
    return given.put(EXTENSIONS, if (isForChats) salted() else prf(JSONObject())).toString()
  }

  private fun whole(options: String, isWhole: (JSONObject) -> Boolean): JSONObject {
    val given = objectOf(options)
    if (given == null || !given.isThere("challenge") || !isWhole(given)) {
      throw CodeException("malformed")
    }
    return given
  }

  private fun salted() = prf(JSONObject().put("eval", JSONObject().put("first", SALT)))
  private fun prf(input: JSONObject) = JSONObject().put("prf", input)
}

/** A text that is not empty. */
internal fun JSONObject.isThere(name: String) = (opt(name) as? String).orEmpty().isNotEmpty()

internal fun objectOf(text: String): JSONObject? =
  try {
    JSONObject(text)
  } catch (_: JSONException) {
    null
  }
