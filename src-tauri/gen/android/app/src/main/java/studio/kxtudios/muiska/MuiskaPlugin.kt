package studio.kxtudios.muiska

import android.app.Activity
import android.webkit.WebView
import androidx.core.view.WindowCompat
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
  private val io = Executors.newFixedThreadPool(2)
  private var webView: WebView? = null

  override fun load(webView: WebView) {
    this.webView = webView
    NativePlayer.sink = { event ->
      val js = "window.__muiskaNative && window.__muiskaNative($event)"
      NativePlayer.runOnMain { this.webView?.evaluateJavascript(js, null) }
    }
  }

  private fun Invoke.str(key: String): String? = getArgs().optString(key).takeIf { getArgs().has(key) && it.isNotEmpty() }

  @Command
  fun resolve(invoke: Invoke) {
    val id = invoke.str("videoId") ?: return invoke.reject("falta videoId")
    io.execute {
      try {
        invoke.resolve(JSObject(YtResolver.resolve(id).toString()))
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.javaClass.simpleName, e)
      }
    }
  }

  @Command
  fun load(invoke: Invoke) {
    val url = invoke.str("url") ?: return invoke.reject("falta url")
    val a = invoke.getArgs()
    val meta = NativePlayer.metadata(invoke.str("title"), invoke.str("artist"), invoke.str("album"), invoke.str("artwork"))
    val start = a.optLong("startMs", 0L)
    val play = a.optBoolean("play", true)
    NativePlayer.runOnMain {
      NativePlayer.load(activity, url, meta, start, play)
      invoke.resolve()
    }
  }

  /** Siguiente pista ya resuelta (o ninguna) para que ExoPlayer avance solo. */
  @Command
  fun next(invoke: Invoke) {
    val token = invoke.str("token")
    val url = invoke.str("url")
    val meta = if (url != null) NativePlayer.metadata(invoke.str("title"), invoke.str("artist"), invoke.str("album"), invoke.str("artwork")) else null
    val repeatOne = invoke.getArgs().optBoolean("repeatOne", false)
    NativePlayer.runOnMain {
      NativePlayer.setNext(token, url, meta, repeatOne)
      invoke.resolve()
    }
  }

  @Command
  fun metadata(invoke: Invoke) {
    val meta = NativePlayer.metadata(invoke.str("title"), invoke.str("artist"), invoke.str("album"), invoke.str("artwork"))
    NativePlayer.runOnMain {
      NativePlayer.updateMetadata(meta)
      invoke.resolve()
    }
  }

  @Command
  fun play(invoke: Invoke) = onPlayer(invoke) { it.play() }

  @Command
  fun pause(invoke: Invoke) = onPlayer(invoke) { it.pause() }

  @Command
  fun stop(invoke: Invoke) = onPlayer(invoke) {
    it.stop()
    it.clearMediaItems()
  }

  @Command
  fun seek(invoke: Invoke) {
    val ms = invoke.getArgs().optLong("ms", 0L)
    onPlayer(invoke) {
      it.seekTo(ms.coerceAtLeast(0L))
      NativePlayer.emitState()
    }
  }

  @Command
  fun volume(invoke: Invoke) {
    val v = invoke.getArgs().optDouble("value", 1.0).toFloat().coerceIn(0f, 1f)
    onPlayer(invoke) { it.volume = v }
  }

  /** Barras del sistema según el tema: fondo e iconos (oscuros sobre claro y al revés). */
  @Command
  fun bars(invoke: Invoke) {
    val light = invoke.getArgs().optBoolean("light", false)
    val bg = invoke.str("bg")?.let { runCatching { android.graphics.Color.parseColor(it) }.getOrNull() }
    activity.runOnUiThread {
      // La franja tras las barras del sistema es el fondo de la ventana: que siga al tema.
      bg?.let { activity.window.decorView.setBackgroundColor(it) }
      val c = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
      c.isAppearanceLightStatusBars = light
      c.isAppearanceLightNavigationBars = light
      invoke.resolve()
    }
  }

  private fun onPlayer(invoke: Invoke, f: (androidx.media3.exoplayer.ExoPlayer) -> Unit) {
    NativePlayer.runOnMain {
      f(NativePlayer.get(activity))
      invoke.resolve()
    }
  }
}
