package expo.modules.protectedcore

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class FilesTest {
  @get:Rule val cache = TemporaryFolder()

  private fun names() =
    cache.root.walk().map { it.relativeTo(cache.root).path }.filter { it.isNotEmpty() }.toSet()

  private val folders =
    setOf("protected-files", "protected-files/sealed", "protected-files/opened")

  @Test
  fun keepsFilesWhileTheApplicationRunsAndNoLonger() {
    val files = Files(cache.root)
    files.empty()
    val one = File(files.directory(), "opened/one")
    assertEquals(folders, names())
    one.writeText("words")
    files.directory()
    assertTrue(one.exists())
    val next = Files(cache.root)
    next.directory()
    assertEquals(folders, names())
    one.writeText("words")
    next.empty()
    assertEquals(emptySet<String>(), names())
    next.directory()
    assertEquals(folders, names())
  }
}
