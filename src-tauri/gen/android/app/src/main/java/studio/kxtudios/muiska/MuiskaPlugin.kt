package studio.kxtudios.muiska

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.Executors

/**
 * Puente nativo de Muiska. Lo registra Rust (`native.rs`) y solo Rust lo llama: la UI
 * pasa por el comando `native_call`, que admite una lista cerrada de órdenes.
 * Los eventos van al WebView principal (`window.__muiskaNative`), nunca a iframes de temas.
 */
@TauriPlugin
class MuiskaPlugin(private val activity: Activity) : Plugin(activity) {
  /** Aparte: buscar varios audios con mala red no deja esperando a un respaldo, ni al revés. */
  private val resolver = Executors.newFixedThreadPool(4)
  private val docs = Executors.newSingleThreadExecutor()
  private var webView: WebView? = null

  override fun load(webView: WebView) {
    this.webView = webView
    NativePlayer.sink = { event ->
      val js = "window.__muiskaNative && window.__muiskaNative($event)"
      NativePlayer.runOnMain { this.webView?.evaluateJavascript(js, null) }
    }
  }

  override fun onStop(activity: AppCompatActivity) {
    NativePlayer.visible = false
  }

  // No `onRestart`: si el sistema recrea la pantalla con la música puesta, ese no llega.
  override fun onResume(activity: AppCompatActivity) {
    NativePlayer.visible = true
  }

  private fun Invoke.str(key: String): String? = getArgs().optString(key).takeIf { getArgs().has(key) && it.isNotEmpty() }

  // ---------- Respaldo: selector de documentos del sistema ----------
  private var pendingSave: String? = null
  private var maxOpenBytes: Long = 64L * 1024 * 1024

  /** Pide dónde guardar (`name`) y escribe `content` allí. */
  @Command
  fun saveDocument(invoke: Invoke) {
    val name = invoke.str("name") ?: "muiska-respaldo.json"
    pendingSave = invoke.str("content") ?: return invoke.reject("falta content")
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType("application/json")
      .putExtra(Intent.EXTRA_TITLE, name)
    startActivityForResult(invoke, intent, "onSaveDocument")
  }

