const backButton = document.querySelector("#back-btn");
backButton?.addEventListener("click", () => {
  if (window.history.length > 1) window.history.back();
  else window.location.assign("/");
});

const pushUi = {
  dot: document.querySelector("#push-status-dot"),
  title: document.querySelector("#push-status-title"),
  copy: document.querySelector("#push-status-copy"),
  steps: document.querySelector("#push-steps"),
  caLink: document.querySelector("#ca-link"),
  httpsLink: document.querySelector("#https-link"),
  enable: document.querySelector("#push-enable"),
  test: document.querySelector("#push-test"),
  disable: document.querySelector("#push-disable"),
};
const deviceId = getDeviceId();
let pushConfig = null;
let currentSubscription = null;

try {
  const response = await fetch("/api/config");
  if (!response.ok) throw new Error(String(response.status));
  const config = await response.json();
  const stats = config.stats || {};
  const herName = config.herName || "对方";
  document.querySelector("#her-name").textContent = herName;
  document.querySelector("#her-avatar").alt = `${herName}的头像`;
  document.querySelector("#total-messages").textContent = formatNumber(stats.totalMessages);
  document.querySelector("#her-messages").textContent = formatNumber(stats.herMessages);
  document.querySelector("#sticker-count").textContent = formatNumber(stats.stickerCount);
  document.querySelector("#voice-rate").textContent = formatPercent(stats.voiceRate);
  document.querySelector("#sticker-rate").textContent = formatPercent(stats.stickerRate);
  document.querySelector("#imported-at").textContent = formatDate(stats.importedAt);
} catch {
  // 配置暂不可用时保留占位，不阻塞返回聊天。
}

await refreshPushState();

pushUi.enable?.addEventListener("click", async () => {
  setPushBusy(true);
  try {
    if (!window.isSecureContext) {
      if (pushConfig?.httpsUrl) window.location.assign(`${pushConfig.httpsUrl}/chat-info.html`);
      else throw new Error("请先在电脑运行 npm run setup:lan-ios");
      return;
    }
    if (isIos() && !isStandalone()) {
      throw new Error("请先点 Safari 分享按钮 → 添加到主屏幕，再从主屏幕打开");
    }
    await installPushSubscription({ requestPermission: true });
    await refreshPushState("通知已开启，退出页面后也能收到新消息提醒。");
  } catch (error) {
    showPushStatus("error", "通知没有开启", error.message || String(error));
  } finally {
    setPushBusy(false);
  }
});

pushUi.test?.addEventListener("click", async () => {
  setPushBusy(true);
  try {
    let result = await requestTestNotification();
    if (!result.ok && result.body.code === "resubscribe_required") {
      showPushStatus("", "正在修复推送订阅", "检测到 Apple 订阅或推送密钥已失效，正在重新建立。");
      await installPushSubscription({ force: true });
      result = await requestTestNotification();
    }
    if (!result.ok) {
      const detail = result.body.reason ? `（${result.body.reason}）` : "";
      throw new Error(`${result.body.error || `发送失败 (${result.status})`}${detail}`);
    }
    showPushStatus("ready", "测试通知已发送", "如果没有弹出，请检查 iPhone 的通知权限和专注模式。");
  } catch (error) {
    showPushStatus("error", "测试通知失败", error.message || String(error));
  } finally {
    setPushBusy(false);
  }
});

pushUi.disable?.addEventListener("click", async () => {
  setPushBusy(true);
  try {
    const endpoint = currentSubscription?.endpoint || "";
    await currentSubscription?.unsubscribe();
    await fetch("/api/push/subscribe", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId, endpoint }),
    });
    currentSubscription = null;
    await refreshPushState("这台设备不会再收到通知。");
  } catch (error) {
    showPushStatus("error", "关闭失败", error.message || String(error));
  } finally {
    setPushBusy(false);
  }
});

async function refreshPushState(message = "") {
  try {
    const response = await fetch(`/api/push/config?deviceId=${encodeURIComponent(deviceId)}`, { cache: "no-store" });
    pushConfig = await response.json();
    if (!response.ok) throw new Error(pushConfig.error || String(response.status));
    updateHttpsLink(pushConfig);

    if (!window.isSecureContext) {
      showPushStatus(
        "error",
        "需要从 HTTPS 入口打开",
        pushConfig.httpsReady
          ? "点下方地址切换到安全连接，然后添加到主屏幕。"
          : "请先在电脑运行 npm run setup:lan-ios 并重启服务。",
      );
      pushUi.enable.textContent = pushConfig.httpsReady ? "打开 HTTPS 入口" : "尚未配置 HTTPS";
      pushUi.enable.disabled = !pushConfig.httpsReady;
      pushUi.test.disabled = true;
      pushUi.disable.disabled = true;
      return;
    }

    ensurePushSupport();
    const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    currentSubscription = await registration.pushManager.getSubscription();
    const subscribed = Boolean(currentSubscription && pushConfig.subscribed);
    if (subscribed) {
      showPushStatus("ready", "通知已开启", message || "对方发来新消息时，iPhone 会显示一条隐私提醒。");
    } else if (isIos() && !isStandalone()) {
      showPushStatus("", "还差一步", "请先用 Safari 的“添加到主屏幕”，再从主屏幕图标打开。");
    } else if (Notification.permission === "denied") {
      showPushStatus("error", "通知权限已关闭", "请到系统设置 → 通知 → clone-chat 中允许通知。");
    } else {
      showPushStatus("", "通知尚未开启", message || "点击下方按钮后，系统会询问通知权限。");
    }
    pushUi.enable.textContent = subscribed ? "通知已开启" : "开启通知";
    pushUi.enable.disabled = subscribed;
    pushUi.test.disabled = !subscribed;
    pushUi.disable.disabled = !subscribed;
  } catch (error) {
    showPushStatus("error", "当前浏览器不支持通知", error.message || String(error));
    pushUi.enable.disabled = true;
    pushUi.test.disabled = true;
    pushUi.disable.disabled = true;
  }
}

