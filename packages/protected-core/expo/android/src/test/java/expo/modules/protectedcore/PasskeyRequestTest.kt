package expo.modules.protectedcore

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the system is asked, what its answer turns into, and where the secret goes, without a system. */
class PasskeyRequestTest {
  private val asking =
    """{"challenge":"-_8","rpId":"example.org","extensions":{"prf":{"eval":{"first":"AA"}}}}"""
  private val making =
    """{"challenge":"-_8","rp":{"id":"example.org","name":"Example"},"user":{"id":"AQI","name":"ann"},""" +
      """"excludeCredentials":[{"type":"public-key","id":"Aw"}],"extensions":{"credProps":true}}"""
  private val output = "_".repeat(42) + "8"

  /** As the system says it, with much that nobody asked for. */
  private fun answer(response: String, results: String) = """{
    "id":"__4=","rawId":"$output","type":"$output","authenticatorAttachment":"platform",
    "response":{$response,"secret":"$output"},"prf":"$output",
    "clientExtensionResults":{"prf":{"enabled":true,"results":$results},"other":"$output"}}"""
  private val asked =
    """"clientDataJSON":"AQ","authenticatorData":"Ag==","signature":"Aw","userHandle":"BA""""
  private val made = """"clientDataJSON":"AQ","attestationObject":"BQ","publicKey":"$output",
    "transports":["internal","hybrid","$output",{"a":"$output"}]"""
  private val given = """{"first":"$output=","second":"$output"}"""

  /** Two of them are compared by what they hold: Android's own class has no comparison. */
  private fun all(of: JSONObject): Map<String, Any> = of.keys().asSequence().associateWith { key ->
    val value = of.get(key)
    if (value is JSONObject) all(value) else value.toString()
  }

  private fun codeOf(work: () -> Unit) = assertThrows(CodeException::class.java) { work() }.code

  @Test
  fun asksWithTheOneInput() {
    for (options in listOf(PasskeyRequest.asking(asking), PasskeyRequest.making(making))) {
      val whole = JSONObject(options)
      assertEquals("-_8", whole.getString("challenge"))
      val extensions = whole.getJSONObject("extensions")
      assertEquals(setOf("prf"), extensions.keys().asSequence().toSet())
      val salt = extensions.getJSONObject("prf").getJSONObject("eval")
      assertEquals(setOf("first"), salt.keys().asSequence().toSet())
      val bytes = java.util.Base64.getUrlDecoder().decode(salt.getString("first"))
      assertEquals("protected-chat recovery v1", String(bytes))
    }
  }

  @Test
  fun alwaysAsksForThePersonAndNotForThePhoneAlone() {
    val verification = "userVerification"
    val chosen = ""","authenticatorSelection":{"$verification":"discouraged","residentKey":"required"}}"""
    for (options in listOf(asking, asking.dropLast(1) + ""","$verification":"discouraged"}""")) {
      assertEquals("required", JSONObject(PasskeyRequest.asking(options)).getString(verification))
    }
    for (options in listOf(making, making.dropLast(1) + chosen)) {
      val asked = JSONObject(PasskeyRequest.making(options)).getJSONObject("authenticatorSelection")
      assertEquals("required", asked.getString(verification))
      if (options != making) assertEquals("required", asked.getString("residentKey"))
    }
  }

  @Test
  fun refusesAQuestionWithoutItsParts() {
    val wrong = listOf(
      "", "[]", "{}", """{"challenge":"","rpId":"example.org"}""", """{"challenge":"AQ"}""",
    )
    for (options in wrong) assertEquals("malformed", codeOf { PasskeyRequest.asking(options) })
    for (part in listOf("\"-_8\"", "\"example.org\"", "\"AQI\"", "\"ann\"")) {
      val options = making.replaceFirst(part, "\"\"")
      assertEquals("malformed", codeOf { PasskeyRequest.making(options) })
    }
  }

  @Test
  fun saysTheNamedFieldsForSigningInAndNothingElse() {
    val answer = PasskeyAnswer.asked(answer(asked, given))
    assertEquals("__4", answer.secret!!.credential)
    assertEquals(output, answer.secret!!.output)
    val text = answer.text("a name")
    assertFalse(text.contains(output))
    val whole = JSONObject(text)
    assertEquals(setOf("answer", "secret"), whole.keys().asSequence().toSet())
    assertEquals(mapOf("type" to "asked", "id" to "a name"), all(whole.getJSONObject("secret")))
    val wanted = """{"id":"__4","rawId":"__4","type":"public-key","authenticatorAttachment":"platform",
      "response":{"clientDataJSON":"AQ","authenticatorData":"Ag","signature":"Aw","userHandle":"BA"},
      "clientExtensionResults":{}}"""
    assertEquals(all(JSONObject(wanted)), all(JSONObject(whole.getString("answer"))))
  }

