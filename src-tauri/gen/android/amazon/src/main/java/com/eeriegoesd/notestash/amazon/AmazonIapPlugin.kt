package com.eeriegoesd.notestash.amazon

import android.app.Activity
import android.os.Handler
import android.os.Looper
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.amazon.device.iap.PurchasingListener
import com.amazon.device.iap.PurchasingService
import com.amazon.device.iap.model.FulfillmentResult
import com.amazon.device.iap.model.ProductDataResponse
import com.amazon.device.iap.model.PurchaseResponse
import com.amazon.device.iap.model.PurchaseUpdatesResponse
import com.amazon.device.iap.model.Receipt
import com.amazon.device.iap.model.UserDataResponse

// Amazon's in-app purchase for the Amazon Appstore build (Fire tablets): the
// one-time unlock after the 7-day trial. Called from Rust (src-tauri/src/
// licensing_android.rs, mod other_store), which keeps the trial and the cache exactly
// as for Google Play. Written from Amazon's "Implement Appstore SDK IAP".
// Amazon answers every request later, through the listener; the request's id
// says which call it belongs to.
@TauriPlugin
class AmazonIapPlugin(private val activity: Activity) : Plugin(activity), PurchasingListener {

  private val main = Handler(Looper.getMainLooper())
  // Calls waiting for Amazon's answer, by request id. Main thread only.
  private val products = HashMap<String, Invoke>()
  private val reads = HashMap<String, Read>()
  // The purchase whose Amazon screen is open. One at a time.
  private var buying: Invoke? = null

  // One read of everything this Amazon account bought here. It comes in pages.
  private class Read(val done: (Boolean) -> Unit, val failed: (String) -> Unit) {
    var owned = false
    var over = false
  }

  init {
    PurchasingService.registerListener(activity.applicationContext, this)
  }

  // The unlock's price as Amazon formats it for this account's country, and
  // whether Amazon knows the product at all.
  @Command
  fun product(invoke: Invoke) {
    main.post {
      val id = PurchasingService.getProductData(setOf(UNLOCK_ID)).toString()
      products[id] = invoke
      main.postDelayed({ products.remove(id)?.reject(NO_ANSWER) }, ANSWER_MS)
    }
  }

  // Whether this Amazon account owns the unlock. Never opens a screen.
  @Command
  fun owned(invoke: Invoke) {
    main.post {
      readOwned(
        { owned -> invoke.resolve(JSObject().apply { put("owned", owned) }) },
        { err -> invoke.reject(err) }
      )
    }
  }

  // Opens Amazon's own purchase screen.
  @Command
  fun buy(invoke: Invoke) {
    main.post {
      buying?.reject(CANCELED)
      buying = invoke
      PurchasingService.purchase(UNLOCK_ID)
    }
  }

  private fun finish(owned: Boolean?, error: String?) {
    val invoke = buying ?: return
    buying = null
    if (owned == true) invoke.resolve(JSObject().apply { put("owned", true) })
    else invoke.reject(error ?: CANCELED)
  }

  private fun readOwned(done: (Boolean) -> Unit, failed: (String) -> Unit) {
    val read = Read(done, failed)
    // true: the whole history, not only what changed since the last look.
    reads[PurchasingService.getPurchaseUpdates(true).toString()] = read
    main.postDelayed({
      if (!read.over) {
        read.over = true
        read.failed(NO_ANSWER)
      }
    }, ANSWER_MS)
  }

  // Refunded and canceled purchases stay in the history with a cancel date.
  private fun isUnlock(r: Receipt?) = r != null && r.sku == UNLOCK_ID && !r.isCanceled

  // Tells Amazon the unlock was handed over.
  private fun fulfilled(r: Receipt) =
    PurchasingService.notifyFulfillment(r.receiptId, FulfillmentResult.FULFILLED)

  override fun onProductDataResponse(response: ProductDataResponse) {
    main.post {
      val invoke = products.remove(response.requestId.toString()) ?: return@post
      if (response.requestStatus != ProductDataResponse.RequestStatus.SUCCESSFUL) {
        invoke.reject("iap:${response.requestStatus}")
        return@post
      }
      val p = response.productData[UNLOCK_ID]
      invoke.resolve(JSObject().apply {
        put("known", p != null)
        put("price", p?.price ?: "")
      })
    }
  }

  override fun onPurchaseUpdatesResponse(response: PurchaseUpdatesResponse) {
    main.post {
      val read = reads.remove(response.requestId.toString()) ?: return@post
      if (read.over) return@post
      if (response.requestStatus != PurchaseUpdatesResponse.RequestStatus.SUCCESSFUL) {
        read.over = true
        read.failed("iap:${response.requestStatus}")
        return@post
      }
      response.receipts.filter { isUnlock(it) }.forEach {
        read.owned = true
        fulfilled(it)
      }
      if (response.hasMore()) {
        // false: the next page of the same history.
        reads[PurchasingService.getPurchaseUpdates(false).toString()] = read
      } else {
        read.over = true
        read.done(read.owned)
      }
    }
  }

  override fun onPurchaseResponse(response: PurchaseResponse) {
    main.post {
      when (response.requestStatus) {
        PurchaseResponse.RequestStatus.SUCCESSFUL -> {
          if (isUnlock(response.receipt)) {
            fulfilled(response.receipt)
            finish(true, null)
          } else {
            finish(null, "iap:receipt")
          }
        }
        // Bought before on this Amazon account: read it back.
        PurchaseResponse.RequestStatus.ALREADY_PURCHASED ->
          readOwned({ owned -> finish(owned, "iap:ALREADY_PURCHASED") }, { err -> finish(null, err) })
        // Amazon answers FAILED when the person closes its screen, and shows
        // its own message for anything else.
        PurchaseResponse.RequestStatus.FAILED -> finish(null, CANCELED)
        else -> finish(null, "iap:${response.requestStatus}")
      }
    }
  }

  override fun onUserDataResponse(response: UserDataResponse) {}

  companion object {
    // Must match the SKU created in Amazon's console exactly, and UNLOCK_ID in
    // licensing_android.rs.
    private const val UNLOCK_ID = "com.eeriegoesd.notestash.unlock"
    // The page treats any error with "cancel" in it as the user backing out.
    private const val CANCELED = "Purchase canceled."
    private const val NO_ANSWER = "The Amazon Appstore did not answer."
    private const val ANSWER_MS = 15_000L
  }
}