function ensurePushSupport() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    throw new Error("需要 iOS 16.4 或更高版本，并从主屏幕 Web App 打开");
  }
  if (!pushConfig?.enabled || !pushConfig?.publicKey) throw new Error("服务端 Web Push 尚未启用");
}

async function installPushSubscription({ force = false, requestPermission = false } = {}) {
  ensurePushSupport();
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  if (requestPermission) {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      throw new Error("通知权限没有开启，可在 iPhone 设置 → 通知 → clone-chat 中修改");
    }
  } else if (Notification.permission !== "granted") {
    throw new Error("通知权限没有开启");
  }

  currentSubscription = await registration.pushManager.getSubscription();
  const keyMatches = subscriptionUsesPublicKey(currentSubscription, pushConfig.publicKey);
  if (currentSubscription && (force || !keyMatches || !pushConfig.subscribed)) {
    await currentSubscription.unsubscribe();
    currentSubscription = null;
  }
  if (!currentSubscription) {
    currentSubscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(pushConfig.publicKey),
    });
  }
  await savePushSubscription(currentSubscription);
  pushConfig.subscribed = true;
  return currentSubscription;
}

async function savePushSubscription(subscription) {
  const response = await fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      deviceId,
      subscription: subscription.toJSON(),
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `订阅失败 (${response.status})`);
}

async function requestTestNotification() {
  const response = await fetch("/api/push/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId }),
  });
  return {
    ok: response.ok,
    status: response.status,
    body: await response.json().catch(() => ({})),
  };
}

function subscriptionUsesPublicKey(subscription, publicKey) {
  const existing = subscription?.options?.applicationServerKey;
  if (!subscription || !existing) return true;
  const expected = base64UrlToBytes(publicKey);
  const actual = new Uint8Array(existing);
  if (actual.length !== expected.length) return false;
  return actual.every((value, index) => value === expected[index]);
}

function updateHttpsLink(config) {
  if (pushUi.caLink && config?.caDownloadUrl) {
    pushUi.caLink.href = config.caDownloadUrl;
    pushUi.caLink.hidden = false;
  }
  if (pushUi.httpsLink && config?.httpsUrl) {
    const href = `${config.httpsUrl}/chat-info.html`;
    pushUi.httpsLink.href = href;
    pushUi.httpsLink.textContent = href;
    pushUi.httpsLink.hidden = false;
  }
}

function showPushStatus(kind, title, copy) {
  pushUi.dot.className = `status-dot${kind ? ` ${kind}` : ""}`;
  pushUi.title.textContent = title;
  pushUi.copy.textContent = copy;
}

function setPushBusy(busy) {
  for (const button of [pushUi.enable, pushUi.test, pushUi.disable]) {
    if (button) button.dataset.busy = busy ? "1" : "0";
  }
  if (busy) {
    pushUi.enable.disabled = true;
    pushUi.test.disabled = true;
    pushUi.disable.disabled = true;
    return;
  }
  const subscribed = Boolean(currentSubscription && pushConfig?.subscribed);
  pushUi.enable.disabled = subscribed || (!window.isSecureContext && !pushConfig?.httpsReady);
  pushUi.test.disabled = !subscribed;
  pushUi.disable.disabled = !subscribed;
}

function isIos() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalone() {
  return navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
}

function getDeviceId() {
  const key = "clone-chat-device-id";
  let value = localStorage.getItem(key) || "";
  if (/^[a-zA-Z0-9_-]{3,80}$/.test(value)) return value;
  value = `device_${crypto.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 80);
  localStorage.setItem(key, value);
  return value;
}

function base64UrlToBytes(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((char) => char.charCodeAt(0)));
}

function formatNumber(value) {
  return Number.isFinite(Number(value)) ? Number(value).toLocaleString("zh-CN") : "—";
}

function formatPercent(value) {
  return Number.isFinite(Number(value)) ? `${Math.round(Number(value) * 100)}%` : "—";
}

function formatDate(value) {
  const date = new Date(value || "");
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
