package com.eeriegoesd.notestash.huawei

import android.app.Activity
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.huawei.hms.api.ConnectionResult
import com.huawei.hms.api.HuaweiApiAvailability
import com.huawei.hms.iap.Iap
import com.huawei.hms.iap.IapApiException
import com.huawei.hms.iap.entity.InAppPurchaseData
import com.huawei.hms.iap.entity.OrderStatusCode
import com.huawei.hms.iap.entity.OwnedPurchasesReq
import com.huawei.hms.iap.entity.ProductInfoReq
import com.huawei.hms.iap.entity.PurchaseIntentReq
import com.huawei.hms.support.api.client.Status
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

// HUAWEI IAP for the AppGallery build: the one-time unlock after the 7-day
// trial. Called from Rust (src-tauri/src/licensing_android.rs, mod huawei), which
// keeps the trial and the cache exactly as for Google Play. Written from
// Huawei's "Purchase Implementation" and "(Mandatory) Verifying
// InAppPurchaseData" guides.
@TauriPlugin
class HuaweiIapPlugin(private val activity: Activity) : Plugin(activity) {

  // The purchase waiting for Huawei's screens to close. One at a time.
  private var pending: Invoke? = null
  // Huawei hands back either a PendingIntent or an Intent to open its
  // sign-in and checkout screens; both come back here.
  private var step: ((ActivityResult) -> Unit)? = null
  private val senderLauncher: ActivityResultLauncher<IntentSenderRequest> =
    (activity as ComponentActivity).activityResultRegistry.register(
      "huawei-iap-sender", ActivityResultContracts.StartIntentSenderForResult()
    ) { result -> takeStep(result) }
  private val intentLauncher: ActivityResultLauncher<android.content.Intent> =
    (activity as ComponentActivity).activityResultRegistry.register(
      "huawei-iap-intent", ActivityResultContracts.StartActivityForResult()
    ) { result -> takeStep(result) }

  private fun client() = Iap.getIapClient(activity)

  // HMS Core on the phone. Without it every IAP call opens Huawei's "may not
  // work properly without HMS Core" notice, and NoteStash asks again each time
  // it comes back to the front, so the notice came back forever. The quiet
  // checks (product, owned) stop here instead; Buy still goes through, so a
  // tap on it shows Huawei's notice once.
  private fun hmsReady(): Boolean =
    HuaweiApiAvailability.getInstance().isHuaweiMobileServicesAvailable(activity) ==
      ConnectionResult.SUCCESS

  // The unlock's price as AppGallery formats it for this HUAWEI ID's country,
  // and whether AppGallery knows the product at all.
  @Command
  fun product(invoke: Invoke) {
    if (!hmsReady()) {
      invoke.reject(NO_HMS)
      return
    }
    val req = ProductInfoReq()
    req.setPriceType(NON_CONSUMABLE)
    req.setProductIds(listOf(UNLOCK_ID))
    client().obtainProductInfo(req)
      .addOnSuccessListener { result ->
        val p = result.productInfoList?.firstOrNull { it.productId == UNLOCK_ID }
        val out = JSObject()
        out.put("known", p != null)
        out.put("price", p?.price ?: "")
        invoke.resolve(out)
      }
      .addOnFailureListener { e -> invoke.reject(describe(e)) }
  }

  // Whether this HUAWEI ID owns the unlock. Never opens a screen: with no
  // HUAWEI ID signed in it fails, and Rust treats that as offline.
  @Command
  fun owned(invoke: Invoke) {
    if (!hmsReady()) {
      invoke.reject(NO_HMS)
      return
    }
    queryOwned(
      { owned -> invoke.resolve(JSObject().apply { put("owned", owned) }) },
      { err -> invoke.reject(err) }
    )
  }

  // Opens Huawei's checkout. Signs in first if no HUAWEI ID is signed in.
  @Command
  fun buy(invoke: Invoke) {
    if (pending != null) {
      invoke.reject("A purchase is already open.")
      return
    }
    pending = invoke
    client().isEnvReady
      .addOnSuccessListener { checkout() }
      .addOnFailureListener { e ->
        val status = (e as? IapApiException)?.status
        if (status != null && status.statusCode == OrderStatusCode.ORDER_HWID_NOT_LOGIN && status.hasResolution()) {
          // After the sign-in screen, ask again: success means signed in.
          open(status) {
            client().isEnvReady
              .addOnSuccessListener { checkout() }
              .addOnFailureListener { e2 -> finish(null, describe(e2)) }
          }
        } else {
          finish(null, describe(e))
        }
      }
  }

  private fun checkout() {
    val req = PurchaseIntentReq()
    req.setProductId(UNLOCK_ID)
    req.setPriceType(NON_CONSUMABLE)
    client().createPurchaseIntent(req)
      .addOnSuccessListener { result ->
        val status = result.status
        if (status != null && status.hasResolution()) {
          open(status) { done -> checkoutClosed(done) }
        } else {
          finish(null, "Can't open the AppGallery checkout.")
        }
      }
      .addOnFailureListener { e ->
        // Bought before (on this HUAWEI ID): read it back instead.
        if ((e as? IapApiException)?.statusCode == OrderStatusCode.ORDER_PRODUCT_OWNED) {
          queryOwned({ owned -> finish(owned, null) }, { err -> finish(null, err) })
        } else {
          finish(null, describe(e))
        }
      }
  }

