import { createApp, nextTick } from "./vendor/vue.esm-browser.prod.js";

const audioCache = new Map();
const GENERIC_EMOJIS = Object.freeze([
  ["微笑", "🙂"], ["笑脸", "😀"], ["开心", "😄"], ["愉快", "😊"],
  ["呲牙", "😁"], ["大笑", "😂"], ["破涕为笑", "😂"], ["嘿哈", "😄"],
  ["憨笑", "😄"], ["偷笑", "🤭"], ["坏笑", "😏"], ["奸笑", "😼"],
  ["得意", "😏"], ["傲慢", "😏"], ["眨眼", "😉"], ["勾引", "😉"],
  ["调皮", "😜"], ["喜欢", "🥰"], ["色", "😍"], ["亲亲", "😘"],
  ["害羞", "😊"], ["脸红", "😊"], ["拥抱", "🤗"], ["抱抱", "🤗"],
  ["悠闲", "😌"], ["思考", "🤔"], ["Emm", "🤔"], ["让我看看", "👀"],
  ["疑问", "❓"], ["皱眉", "☹️"], ["惊讶", "😮"], ["惊恐", "😨"],
  ["天啊", "😱"], ["难过", "😔"], ["失望", "😞"], ["苦涩", "😓"],
  ["委屈", "🥺"], ["可怜", "🥺"], ["快哭了", "🥹"], ["流泪", "😢"],
  ["大哭", "😭"], ["撇嘴", "😕"], ["无语", "😑"], ["发呆", "😶"],
  ["白眼", "🙄"], ["翻白眼", "🙄"], ["右哼哼", "😤"], ["生气", "😠"],
  ["发怒", "😡"], ["阴险", "😈"], ["抓狂", "😫"], ["囧", "😖"],
  ["晕", "😵"], ["裂开", "🤯"], ["发抖", "🥶"], ["困", "😴"],
  ["睡", "😴"], ["擦汗", "😅"], ["汗", "💦"], ["抠鼻", "👃"],
  ["捂脸", "🤦"], ["打脸", "🤦"], ["机智", "🤓"], ["旺柴", "🐶"],
  ["吃瓜", "🍉"], ["便便", "💩"], ["炸弹", "💣"], ["敲打", "🔨"],
  ["转圈", "🔄"], ["鼓掌", "👏"], ["加油", "💪"], ["强", "👍"],
  ["赞", "👍"], ["好的", "👌"], ["胜利", "✌️"], ["耶", "✌️"],
  ["抱拳", "🙏"], ["爱心", "❤️"], ["玫瑰", "🌹"], ["凋谢", "🥀"],
  ["红包", "🧧"], ["月亮", "🌙"], ["太阳", "☀️"], ["庆祝", "🎉"],
  ["再见", "👋"],
].map(([name, symbol]) => Object.freeze({ name, symbol })));
const EMOJI_BY_NAME = Object.freeze(Object.fromEntries(GENERIC_EMOJIS.map((item) => [item.name, item])));

