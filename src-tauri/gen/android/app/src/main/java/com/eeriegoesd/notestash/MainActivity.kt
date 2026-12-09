package com.eeriegoesd.notestash

import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import android.view.View
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import kotlin.math.max

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // The last theme the page asked for, so a light-mode user does not get a
    // dark flash behind the bars while the page loads.
    applyBars(prefs().getBoolean(KEY_LIGHT, false))
    super.onCreate(savedInstanceState)

    // Edge to edge, the page would lie under the status bar, the camera
    // cut-out and the navigation bar. Padding the content by those insets
    // keeps the whole page in the clear area, and the strips themselves show
    // the window background, which applyBars paints in the page's own
    // colour, so the app is one piece from edge to edge. The keyboard is in
    // the same sum, so the page shrinks above it instead of being covered.
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      view.setPadding(bars.left, bars.top, bars.right, max(bars.bottom, ime.bottom))
      WindowInsetsCompat.CONSUMED
    }
  }

  // Called from Rust (set_window_theme) through JNI whenever the page's theme
  // changes, and once at start-up. Listed in proguard-rules.pro so a release
  // build keeps it under this name.
  fun setAppTheme(light: Boolean) {
    runOnUiThread {
      prefs().edit().putBoolean(KEY_LIGHT, light).apply()
      applyBars(light)
    }
  }

  // Called from Rust (open_attached) through JNI: hands a PDF kept in the
  // app's own folder to the phone's PDF app, with leave to read it. No other
  // app can open that folder, so the file goes through the app's file
  // provider (res/xml/file_paths.xml). With no app that takes it, nothing
  // happens.
  fun viewPrivateFile(path: String, mime: String) {
    runOnUiThread {
      try {
        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", File(path))
        startActivity(
          Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, mime)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        )
      } catch (e: Exception) {
        // No PDF app on this phone.
      }
    }
  }

  // Dark icons on the light theme, light icons on the dark one, and the strips
  // behind them in the page's colour. Without this the icons follow the
  // PHONE's theme, and a light phone running the dark app shows dark icons on
  // a dark strip: no clock, no battery.
  private fun applyBars(light: Boolean) {
    val style = if (light) {
      SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
    } else {
      SystemBarStyle.dark(Color.TRANSPARENT)
    }
    enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
    window.setBackgroundDrawable(ColorDrawable(if (light) PAGE_LIGHT else PAGE_DARK))
    // Three-button navigation otherwise gets a grey veil over the strip.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
  }

  private fun prefs() = getSharedPreferences("notestash", MODE_PRIVATE)

  companion object {
    private const val KEY_LIGHT = "light_theme"

    // --bg under html.android in src/android.css, dark and light: the top bar
    // and the footer sit on it. Keep the two in step.
    private val PAGE_DARK = Color.parseColor("#111113")
    private val PAGE_LIGHT = Color.parseColor("#f2f2f7")
  }
}