  @Test
  fun saysTheNamedFieldsOfANewOneAndNothingElse() {
    val answer = PasskeyAnswer.made(answer(made, given))
    assertEquals(output, answer.secret!!.output)
    val text = answer.text("a name")
    assertFalse(text.contains(output))
    val whole = JSONObject(text)
    assertEquals(setOf("answer", "secret", "canGiveSecret"), whole.keys().asSequence().toSet())
    assertTrue(whole.getBoolean("canGiveSecret"))
    val wanted = """{"id":"__4","rawId":"__4","type":"public-key","authenticatorAttachment":"platform",
      "response":{"clientDataJSON":"AQ","attestationObject":"BQ","transports":["internal","hybrid"]},
      "clientExtensionResults":{}}"""
    assertEquals(all(JSONObject(wanted)), all(JSONObject(whole.getString("answer"))))
  }

  @Test
  fun signsInWithoutASecretToo() {
    for (results in listOf("{}", """{"first":"AAAA"}""", """{"first":""}""", "[]", "null")) {
      val answer = PasskeyAnswer.asked(answer(asked, results))
      assertNull(answer.secret)
      assertTrue(JSONObject(answer.text(null)).isNull("secret"))
    }
    val able = PasskeyAnswer.made(answer(made, "{}"))
    assertNull(able.secret)
    assertTrue(JSONObject(able.text(null)).getBoolean("canGiveSecret"))
    val silent = PasskeyAnswer.made("""{"id":"AQ","response":{$made}}""")
    assertFalse(JSONObject(silent.text(null)).getBoolean("canGiveSecret"))
  }

  @Test
  fun refusesAnAnswerWithoutItsParts() {
    val wrong = listOf("", "{}", """{"id":"AQ"}""", """{"response":{$asked}}""", answer(made, given),
      answer(asked.replace("\"Aw\"", "null"), given))
    for (json in wrong) assertEquals("passkey_unsupported", codeOf { PasskeyAnswer.asked(json) })
    assertEquals("passkey_unsupported", codeOf { PasskeyAnswer.made(answer(asked, given)) })
  }

  private fun input(id: String, type: String = "asked") =
    """{"secret":{"type":"$type","id":"$id"},"now":1800000000}"""

  @Test
  fun putsTheSecretInPlaceOfItsNameOnce() {
    val secrets = PasskeySecrets()
    val id = secrets.keep(PasskeySecret("__4", output), 10)
    assertNull(secrets.filled("begin", input(id), 10))
    assertNull(secrets.filled("recovery.hold", input(id, "prf"), 10))
    assertNull(secrets.filled("recovery.hold", "{", 10))
    assertNull(secrets.filled("recovery.hold", "[]", 10))
    val filled = secrets.filled("recovery.hold", input(id), 120_010)!!
    val wanted =
      """{"secret":{"type":"prf","credential":"__4","output":{"${'$'}b":"$output"}},"now":1800000000}"""
    assertEquals(all(JSONObject(wanted)), all(JSONObject(filled)))
    assertTrue(filled.contains("1800000000"))
    assertEquals("passkey_cancelled", codeOf { secrets.filled("recovery.hold", input(id), 10) })
  }

  @Test
  fun keepsTwoSecretsForTwoMinutes() {
    val secrets = PasskeySecrets()
    val hold = { id: String, now: Long -> secrets.filled("recovery.hold", input(id), now) }
    val over = secrets.keep(PasskeySecret("AQ", output), 10)
    assertEquals("passkey_cancelled", codeOf { hold(over, 120_011) })
    val three = List(3) { secrets.keep(PasskeySecret("AQ", output), 10) }
    assertEquals("passkey_cancelled", codeOf { hold(three[0], 10) })
    assertTrue(hold(three[1], 10)!!.contains(output))
    secrets.forget()
    assertEquals("passkey_cancelled", codeOf { hold(three[2], 10) })
  }
}