createApp({
  data() {
    return {
      herName: "对方",
      meName: "我",
      messages: [],
      systemTips: [],
      draft: "",
      sending: false,
      presence: { kind: "idle", updatedAt: new Date().toISOString() },
      appStatus: { kind: "ready", message: "", updatedAt: new Date().toISOString() },
      eventSource: null,
      syncReconnectTipId: "",
      syncingSession: false,
      pendingSessionSync: false,
      sessionSyncTimer: null,
      networkRecoveryCleanup: [],
      clientId: "",
      deviceId: getDeviceId(),
      clientPresenceTimer: null,
      currentAudio: null,
      playingVoiceId: "",
      feedbackOpen: false,
      installGuideOpen: false,
      installGuideTimer: null,
      feedbackKind: "说话不像",
      feedbackDetail: "",
      currentFeedbackMessage: null,
      pinnedToBottom: true,
      initializing: true,
      unseenCount: 0,
      lastScrollTop: 0,
      oldestArchiveTime: "",
      archiveExhausted: false,
      loadingOlder: false,
      emojiPanelOpen: false,
      plusPanelOpen: false,
      playedVoice: loadPlayedVoice(),
      revealedTranscripts: loadRevealedTranscripts(),
      lastSeenMessageId: loadLastSeenMessageId(),
      emojiCatalog: EMOJI_BY_NAME,
      recentEmojis: loadRecentEmojis(),
    };
  },

  computed: {
    titleText() {
      if (this.presence.kind === "recording") return "语音中";
      if (this.presence.kind === "sending") return "对方正在发送消息...";
      if (this.presence.kind === "typing") return "对方正在输入...";
      return this.herName;
    },

    emojiList() {
      return GENERIC_EMOJIS;
    },

    recentEmojiList() {
      return this.recentEmojis
        .filter((name) => this.emojiCatalog[name])
        .slice(0, 8)
        .map((name) => this.emojiCatalog[name]);
    },

    timelineItems() {
      const items = [];
      let lastRenderedAt = null;
      const sorted = [...this.messages].sort((a, b) => {
        const ta = new Date(a.createdAt || a.time || 0).getTime();
        const tb = new Date(b.createdAt || b.time || 0).getTime();
        return ta - tb;
      });

      for (const message of sorted) {
        const t = new Date(message.createdAt || message.time || new Date()).getTime();
        if (Number.isFinite(t)) {
          const needTime =
            !lastRenderedAt ||
            t - lastRenderedAt > 5 * 60_000 ||
            !sameDay(new Date(t), new Date(lastRenderedAt));
          if (needTime) {
            items.push({
              kind: "time",
              key: `time_${message.id}_${t}`,
              text: formatWechatTime(new Date(t)),
            });
            lastRenderedAt = t;
          }
        }

        items.push({
          kind: "message",
          key: `msg_${message.id}`,
          message,
        });
      }

      for (const tip of this.systemTips.slice(-5)) {
        items.push({
          kind: "system",
          key: `tip_${tip.id}`,
          text: tip.text,
        });
      }

      return items;
    },
  },

  watch: {
    messages: {
      deep: true,
      handler() {
        this.scrollBottomSoon();
      },
    },
    systemTips() {
      this.scrollBottomSoon();
    },
    feedbackOpen(open) {
      if (open) {
        nextTick(() => this.$refs.feedbackDetailEl?.focus());
      }
    },
  },

  async mounted() {
    registerServiceWorker();
    await this.loadConfig();
    await this.loadHistory();
    this.connectEvents();
    // 触屏设备不自动聚焦:iOS 会弹键盘顶起视口,干扰开局追底
    if (!window.matchMedia("(pointer: coarse)").matches) this.$refs.inputEl?.focus();
    const focusedUnread = await this.focusInitialUnreadOrHash();
    this.initializing = false;
    if (!focusedUnread) this.jumpToBottom();
    const start = Date.now();
    const pinTick = () => {
      if (this.pinnedToBottom) this.scrollBottomNow();
      if (Date.now() - start < 4000) requestAnimationFrame(pinTick);
    };
    requestAnimationFrame(pinTick);
    this.setupKeyboardAdapt();
    this.setupNetworkRecovery();
    this.maybeShowInstallGuide();
    // 禁掉 contenteditable 里图片的缩放手柄(Firefox)——表情不允许被拖大
    try { document.execCommand("enableObjectResizing", false, "false"); } catch { /* 浏览器不支持时忽略 */ }
  },

  beforeUnmount() {
    if (this.eventSource) this.eventSource.close();
    if (this.currentAudio) this.currentAudio.pause();
    clearTimeout(this.sessionSyncTimer);
    clearTimeout(this.installGuideTimer);
    clearInterval(this.clientPresenceTimer);
    for (const cleanup of this.networkRecoveryCleanup) cleanup();
  },

  methods: {
    maybeShowInstallGuide() {
      if (!isIosDevice() || isStandaloneApp() || !window.isSecureContext) return;
      let dismissedAt = 0;
      try {
        dismissedAt = Number(localStorage.getItem("installGuideDismissedAt") || 0);
      } catch {
        dismissedAt = 0;
      }
      if (Date.now() - dismissedAt < 6 * 60 * 60_000) return;
      this.installGuideTimer = setTimeout(() => {
        this.installGuideOpen = true;
      }, 650);
    },

    dismissInstallGuide() {
      this.installGuideOpen = false;
      try {
        localStorage.setItem("installGuideDismissedAt", String(Date.now()));
      } catch {
        // 无痕模式不允许存储时，下次进入仍会再次提示。
      }
    },

    async loadConfig() {
      try {
        const c = await fetch("/api/config").then((r) => r.json());
        this.herName = c.herName || "对方";
        this.meName = c.meName || "我";
      } catch (e) {
        this.addSystemTip("配置加载失败: " + e.message);
      }
    },

    async loadHistory() {
      try {
        // 同时读取当前会话和归档记录的末尾，让新对话接在已有上下文之后。
        const [session, archive] = await Promise.all([
          fetch("/api/history?limit=300").then((r) => r.json()),
          fetch("/api/archive?limit=60").then((r) => r.json()).catch(() => ({ messages: [] })),
        ]);
        const archiveMessages = archive.messages || [];
        if (archiveMessages.length) {
          this.oldestArchiveTime = archiveMessages[0].time || archiveMessages[0].createdAt || "";
        } else {
          this.archiveExhausted = true;
        }
        this.replaceMessages([...archiveMessages, ...(session.messages || [])]);
      } catch (e) {
        this.addSystemTip("聊天记录加载失败: " + e.message);
      }
    },

    async loadOlderArchive() {
      if (this.loadingOlder || this.archiveExhausted || !this.oldestArchiveTime) return;
      this.loadingOlder = true;
      const el = this.$refs.chatEl;
      const prevHeight = el ? el.scrollHeight : 0;
      const prevTop = el ? el.scrollTop : 0;
      try {
        const data = await fetch(`/api/archive?limit=80&before=${encodeURIComponent(this.oldestArchiveTime)}`).then((r) => r.json());
        const list = data.messages || [];
        if (!list.length) {
          this.archiveExhausted = true;
          return;
        }
        this.oldestArchiveTime = list[0].time || list[0].createdAt || this.oldestArchiveTime;
        this.mergeMessages(list, { countUnseen: false });
        // 预置内容后把视口钉回原来看到的那条消息
        await nextTick();
        if (el) el.scrollTop = el.scrollHeight - prevHeight + prevTop;
      } catch (e) {
        this.addSystemTip("加载更早的聊天失败: " + e.message);
      } finally {
        this.loadingOlder = false;
      }
    },

    connectEvents() {
      if (this.eventSource) this.eventSource.close();

      const es = new EventSource("/api/events");
      this.eventSource = es;

      const markConnected = () => {
        if (this.eventSource !== es) return;
        this.clearSyncReconnectTip();
        this.scheduleSessionSync("sse_connected", 80);
      };

      es.onopen = markConnected;

      es.addEventListener("sync:hello", (event) => {
        const data = parseEventData(event);
        this.clientId = data.clientId || this.clientId;
        if (data.presence) this.presence = normalizePresence(data.presence);
        if (data.appStatus) this.appStatus = normalizeAppStatus(data.appStatus);
        this.startClientPresenceHeartbeat();
        markConnected();
      });

      es.addEventListener("presence", (event) => {
        this.presence = normalizePresence(parseEventData(event));
      });

      es.addEventListener("app:status", (event) => {
        this.appStatus = normalizeAppStatus(parseEventData(event));
      });

      es.addEventListener("session:append", (event) => {
        const data = parseEventData(event);
        this.mergeMessages(data.messages || []);
      });

      es.addEventListener("session:clear", () => {
        // 只清当前会话；归档记录属于历史事实，保留在页面上。
        this.messages = this.messages.filter((m) => m.source === "archive");
        this.presence = { kind: "idle", updatedAt: new Date().toISOString() };
        this.unseenCount = 0;
        this.lastSeenMessageId = "";
        try { localStorage.removeItem("lastSeenMessageId"); } catch {}
      });

      es.onerror = () => {
        if (this.eventSource !== es) return;
        this.pendingSessionSync = true;
        if (!this.syncReconnectTipId || !this.systemTips.some((tip) => tip.id === this.syncReconnectTipId)) {
          this.syncReconnectTipId = this.addSystemTip("实时同步断开，正在自动重连");
        }
      };
    },

    setupNetworkRecovery() {
      for (const cleanup of this.networkRecoveryCleanup) cleanup();
      this.networkRecoveryCleanup = [];

      const add = (target, type, handler) => {
        target.addEventListener(type, handler);
        this.networkRecoveryCleanup.push(() => target.removeEventListener(type, handler));
      };

      add(window, "online", () => this.scheduleSessionSync("online", 50));
      add(window, "focus", () => {
        this.postClientPresence();
        this.scheduleSessionSync("focus", 200);
      });
      add(window, "blur", () => this.postClientPresence());
      add(window, "pageshow", () => this.scheduleSessionSync("pageshow", 50));
      add(document, "visibilitychange", () => {
        this.postClientPresence();
        if (document.visibilityState === "visible") this.scheduleSessionSync("visible", 100);
      });
    },

    startClientPresenceHeartbeat() {
      clearInterval(this.clientPresenceTimer);
      this.postClientPresence();
      this.clientPresenceTimer = setInterval(() => this.postClientPresence(), 10_000);
    },

    postClientPresence() {
      if (!this.clientId) return;
      fetch("/api/client-presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: this.clientId,
          deviceId: this.deviceId,
          focused: document.hasFocus(),
          visible: document.visibilityState === "visible",
        }),
      }).catch(() => {});
    },

    scheduleSessionSync(reason = "sync", delay = 100) {
      clearTimeout(this.sessionSyncTimer);
      this.sessionSyncTimer = setTimeout(() => {
        this.sessionSyncTimer = null;
        this.syncCurrentSession(reason);
      }, delay);
    },

    async syncCurrentSession(reason = "sync") {
      if (this.syncingSession) {
        this.pendingSessionSync = true;
        return;
      }

      this.syncingSession = true;
      this.pendingSessionSync = false;
      try {
        const resp = await fetch(`/api/history?limit=300&_=${Date.now()}`, { cache: "no-store" });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data.error || `会话同步失败 ${resp.status}`);
        this.replaceSessionMessages(data.messages || []);
      } catch (e) {
        // 断网期间保持现有消息，不打断用户；EventSource/online/focus 会再次触发同步。
        if (navigator.onLine) console.debug?.("session sync failed", reason, e);
      } finally {
        this.syncingSession = false;
        if (this.pendingSessionSync) this.scheduleSessionSync("pending", 250);
      }
    },

    replaceMessages(list) {
      const map = new Map();
      for (const message of list) {
        const normalized = normalizeClientMessage(message);
        map.set(normalized.id, normalized);
      }
      this.messages = [...map.values()];
      this.recomputeUnread();
    },

    replaceSessionMessages(list, { countUnseen = true } = {}) {
      const oldMap = new Map(this.messages.map((m) => [m.id, m]));
      const serverIds = new Set();
      const mergedSession = [];
      let newFromHer = 0;

      for (const message of list) {
        const incoming = normalizeClientMessage(message);
        serverIds.add(incoming.id);
        const old = oldMap.get(incoming.id);
        if (!old && incoming.sender === "her" && incoming.source !== "archive") newFromHer += 1;
        mergedSession.push({
          ...(old || {}),
          ...incoming,
          localAudioUrl: old?.localAudioUrl || incoming.localAudioUrl || "",
          meta: { ...(old?.meta || {}), ...(incoming.meta || {}) },
        });
      }

      const next = new Map();
      for (const message of this.messages) {
        const keepLocalUserDraft =
          message.sender === "me" &&
          !serverIds.has(message.id) &&
          (message.status === "sending" || message.status === "failed");
        if (message.source === "archive" || keepLocalUserDraft) next.set(message.id, message);
      }
      for (const message of mergedSession) next.set(message.id, message);

      this.messages = [...next.values()];
      if (countUnseen && newFromHer) this.updateSeenAfterIncoming();
    },

    mergeMessages(list, { countUnseen = true } = {}) {
      if (!Array.isArray(list) || !list.length) return;
      const map = new Map(this.messages.map((m) => [m.id, m]));
      let newFromHer = 0;

      for (const message of list) {
        const incoming = normalizeClientMessage(message);
        const old = map.get(incoming.id);
        if (!old && incoming.sender === "her" && incoming.source !== "archive") newFromHer += 1;
        map.set(incoming.id, {
          ...(old || {}),
          ...incoming,
          localAudioUrl: old?.localAudioUrl || incoming.localAudioUrl || "",
          meta: { ...(old?.meta || {}), ...(incoming.meta || {}) },
        });
      }

      this.messages = [...map.values()];
      if (countUnseen && newFromHer) this.updateSeenAfterIncoming();
    },

    updateSeenAfterIncoming() {
      if (this.pinnedToBottom && this.isPageActive()) {
        this.markSeenAtBottom();
      } else {
        this.recomputeUnread();
      }
    },

    isPageActive() {
      return document.visibilityState === "visible" && document.hasFocus();
    },

    runtimePersonaMessages() {
      return [...this.messages]
        .filter((message) => message.sender === "her" && message.source !== "archive")
        .sort((a, b) => new Date(a.createdAt || a.time || 0) - new Date(b.createdAt || b.time || 0));
    },

    recomputeUnread() {
      const messages = this.runtimePersonaMessages();
      if (!messages.length) {
        this.unseenCount = 0;
        return;
      }
      if (!this.lastSeenMessageId) {
        this.unseenCount = 0;
        return;
      }
      const index = messages.findIndex((message) => message.id === this.lastSeenMessageId);
      this.unseenCount = index >= 0 ? messages.length - index - 1 : messages.length;
    },

    markSeenAtBottom() {
      const last = this.runtimePersonaMessages().at(-1);
      if (!last) {
        this.unseenCount = 0;
        return;
      }
      this.lastSeenMessageId = last.id;
      this.unseenCount = 0;
      try { localStorage.setItem("lastSeenMessageId", last.id); } catch {}
    },

    async focusInitialUnreadOrHash() {
      await nextTick();
      const hashId = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("message");
      if (hashId && await this.focusMessageById(hashId)) return true;
      const messages = this.runtimePersonaMessages();
      if (!this.lastSeenMessageId) {
        this.markSeenAtBottom();
        return false;
      }
      const index = messages.findIndex((message) => message.id === this.lastSeenMessageId);
      const firstUnread = index >= 0 ? messages[index + 1] : messages[0];
      if (!firstUnread) return false;
      this.pinnedToBottom = false;
      this.recomputeUnread();
      return this.focusMessageById(firstUnread.id);
    },

    async focusMessageById(id) {
      if (!id) return false;
      await nextTick();
      const element = this.$refs.chatEl?.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (!element) return false;
      this.pinnedToBottom = false;
      element.scrollIntoView({ block: "center" });
      return true;
    },

    textParts(text) {
      return String(text || "")
        .split(/(\[[^\]]{1,8}\])/g)
        .filter(Boolean)
        .map((part) => {
          const m = /^\[([^\]]+)\]$/.exec(part);
          if (!m) return { text: part };
          const info = this.emojiCatalog[m[1]];
          if (info) return { text: part, symbol: info.symbol };
          return { text: part, emoji: true };
        });
    },

    voiceDurationText(message) {
      return `${Math.max(1, Math.round(message.duration || estimateClientDuration(message.text || message.transcript)))}''`;
    },

    isTranscriptVisible(message) {
      return Boolean(message?.transcript && this.revealedTranscripts[message.id]);
    },

    toggleTranscript(message) {
      if (!message?.id || !message.transcript) return;
      const next = { ...this.revealedTranscripts };
      if (next[message.id]) delete next[message.id];
      else next[message.id] = 1;
      this.revealedTranscripts = next;
      try {
        localStorage.setItem("revealedVoiceTranscriptIds", JSON.stringify(Object.keys(next).slice(-400)));
      } catch {}
    },

    async sendText(overrideText = "") {
      const text = String(overrideText || this.draft || "").trim();
      if (!text || this.sending) return;
      this.clearEditor();
      this.closePanels();
      this.jumpToBottom();
      await this.sendMessage(text, "text");
    },

    async sendMessage(text, inputType = "text", localMessage = null) {
      if (!text || this.sending) return;

      this.sending = true;
      const local = normalizeClientMessage(localMessage || {
        id: `local_${Date.now()}_${Math.random().toString(36).slice(2)}`,
        sender: "me",
        type: inputType === "voice" ? "voice" : "text",
        text,
        transcript: inputType === "voice" ? text : "",
        duration: inputType === "voice" ? estimateClientDuration(text) : 0,
        createdAt: new Date().toISOString(),
        source: "user",
        status: "sending",
      });
      this.mergeMessages([local]);

      try {
        const resp = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text,
            inputType,
            clientMessageId: local.id,
          }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || `请求失败 ${resp.status}`);

        if (data.user) {
          this.mergeMessages([{ ...data.user, status: "sent" }]);
        }
        // 回复音频不在这里本地播放；由服务端按 Agent 决策延迟后通过 SSE 广播。
      } catch (e) {
        const current = this.messages.find((m) => m.id === local.id);
        if (current?.status !== "sent") this.mergeMessages([{ ...local, status: "failed" }]);
        this.scheduleSessionSync("send_error_reconcile", 1200);
        this.addSystemTip(e.message);
      } finally {
        this.sending = false;
        this.$refs.inputEl?.focus();
      }
    },

    async retryMessage(message) {
      if (!message || this.sending) return;
      const text = String(message.transcript || message.text || "").trim();
      if (!text) return this.addSystemTip("这条消息没有内容，不能重发");
      const inputType = message.type === "voice" ? "voice" : "text";
      this.sending = true;
      this.mergeMessages([{ ...message, status: "sending" }]);
      try {
        const resp = await fetch("/api/retry-message", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messageId: message.id }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          if (resp.status === 404) {
            this.sending = false;
            await this.sendMessage(text, inputType, {
              ...message,
              status: "sending",
              createdAt: message.createdAt || new Date().toISOString(),
            });
            return;
          }
          throw new Error(data.error || `重发失败 ${resp.status}`);
        }
        if (data.user) this.mergeMessages([{ ...data.user, status: "sent" }]);
      } catch (e) {
        const current = this.messages.find((m) => m.id === message.id);
        if (current?.status !== "sent") this.mergeMessages([{ ...message, status: "failed" }]);
        this.scheduleSessionSync("retry_error_reconcile", 1200);
        this.addSystemTip(e.message);
      } finally {
        this.sending = false;
        this.$refs.inputEl?.focus();
      }
    },

    async playVoice(message) {
      try {
        if (this.currentAudio) {
          this.currentAudio.pause();
          this.currentAudio = null;
        }
        this.playingVoiceId = message.id;
        this.markVoicePlayed(message.id);

        let url = message.localAudioUrl || audioCache.get(message.id || message.text);
        if (!url) {
          if (!message.mediaUrl) throw new Error("原始语音资源不可用");
          url = message.mediaUrl;
          audioCache.set(message.id || message.text, url);
        }

        await this.startAudioPlayback(url, message);
      } catch (e) {
        this.playingVoiceId = "";
        this.addSystemTip("语音失败: " + e.message);
      }
    },

    async startAudioPlayback(url, message) {
      const audio = new Audio(url);
      this.currentAudio = audio;
      audio.onended = () => {
        if (this.playingVoiceId === message.id) this.playingVoiceId = "";
      };
      audio.onerror = () => {
        if (this.playingVoiceId === message.id) this.playingVoiceId = "";
      };
      await audio.play();
    },

    async quickFeedback(message, kind, detail) {
      await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: message.id, kind, detail, message }),
      }).catch(() => {});
      this.addSystemTip("已记住这条反馈");
    },

    openFeedback(message) {
      this.currentFeedbackMessage = message;
      this.feedbackKind = "说话不像";
      this.feedbackDetail = "";
      this.feedbackOpen = true;
    },

    closeFeedback() {
      this.currentFeedbackMessage = null;
      this.feedbackOpen = false;
    },

    async submitFeedback() {
      if (!this.currentFeedbackMessage) return this.closeFeedback();

      await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messageId: this.currentFeedbackMessage.id,
          kind: this.feedbackKind,
          detail: this.feedbackDetail.trim(),
          message: this.currentFeedbackMessage,
        }),
      }).catch(() => {});

      this.closeFeedback();
      this.addSystemTip("记住了,后面会按这个改");
    },

    addSystemTip(text) {
      const tip = {
        id: `tip_${Date.now()}_${Math.random().toString(36).slice(2)}`,
        text: String(text || ""),
      };
      this.systemTips.push(tip);
      if (this.systemTips.length > 20) this.systemTips.splice(0, this.systemTips.length - 20);
      return tip.id;
    },

    removeSystemTip(id) {
      if (!id) return;
      const idx = this.systemTips.findIndex((tip) => tip.id === id);
      if (idx >= 0) this.systemTips.splice(idx, 1);
    },

    clearSyncReconnectTip() {
      if (!this.syncReconnectTipId) return;
      this.removeSystemTip(this.syncReconnectTipId);
      this.syncReconnectTipId = "";
    },

    scrollBottomSoon(force = false) {
      nextTick(() => {
        if (force || this.pinnedToBottom) this.scrollBottomNow();
      });
    },

    scrollBottomNow() {
      const el = this.$refs.chatEl;
      if (el) el.scrollTop = el.scrollHeight;
    },

    onChatScroll() {
      const el = this.$refs.chatEl;
      if (!el) return;
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      // 只有用户主动上滑才解除钉底;图片/字体加载把内容撑高导致的"距底变远"不算离开
      const scrolledUp = el.scrollTop < this.lastScrollTop - 1;
      this.lastScrollTop = el.scrollTop;
      if (near) {
        this.pinnedToBottom = true;
        if (!this.initializing) this.markSeenAtBottom();
      } else if (scrolledUp) {
        this.pinnedToBottom = false;
      }
      if (el.scrollTop < 60 && !near && scrolledUp) this.loadOlderArchive();
    },

    jumpToBottom() {
      this.pinnedToBottom = true;
      this.scrollBottomNow();
      this.markSeenAtBottom();
    },

    onMediaLoad() {
      if (this.pinnedToBottom) this.scrollBottomNow();
    },

    toggleEmojiPanel() {
      if (this.emojiPanelOpen) {
        // 面板打开时按钮显示键盘图标，点击后收起面板并恢复键盘。
        this.emojiPanelOpen = false;
        this.$refs.inputEl?.focus();
        return;
      }
      this.emojiPanelOpen = true;
      this.plusPanelOpen = false;
      this.$refs.inputEl?.blur();
      this.scrollBottomSoon();
    },

    togglePlusPanel() {
      this.plusPanelOpen = !this.plusPanelOpen;
      this.emojiPanelOpen = false;
      if (this.plusPanelOpen) this.$refs.inputEl?.blur();
      this.scrollBottomSoon();
    },

    openChatInfo() {
      window.location.assign("/chat-info.html");
    },

    onInputPointerDown() {
      const panelsWereOpen = this.emojiPanelOpen || this.plusPanelOpen;
      this.closePanels();
      // 只有面板开着(布局将跳动、自然聚焦会被吞)才手动补 focus;
      // 程序化 focus 后 WebKit 会把光标丢到开头,必须手动移回末尾
      if (panelsWereOpen) {
        const el = this.$refs.inputEl;
        el?.focus();
        placeCaretAtEnd(el);
      }
    },

    setupKeyboardAdapt() {
      // 键盘/工具栏遮挡的最终事实是 visualViewport.height。不做 innerHeight 差值推算
      // 部分 iOS WebView 弹出键盘时 innerHeight 也会缩小，差值可能保持为 0，
      // 直接把 --vvh 写成可视视口高度,移动端 .phone 高度绑定它。
      const vv = window.visualViewport;
      if (!vv) return;
      const apply = () => {
        document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
        if (window.scrollY || vv.offsetTop) window.scrollTo(0, 0);
        if (this.pinnedToBottom) this.scrollBottomNow();
      };
      vv.addEventListener("resize", apply);
      vv.addEventListener("scroll", apply);
      apply();
    },

    closePanels() {
      this.emojiPanelOpen = false;
      this.plusPanelOpen = false;
    },

    insertEmoji(name) {
      const el = this.$refs.inputEl;
      if (!el) return;
      // 删空后 contenteditable 会残留 <br>/空标签，不清掉会让新表情换行。
      if (el.innerHTML && !serializeEditor(el).trim()) el.innerHTML = "";
      // 触屏设备不抢焦点，避免系统键盘把表情面板顶掉。
      const finePointer = !window.matchMedia("(pointer: coarse)").matches;
      if (finePointer) el.focus();
      const info = this.emojiCatalog[name];
      if (info) {
        if (finePointer) document.execCommand("insertText", false, info.symbol);
        else el.appendChild(document.createTextNode(info.symbol));
        this.rememberRecentEmoji(name);
      }
      this.syncDraft();
    },

    pressFeedback(e) {
      // pointerdown.prevent 防止按钮抢输入框焦点,但也会杀掉 :active 按压态(iOS 尤其),手动补
      const btn = e.currentTarget;
      btn.classList.add("pressed");
      const clear = () => btn.classList.remove("pressed");
      btn.addEventListener("pointerup", clear, { once: true });
      btn.addEventListener("pointercancel", clear, { once: true });
      btn.addEventListener("pointerleave", clear, { once: true });
    },

    rememberRecentEmoji(name) {
      this.recentEmojis = [name, ...this.recentEmojis.filter((n) => n !== name)].slice(0, 16);
      try {
        localStorage.setItem("recentEmojis", JSON.stringify(this.recentEmojis));
      } catch {
        // localStorage 不可用时最近使用只在本次会话内生效
      }
    },

    backspaceEditor() {
      const el = this.$refs.inputEl;
      if (!el) return;
      const finePointer = !window.matchMedia("(pointer: coarse)").matches;
      if (finePointer && document.activeElement === el) {
        document.execCommand("delete");
      } else {
        const last = el.lastChild;
        if (!last) return;
        if (last.nodeType === Node.TEXT_NODE && [...last.textContent].length > 1) {
          last.textContent = [...last.textContent].slice(0, -1).join("");
        } else {
          last.remove();
        }
      }
      if (el.innerHTML && !serializeEditor(el).trim()) el.innerHTML = "";
      this.syncDraft();
    },

    syncDraft() {
      this.draft = serializeEditor(this.$refs.inputEl);
    },

    pastePlain(e) {
      const text = (e.clipboardData || window.clipboardData)?.getData("text/plain") || "";
      if (text) document.execCommand("insertText", false, text);
      this.syncDraft();
    },

    clearEditor() {
      const el = this.$refs.inputEl;
      if (el) el.innerHTML = "";
      this.draft = "";
    },

    async resetHer() {
      if (!window.confirm("确定完全重置人物运行状态？会清空新对话、内心状态和待发送计划，并从原始聊天最后阶段重新建立基线；原始记录和人物私有资料保留。")) return;
      try {
        const resp = await fetch("/api/persona/reset", { method: "POST" });
        if (!resp.ok) throw new Error(`重置失败 ${resp.status}`);
        this.closePanels();
        this.addSystemTip("已从原始记录重新建立运行基线");
      } catch (e) {
        this.addSystemTip(e.message);
      }
    },

    voiceBubbleWidth(message) {
      const seconds = Math.max(1, Math.round(message.duration || estimateClientDuration(message.text || message.transcript)));
      return `${Math.min(230, 88 + seconds * 7)}px`;
    },

    isVoiceUnread(message) {
      return message.sender === "her"
        && message.type === "voice"
        && message.source !== "archive"
        && !this.playedVoice[message.id];
    },

    markVoicePlayed(id) {
      if (!id || this.playedVoice[id]) return;
      this.playedVoice[id] = 1;
      try {
        localStorage.setItem("playedVoiceIds", JSON.stringify(Object.keys(this.playedVoice).slice(-400)));
      } catch {
        // localStorage 不可用时忽略,红点只在本次会话内生效
      }
    },
  },
}).mount("#app");

