package expo.modules.protectedcore

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** What a call with a passkey turns into, without a system that asks for one. */
class PasskeyRequestTest {
  private val options =
    """{"challenge":"-_8","rpId":"example.org","extensions":{"prf":{"eval":{"first":"AA"}}}}"""
  private val output = "_".repeat(42) + "8"

  private fun input(options: String, type: String = "ask") = JSONObject()
    .put("secret", JSONObject().put("type", type).put("options", options))
    .put("sealed", JSONObject().put("\$b", "AQID"))
    .put("now", 1_800_000_000)
    .toString()

  private fun answer(id: String, output: String?) = JSONObject()
    .put("id", id)
    .put(
      "clientExtensionResults",
      if (output == null) {
        JSONObject()
      } else {
        JSONObject().put("prf", JSONObject().put("results", JSONObject().put("first", output)))
      },
    )
    .toString()

  /** Two of them are compared by what they hold: Android's own class has no comparison. */
  private fun all(of: JSONObject): Map<String, Any> = of.keys().asSequence().associateWith { key ->
    val value = of.get(key)
    if (value is JSONObject) all(value) else value
  }

  private fun codeOf(work: () -> Unit) = assertThrows(CodeException::class.java) { work() }.code

  @Test
  fun asksWithTheOneInput() {
    val asked = JSONObject(PasskeyRequest.of("recovery.check", input(options))!!.options)
    assertEquals("-_8", asked.getString("challenge"))
    val salt = asked.getJSONObject("extensions").getJSONObject("prf").getJSONObject("eval")
    assertEquals(setOf("first"), salt.keys().asSequence().toSet())
    val bytes = java.util.Base64.getUrlDecoder().decode(salt.getString("first"))
    assertEquals("protected-chat recovery v1", String(bytes))
  }

  @Test
  fun putsTheSecretInPlaceOfTheQuestion() {
    val asked = PasskeyRequest.of("recovery.check", input(options))!!
    val wanted = JSONObject(input(options)).put(
      "secret",
      JSONObject().put("type", "prf").put("credential", "__4")
        .put("output", JSONObject().put("\$b", output)),
    )
    for (id in listOf("__4", "__4=")) {
      val filled = asked.filled(answer(id, "$output="))
      assertEquals(all(wanted), all(JSONObject(filled)))
      assertTrue(filled.contains("1800000000"))
    }
  }

  @Test
  fun saysThatThisPhoneCannot() {
    val asked = PasskeyRequest.of("recovery.create", input(options))!!
    val answers =
      listOf("", "{}", answer("__4", null), answer("", output), answer("__4", "AAAA"), answer("_", ""))
    for (given in answers) {
      assertEquals("passkey_unsupported", codeOf { asked.filled(given) })
    }
  }

  @Test
  fun leavesEveryOtherCallAsItIs() {
    assertNull(PasskeyRequest.of("begin", input(options)))
    assertNull(PasskeyRequest.of("recovery.check", input("", "prf")))
    assertNull(PasskeyRequest.of("recovery.check", "{"))
    assertNull(PasskeyRequest.of("recovery.check", JSONArray().toString()))
  }

  @Test
  fun refusesAQuestionWithoutItsParts() {
    val wrong = listOf(
      "", "[]", "{}", """{"challenge":"","rpId":"example.org"}""", """{"challenge":"AQ"}""",
    )
    for (options in wrong) {
      assertEquals("malformed", codeOf { PasskeyRequest.of("recovery.create", input(options)) })
    }
  }
}
