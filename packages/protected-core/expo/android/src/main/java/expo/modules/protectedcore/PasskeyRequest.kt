package expo.modules.protectedcore

import org.json.JSONException
import org.json.JSONObject

/** What the system is asked for: the request of WebAuthn, whose extensions are ours alone. */
internal object PasskeyRequest {
  /** `protected-chat recovery v1`, the same on every system. */
  private const val SALT = "cHJvdGVjdGVkLWNoYXQgcmVjb3ZlcnkgdjE"

  fun asking(options: String): String = whole(options) { it.isThere("rpId") }

  fun making(options: String): String = whole(options) { given ->
    val user = given.optJSONObject("user")
    given.optJSONObject("rp")?.isThere("id") == true &&
      user?.isThere("id") == true &&
      user.isThere("name")
  }

  private fun whole(options: String, isWhole: (JSONObject) -> Boolean): String {
    val given = objectOf(options)
    if (given == null || !given.isThere("challenge") || !isWhole(given)) {
      throw CodeException("malformed")
    }
    val salt = JSONObject().put("eval", JSONObject().put("first", SALT))
    return given.put("extensions", JSONObject().put("prf", salt)).toString()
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