  private fun checkoutClosed(done: ActivityResult) {
    val data = done.data
    if (data == null) {
      finish(null, CANCELED)
      return
    }
    val info = client().parsePurchaseResultInfoFromIntent(data)
    when (info.returnCode) {
      OrderStatusCode.ORDER_STATE_SUCCESS -> {
        val owned = isUnlock(info.inAppPurchaseData, info.inAppDataSignature, info.signatureAlgorithm)
        if (owned) finish(true, null)
        // The answer did not check out: ask AppGallery for the record itself.
        else queryOwned({ o -> finish(o, null) }, { err -> finish(null, err) })
      }
      OrderStatusCode.ORDER_STATE_CANCEL -> finish(null, CANCELED)
      // Huawei: on these, check whether the purchase went through anyway.
      OrderStatusCode.ORDER_PRODUCT_OWNED,
      OrderStatusCode.ORDER_STATE_FAILED,
      OrderStatusCode.ORDER_STATE_DEFAULT_CODE ->
        queryOwned({ o -> if (o) finish(true, null) else finish(null, "iap:${info.returnCode}") }, { err -> finish(null, err) })
      else -> finish(null, "iap:${info.returnCode}")
    }
  }

  private fun finish(owned: Boolean?, error: String?) {
    val invoke = pending ?: return
    pending = null
    if (owned != null) invoke.resolve(JSObject().apply { put("owned", owned) })
    else invoke.reject(error ?: "iap:unknown")
  }

  private fun open(status: Status, then: (ActivityResult) -> Unit) {
    step = then
    try {
      val sender = status.resolution
      val intent = status.resolutionIntent
      when {
        sender != null -> senderLauncher.launch(IntentSenderRequest.Builder(sender).build())
        intent != null -> intentLauncher.launch(intent)
        else -> {
          step = null
          finish(null, "Can't open the AppGallery screen.")
        }
      }
    } catch (e: Exception) {
      step = null
      finish(null, describe(e))
    }
  }

  private fun takeStep(result: ActivityResult) {
    val next = step ?: return
    step = null
    next(result)
  }

  private fun queryOwned(done: (Boolean) -> Unit, failed: (String) -> Unit) {
    val req = OwnedPurchasesReq()
    req.setPriceType(NON_CONSUMABLE)
    client().obtainOwnedPurchases(req)
      .addOnSuccessListener { result ->
        val data = result.inAppPurchaseDataList ?: emptyList()
        val signs = result.inAppSignature ?: emptyList()
        val owned = data.indices.any { i ->
          isUnlock(data[i], signs.getOrNull(i), result.signatureAlgorithm)
        }
        done(owned)
      }
      .addOnFailureListener { e -> failed(describe(e)) }
  }

  // Huawei's mandatory check: the record is signed with this app's IAP public
  // key, it is the unlock, and it is paid. Price and currency are not
  // compared: a price changed after someone bought must not lock them out.
  private fun isUnlock(data: String?, sign: String?, algorithm: String?): Boolean {
    if (data.isNullOrEmpty() || sign.isNullOrEmpty()) return false
    if (!verify(data, sign, algorithm)) return false
    return try {
      val p = InAppPurchaseData(data)
      p.productId == UNLOCK_ID && p.purchaseState == InAppPurchaseData.PurchaseState.PURCHASED
    } catch (e: Exception) {
      false
    }
  }

  private fun verify(content: String, sign: String, algorithm: String?): Boolean {
    return try {
      val key = KeyFactory.getInstance("RSA")
        .generatePublic(X509EncodedKeySpec(Base64.decode(BuildConfig.IAP_PUBLIC_KEY, Base64.DEFAULT)))
      val sig = Signature.getInstance(if (algorithm.isNullOrEmpty()) "SHA256WithRSA" else algorithm)
      sig.initVerify(key)
      sig.update(content.toByteArray(Charsets.UTF_8))
      sig.verify(Base64.decode(sign, Base64.DEFAULT))
    } catch (e: Exception) {
      false
    }
  }

  private fun describe(e: Exception): String {
    return when (e) {
      is IapApiException ->
        if (e.statusCode == OrderStatusCode.ORDER_STATE_CANCEL) CANCELED else "iap:${e.statusCode}"
      else -> e.message ?: e.toString()
    }
  }

  companion object {
    // Must match the product ID created in AppGallery Connect exactly, and
    // UNLOCK_ID in licensing_android.rs.
    private const val UNLOCK_ID = "com.eeriegoesd.notestash.unlock"
    // Huawei's priceType: 0 consumable, 1 non-consumable, 2 subscription.
    private const val NON_CONSUMABLE = 1
    // The page treats any error with "cancel" in it as the user backing out.
    private const val CANCELED = "Purchase canceled."
    private const val NO_HMS = "HMS Core is not installed."
  }
}
