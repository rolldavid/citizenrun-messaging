package expo.modules.protectedcore

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** A system that takes long, or never answers. */
class LimitedTest {
  private val end = CountDownLatch(1)
  private val limited = Limited("test", 200)

  @After
  fun close() {
    end.countDown()
    limited.close()
  }

  private fun codeOf(work: () -> Any?): String =
    assertThrows(CodeException::class.java) { runBlocking { limited.run(work) } }.code

  @Test(timeout = 5_000)
  fun `gives answers and codes on`() {
    assertEquals(7, runBlocking { limited.run { 7 } })
    assertEquals("state_damaged", codeOf { throw CodeException("state_damaged") })
    assertEquals(null, runBlocking { limited.run { null } })
    assertThrows(IllegalStateException::class.java) {
      runBlocking { limited.run { throw IllegalStateException() } }
    }
  }

  @Test(timeout = 5_000)
  fun `says after a while that the keys are not there`() {
    assertEquals("keys_unavailable", codeOf { end.await() })
  }

  @Test(timeout = 5_000)
  fun `work that waited too long never begins`() {
    val begun = AtomicInteger()
    assertEquals("keys_unavailable", codeOf { end.await() })
    assertEquals("keys_unavailable", codeOf { begun.incrementAndGet() })
    end.countDown()
    assertEquals(0, runBlocking { limited.run { begun.get() } })
  }

  @Test(timeout = 5_000)
  fun `the next one waits for the one before and then gets its answer`() {
    val order = StringBuilder()
    assertEquals(
      "keys_unavailable",
      codeOf {
        end.await()
        order.append("first ")
      },
    )
    runBlocking {
      val next = async { limited.run { order.append("second").toString() } }
      delay(50)
      end.countDown()
      assertEquals("first second", next.await())
    }
  }

  @Test(timeout = 5_000)
  fun `a late answer reaches nobody`() {
    var opened = 0
    fun open(work: () -> Int) = runCatching {
      runBlocking {
        limited.run(work)
        opened += 1
      }
    }
    assertTrue(
      open {
        end.await()
        1
      }.isFailure,
    )
    end.countDown()
    assertTrue(open { 2 }.isSuccess)
    assertEquals(1, opened)
  }

  @Test(timeout = 5_000)
  fun `whoever waits holds nobody else`() = runBlocking {
    val started = CountDownLatch(1)
    val waiting = async {
      runCatching {
        limited.run {
          started.countDown()
          end.await()
        }
      }
    }
    delay(20)
    assertTrue(started.await(1, TimeUnit.SECONDS))
    // The same thread goes on although the work has not ended.
    assertTrue(waiting.isActive)
    waiting.cancel()
  }
}