function loadPlayedVoice() {
  try {
    const arr = JSON.parse(localStorage.getItem("playedVoiceIds") || "[]");
    return Object.fromEntries(arr.map((id) => [id, 1]));
  } catch {
    return {};
  }
}

function loadRecentEmojis() {
  try {
    const arr = JSON.parse(localStorage.getItem("recentEmojis") || "[]");
    return Array.isArray(arr) ? arr.filter((n) => typeof n === "string") : [];
  } catch {
    return [];
  }
}

function loadRevealedTranscripts() {
  try {
    const ids = JSON.parse(localStorage.getItem("revealedVoiceTranscriptIds") || "[]");
    return Object.fromEntries((Array.isArray(ids) ? ids : []).map((id) => [id, 1]));
  } catch {
    return {};
  }
}

function loadLastSeenMessageId() {
  try {
    return localStorage.getItem("lastSeenMessageId") || "";
  } catch {
    return "";
  }
}

// 把 contenteditable 输入框序列化回纯文本。
function serializeEditor(el) {
  if (!el) return "";
  let out = "";
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent;
      return;
    }
    if (node.nodeName === "IMG") {
      out += node.dataset?.token || node.alt || "";
      return;
    }
    if (node.nodeName === "BR") return;
    node.childNodes?.forEach(walk);
  };
  el.childNodes.forEach(walk);
  return out;
}

