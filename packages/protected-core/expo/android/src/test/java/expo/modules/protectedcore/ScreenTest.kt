package expo.modules.protectedcore

import androidx.lifecycle.Lifecycle.State
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertFalse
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
  fun `the screen went with the window`() = follow(State.STARTED, State.DESTROYED, isAlone = true)
}
