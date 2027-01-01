package expo.modules.protectedcore

import java.util.UUID
import org.json.JSONObject

/**
 * What passkeys gave, until the core takes it: once, and two minutes later at most. Times are milliseconds
 * of a clock that nobody sets.
 */
internal class PasskeySecrets {
  private class Kept(val id: String, val secret: PasskeySecret, val until: Long)

  private val kept = ArrayList<Kept>()

  /** The name under which the secret of an answer waits. Null: there is none, or it is not for the chats. */
  fun keep(answer: PasskeyAnswer, isForChats: Boolean, now: Long): String? =
    answer.secret?.takeIf { isForChats }?.let { keep(it, now) }

  /** The name of what is kept. */
  fun keep(secret: PasskeySecret, now: Long): String {
    val id = UUID.randomUUID().toString()
    kept.add(Kept(id, secret, now + MILLIS))
    while (kept.size > MOST) kept.removeAt(0)
    return id
  }

  /** The input of `recovery.hold` with the secret in place of its name. Null for every other call. */
  fun filled(call: String, input: String, now: Long): String? {
    if (call != "recovery.hold") return null
    val given = objectOf(input) ?: return null
    val named = given.optJSONObject("secret") ?: return null
    if (named.optString("type") != "asked") return null
    clean(now)
    val one = kept.find { it.id == named.optString("id") } ?: throw CodeException("passkey_cancelled")
    kept.remove(one)
    val secret = JSONObject()
      .put("type", "prf")
      .put("credential", one.secret.credential)
      .put("output", JSONObject().put("\$b", one.secret.output))
    return given.put("secret", secret).toString()
  }

  fun clean(now: Long) {
    kept.removeAll { it.until < now }
  }

  /** A name that is not known, or not any more, is nothing to do. */
  fun forget(id: String) {
    kept.removeAll { it.id == id }
  }

  fun forget() = kept.clear()

  companion object {
    const val MILLIS = 120_000L

    /** One for a new passkey, and one of a passkey that allows it. */
    private const val MOST = 2
  }
}
