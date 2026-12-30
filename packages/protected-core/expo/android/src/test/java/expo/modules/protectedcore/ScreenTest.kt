package expo.modules.protectedcore

import androidx.lifecycle.Lifecycle.State
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** How long the answer of a window of the system is waited for. */
class ScreenTest {
  private fun follow(vararg states: State, isAlone: Boolean) = runBlocking {
    val screen = MutableStateFlow(State.RESUMED)
    val waiting = launch { screen.untilAlone(300) }
    for (state in states) {
      delay(100)
      screen.value = state
    }
    delay(600)
    if (isAlone) assertTrue(waiting.isCompleted) else assertFalse(waiting.isCompleted)
    waiting.cancel()
  }

  @Test
  fun `a person at the window may take any time`() = follow(State.STARTED, isAlone = false)

  @Test
  fun `a screen that is left is not in front`() =
    follow(State.STARTED, State.RESUMED, State.CREATED, isAlone = false)

  @Test
  fun `no window came`() = follow(isAlone = true)

  @Test
  fun `the window went without a word`() = follow(State.STARTED, State.RESUMED, isAlone = true)

  @Test
  fun `an answer after that reaches nobody, and the next question works`() = runBlocking {
    val screen = MutableStateFlow(State.STARTED)
    lateinit var system: CancellableContinuation<String>
    var given = 0
    suspend fun ask() = screen.whileThere(200) {
      suspendCancellableCoroutine<String> { system = it }.also { given += 1 }
    }
    val first = async { ask() }
    delay(50)
    screen.value = State.RESUMED
    assertNull(first.await())
    system.resume("late")
    delay(50)
    assertEquals(0, given)

    val second = async { ask() }
    delay(50)
    system.resume("in time")
    assertEquals("in time", second.await())
    assertEquals(1, given)
  }

  @Test
  fun `a failure of the system comes on`() = runBlocking {
    val screen = MutableStateFlow(State.STARTED)
    val failed = runCatching { screen.whileThere<String>(200) { throw IllegalStateException("no") } }
    assertTrue(failed.exceptionOrNull() is IllegalStateException)
  }

  @Test
  fun `the screen went with the window`() = follow(State.STARTED, State.DESTROYED, isAlone = true)
}
