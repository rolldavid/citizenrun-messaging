package expo.modules.protectedcore

import java.io.File

/**
 * The files that a call makes. They are for this moment alone: a folder of the cache, which Android keeps out
 * of every backup and which only this application can read, emptied when the application starts and when a
 * device goes.
 */
internal class Files(cache: File) {
  private val folder = File(cache, "protected-files")
  private var isEmptied = false

  fun directory(): File {
    if (!isEmptied) empty()
    isEmptied = true
    for (name in listOf("sealed", "opened")) {
      val one = File(folder, name)
      if (!one.isDirectory && !one.mkdirs()) throw CodeException("internal")
    }
    return folder
  }

  fun empty() {
    if (!folder.deleteRecursively()) throw CodeException("internal")
  }
}