  @ActivityCallback
  fun onSaveDocument(invoke: Invoke, result: ActivityResult) {
    val content = pendingSave
    pendingSave = null
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null || content == null) return invoke.resolve(cancelled())
    docs.execute {
      try {
        activity.contentResolver.openOutputStream(uri, "wt")!!.use { it.write(content.toByteArray(Charsets.UTF_8)) }
        invoke.resolve(JSObject().put("name", displayName(uri)))
      } catch (e: Exception) {
        invoke.reject("No se pudo guardar: ${e.message ?: e.javaClass.simpleName}", e)
      }
    }
  }

  /** Pide un archivo y devuelve su texto. */
  @Command
  fun openDocument(invoke: Invoke) {
    maxOpenBytes = invoke.getArgs().optLong("maxBytes", maxOpenBytes)
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType("*/*")
      .putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("application/json", "application/octet-stream", "text/plain"))
    startActivityForResult(invoke, intent, "onOpenDocument")
  }

  @ActivityCallback
  fun onOpenDocument(invoke: Invoke, result: ActivityResult) {
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null) return invoke.resolve(cancelled())
    docs.execute {
      try {
        val text = activity.contentResolver.openInputStream(uri)!!.use { input ->
          val bytes = input.readNBytesCompat(maxOpenBytes + 1)
          if (bytes.size > maxOpenBytes) throw IllegalStateException("El archivo es demasiado grande")
          String(bytes, Charsets.UTF_8)
        }
        invoke.resolve(JSObject().put("name", displayName(uri)).put("content", text))
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.javaClass.simpleName, e)
      }
    }
  }

  private fun cancelled() = JSObject().put("cancelled", true)

  private fun displayName(uri: Uri): String? =
    activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
      if (c.moveToFirst()) c.getString(0) else null
    }

  private fun java.io.InputStream.readNBytesCompat(limit: Long): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buf = ByteArray(64 * 1024)
    var total = 0L
    while (total < limit) {
      val n = read(buf, 0, minOf(buf.size.toLong(), limit - total).toInt())
      if (n < 0) break
      out.write(buf, 0, n)
      total += n
    }
    return out.toByteArray()
  }

  @Command
  fun resolve(invoke: Invoke) {
    val id = invoke.str("videoId") ?: return invoke.reject("falta videoId")
    resolver.execute {
      try {
        invoke.resolve(JSObject(YtResolver.resolve(id).toString()))
      } catch (e: org.schabi.newpipe.extractor.exceptions.ContentNotAvailableException) {
        // Borrado, privado, bloqueado por país o edad: Rust busca otra versión (`VideoGone`).
        invoke.reject("GONE: ${e.message ?: e.javaClass.simpleName}", e)
      } catch (e: Throwable) { // también StackOverflowError y compañía: hay que contestar siempre
        val why = e.message ?: e.javaClass.simpleName
        // Sin internet (o cortado): la UI espera a que vuelva en vez de saltar la pista.
        val offline = generateSequence(e) { it.cause }.take(8).any {
          it is java.net.UnknownHostException || it is java.net.ConnectException ||
            it is java.net.SocketException || it is java.net.SocketTimeoutException
        }
        invoke.reject(if (offline) "NET: $why" else why, e as? Exception)
      }
    }
  }

  // ---------- Actualizaciones ----------
  private var pendingApk: java.io.File? = null

  /** Abre el instalador del sistema con un APK que Rust ya descargó y comprobó. */
  @Command
  fun installApk(invoke: Invoke) {
    val apk = java.io.File(invoke.str("path") ?: return invoke.reject("falta path")).canonicalFile
    if (!apk.path.startsWith(activity.cacheDir.canonicalPath + "/") || !apk.isFile) return invoke.reject("archivo no válido")
    if (canInstall()) return openInstaller(invoke, apk)
    // Android pide permitir una vez «instalar apps desconocidas» desde Muiska.
    pendingApk = apk
    try {
      val ask = Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
      startActivityForResult(invoke, ask, "onInstallAllowed")
    } catch (e: Exception) {
      invoke.reject("Android no deja instalar desde Muiska: ${e.message}", e)
    }
  }

  @ActivityCallback
  fun onInstallAllowed(invoke: Invoke, result: ActivityResult) {
    val apk = pendingApk
    pendingApk = null
    if (apk != null && canInstall()) openInstaller(invoke, apk)
    else invoke.resolve(JSObject().put("state", "permission"))
  }

  private fun canInstall() =
    android.os.Build.VERSION.SDK_INT < 26 || activity.packageManager.canRequestPackageInstalls()

  private fun openInstaller(invoke: Invoke, apk: java.io.File) {
    try {
      val uri = androidx.core.content.FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apk)
      activity.startActivity(
        Intent(Intent.ACTION_VIEW)
          .setDataAndType(uri, "application/vnd.android.package-archive")
          .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      )
      invoke.resolve(JSObject().put("state", "prompted"))
    } catch (e: Exception) {
      invoke.reject("No se pudo abrir el instalador: ${e.message ?: e.javaClass.simpleName}", e)
    }
  }

  /** «Atrás» en la pantalla principal de un tema: la app pasa a segundo plano. */
  @Command
  fun leave(invoke: Invoke) {
    activity.moveTaskToBack(true)
    invoke.resolve()
  }

  /** Solo la llama Rust, con la dirección fija de las descargas de Muiska. */
  @Command
  fun openUrl(invoke: Invoke) {
    val url = invoke.str("url") ?: return invoke.reject("falta url")
    try {
      activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("No hay navegador para abrir la página", e)
    }
  }

  @Command
  fun load(invoke: Invoke) {
    val url = invoke.str("url") ?: return invoke.reject("falta url")
    val a = invoke.getArgs()
    val meta = NativePlayer.metadata(invoke.str("title"), invoke.str("artist"), invoke.str("album"), invoke.str("artwork"))
    val start = a.optLong("startMs", 0L)
    val play = a.optBoolean("play", true)
    val volume = a.volume("volume")
    onMain(invoke) { NativePlayer.load(activity, url, meta, start, play, volume) }
  }

  /** Siguiente pista ya resuelta (o ninguna) para que ExoPlayer avance solo. */
  @Command
  fun next(invoke: Invoke) {
    val token = invoke.str("token")
    val url = invoke.str("url")
    val meta = if (url != null) NativePlayer.metadata(invoke.str("title"), invoke.str("artist"), invoke.str("album"), invoke.str("artwork")) else null
    val repeatOne = invoke.getArgs().optBoolean("repeatOne", false)
    onMain(invoke) { NativePlayer.setNext(token, url, meta, repeatOne) }
  }

  @Command
  fun metadata(invoke: Invoke) {
    val meta = NativePlayer.metadata(invoke.str("title"), invoke.str("artist"), invoke.str("album"), invoke.str("artwork"))
    onMain(invoke) { NativePlayer.updateMetadata(meta) }
  }

  // Sin nada cargado no hay reproductor: estas órdenes no lo crean (retrasaría el arranque).
  @Command
  fun play(invoke: Invoke) = onMain(invoke) { NativePlayer.play() }

  @Command
  fun pause(invoke: Invoke) = onMain(invoke) { NativePlayer.player()?.pause() }

  @Command
  fun stop(invoke: Invoke) = onMain(invoke) {
    NativePlayer.player()?.run {
      stop()
      clearMediaItems()
    }
  }

  @Command
  fun seek(invoke: Invoke) {
    val ms = invoke.getArgs().optLong("ms", 0L)
    onMain(invoke) {
      NativePlayer.player()?.seekTo(ms.coerceAtLeast(0L))
      NativePlayer.emitState()
    }
  }

  @Command
  fun volume(invoke: Invoke) {
    val v = invoke.getArgs().volume("value")
    onMain(invoke) { NativePlayer.player()?.volume = v }
  }

  // ---------- Red local ----------
  // Sin este bloqueo, muchos teléfonos descartan los paquetes broadcast del Wi-Fi para ahorrar
  // batería y los otros Muiska de la red no aparecen. Solo se mantiene con la red local activa.
  private var mcLock: android.net.wifi.WifiManager.MulticastLock? = null
  private val LOCAL_NET = "android.permission.ACCESS_LOCAL_NETWORK"

  @Command
  fun lanLock(invoke: Invoke) {
    val on = invoke.getArgs().optBoolean("on", false)
    try {
      val wm = activity.applicationContext.getSystemService(android.content.Context.WIFI_SERVICE) as android.net.wifi.WifiManager
      // Android 17 (API 37) bloquea la red local a las apps que no tienen ACCESS_LOCAL_NETWORK:
      // las conexiones TCP se agotan y los paquetes UDP no llegan. Se pide al activar la red local.
      if (on && android.os.Build.VERSION.SDK_INT >= 37 &&
        androidx.core.content.ContextCompat.checkSelfPermission(activity, LOCAL_NET) !=
          android.content.pm.PackageManager.PERMISSION_GRANTED) {
        activity.runOnUiThread {
          androidx.core.app.ActivityCompat.requestPermissions(activity, arrayOf(LOCAL_NET), 4782)
        }
      }
      if (on && mcLock == null) {
        mcLock = wm.createMulticastLock("muiska-lan").apply {
          setReferenceCounted(false)
          acquire()
        }
      } else if (!on) {
        mcLock?.release()
        mcLock = null
      }
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject("Red local: ${e.message ?: e.javaClass.simpleName}", e)
    }
  }

  /** Barras del sistema según el tema: fondo e iconos (oscuros sobre claro y al revés). */
  @Command
  fun bars(invoke: Invoke) {
    val light = invoke.getArgs().optBoolean("light", false)
    val bg = invoke.str("bg")?.let { runCatching { android.graphics.Color.parseColor(it) }.getOrNull() }
    onMain(invoke) {
      // La franja tras las barras del sistema es el fondo de la ventana: que siga al tema.
      bg?.let { activity.window.decorView.setBackgroundColor(it) }
      val c = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
      c.isAppearanceLightStatusBars = light
      c.isAppearanceLightNavigationBars = light
    }
  }

  private fun JSObject.volume(key: String) = optDouble(key, 1.0).toFloat().coerceIn(0f, 1f)

  /** En el hilo principal y contestando siempre: un fallo vuelve a la UI en vez de cerrar la app. */
  private fun onMain(invoke: Invoke, f: () -> Unit) = NativePlayer.runOnMain {
    try {
      f()
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject(e.message ?: e.javaClass.simpleName, e)
    }
  }
}