function placeCaretAtEnd(el) {
  if (!el) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
}

function insertNodeAtCaret(container, node) {
  const sel = window.getSelection();
  if (sel && sel.rangeCount && container.contains(sel.anchorNode)) {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }
  container.appendChild(node);
  const range = document.createRange();
  range.selectNodeContents(container);
  range.collapse(false);
  sel?.removeAllRanges();
  sel?.addRange(range);
}

function parseEventData(event) {
  try {
    return JSON.parse(event.data || "{}");
  } catch {
    return {};
  }
}

function normalizePresence(value) {
  const kind = ["idle", "typing", "recording", "sending"].includes(value?.kind) ? value.kind : "idle";
  return {
    ...value,
    kind,
    updatedAt: value?.updatedAt || new Date().toISOString(),
  };
}

function normalizeAppStatus(value) {
  return {
    kind: value?.kind === "error" ? "error" : "ready",
    message: String(value?.message || ""),
    updatedAt: value?.updatedAt || new Date().toISOString(),
  };
}

function normalizeClientMessage(message) {
  const createdAt = message.createdAt || message.time || new Date().toISOString();
  return {
    id: message.id || `local_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    createdAt,
    time: message.time || createdAt,
    sender: message.sender || "her",
    type: message.type || "text",
    text: message.text || "",
    transcript: message.transcript || "",
    mediaUrl: message.mediaUrl || "",
    mediaSrc: message.mediaSrc || "",
    duration: Number(message.duration || 0),
    status: message.status || "sent",
    source: message.source || "ai",
    localAudioUrl: message.localAudioUrl || "",
    meta: message.meta || {},
  };
}

function formatWechatTime(d) {
  const now = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (sameDay(d, now)) return hm;

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return `昨天 ${hm}`;

  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function estimateClientDuration(text) {
  return Math.max(2, Math.min(18, Math.round(String(text || "").length / 4 + 1)));
}

function getDeviceId() {
  const storageKey = "clone-chat-device-id";
  let value = localStorage.getItem(storageKey) || "";
  if (/^[a-zA-Z0-9_-]{3,80}$/.test(value)) return value;
  value = `device_${crypto.randomUUID?.() || `${Date.now()}_${Math.random().toString(36).slice(2)}`}`
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 80);
  localStorage.setItem(storageKey, value);
  return value;
}

function registerServiceWorker() {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}

function isIosDevice() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandaloneApp() {
  return navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
}
