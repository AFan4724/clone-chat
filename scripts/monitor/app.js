import {
  BoxRenderable,
  MacOSScrollAccel,
  RenderableEvents,
  ScrollBoxRenderable,
  StyledText,
  TextRenderable,
  brightBlack,
  cyan,
  createCliRenderer,
  green,
  magenta,
  red,
  white,
  yellow,
} from "@opentui/core";
import { createMonitorStore } from "./store.js";
import {
  FILTERS,
  PRESENCE_TEXT,
  VIEWS,
  buildLogRows,
  buildProactiveRows,
  buildRawRows,
  buildTraceInspectorRows,
  buildTranscriptRows,
  clamp,
  fmtMs,
  fmtTime,
  isNoReply,
  safeString,
  traceStatus,
  traceSummary,
} from "./format.js";

const DEFAULT_PORT = Number(process.env.PORT || 3000);
const DEFAULT_SCROLL_SPEED = Math.max(
  0.001,
  Number(process.env.MONITOR_SCROLL_SPEED || 3) || 3,
);
const USE_SCROLL_ACCELERATION =
  String(process.env.MONITOR_SCROLL_ACCELERATION || "").toLowerCase() === "true";

const COLORS = {
  red,
  green,
  yellow,
  cyan,
  magenta,
  blue: cyan,
  gray: brightBlack,
  white,
};

export class FixedSpeedScroll {
  constructor(speed = DEFAULT_SCROLL_SPEED) {
    this.speed = Math.max(0.001, Number(speed) || DEFAULT_SCROLL_SPEED);
  }

  tick() {
    return this.speed;
  }

  reset() {}
}

function createScrollAcceleration() {
  return USE_SCROLL_ACCELERATION
    ? new MacOSScrollAccel()
    : new FixedSpeedScroll(DEFAULT_SCROLL_SPEED);
}

function colorChunk(value, color = "white", dim = false) {
  const paint = dim ? brightBlack : COLORS[color] || white;
  return paint(String(value ?? ""));
}

function renderRows(rows = []) {
  const chunks = [];
  rows.forEach((row, index) => {
    chunks.push(colorChunk(row.text, row.color, row.dim));
    if (index < rows.length - 1) chunks.push(white("\n"));
  });
  return new StyledText(chunks);
}

function focusListForView(view) {
  if (view === "logs") return ["log"];
  if (view === "context") return ["session", "inner"];
  if (view === "raw") return ["runs", "raw"];
  if (view === "transcript") return ["runs", "transcript"];
  if (view === "proactive") return ["proactive"];
  return ["runs", "transcript", "log"];
}

function formatRun(trace) {
  const status = traceStatus(trace);
  const attempts = (trace.attempts || []).length;
  const duration = fmtMs(trace.durationMs || 0);
  const user = safeString(trace.userText || "").replace(/\s+/g, " ").trim();
  const summary = traceSummary(trace);
  const mode = String(trace.mode || "reply").padEnd(9).slice(0, 9);
  const head = `${status.icon} ${fmtTime(trace.createdAt)} ${mode} ${duration}/${attempts || 0}`;
  return new StyledText([
    colorChunk(head, status.color),
    white(` ${user} → `),
    colorChunk(summary, isNoReply(trace) ? "red" : "green"),
  ]);
}

function formatSessionRows(monitorStore) {
  return monitorStore.state.session.map((message) => ({
    text: `${fmtTime(message.createdAt)} ${message.sender === "me" ? "我" : "对方"} ${
      message.type === "voice"
        ? `[语音]${message.transcript || message.text}(${message.duration}s)`
        : `${message.type === "text" ? "" : `[${message.type}]`}${message.text || ""}`
    }`,
    color: message.sender === "me" ? "cyan" : "green",
  }));
}

function formatInnerRows(monitorStore) {
  const inner = monitorStore.state.inner;
  const rows = [];
  const transitionMs = new Date(inner?.attentionTransitionAt || "").getTime();
  const transitionReached = Number.isFinite(transitionMs) && transitionMs <= Date.now();
  const effectiveAttentionMode = transitionReached
    ? (inner?.attentionTargetMode || inner?.attentionMode)
    : inner?.attentionMode;
  if (inner?.innerState) rows.push({ text: inner.innerState, color: "gray" });
  if (inner?.lifeState) {
    rows.push({ text: "", color: "gray" });
    rows.push({ text: `生活轨迹  ${inner.lifeState}`, color: "cyan" });
    rows.push({
      text: `消息注意力  ${effectiveAttentionMode === "away" ? "暂不关注" : "可能及时关注"} · 至 ${fmtTime(inner.attentionUntil)}`,
      color: effectiveAttentionMode === "away" ? "yellow" : "green",
    });
    if (!transitionReached && inner.attentionTargetMode && inner.attentionTargetMode !== inner.attentionMode) {
      rows.push({
        text: `计划过渡  ${fmtTime(inner.attentionTransitionAt)} → ${inner.attentionTargetMode === "away" ? "暂不关注" : "可能及时关注"}`,
        color: "yellow",
      });
    }
    if (inner.lifeEpisode?.startedAt) {
      rows.push({ text: `生活片段  ${fmtTime(inner.lifeEpisode.startedAt)} 开始 · ${inner.lifeEpisode.id || ""}`, color: "gray" });
      if (inner.lifeEpisode.basis) {
        rows.push({ text: `片段依据  ${inner.lifeEpisode.basis} [${inner.lifeEpisode.certainty || "inferred"}]`, color: "gray" });
      }
    }
    for (const episode of (inner.lifeEpisodes || []).slice(-3)) {
      rows.push({
        text: `已完成片段  ${fmtTime(episode.startedAt)}–${fmtTime(episode.endedAt)} · ${episode.summary || ""} [${episode.certainty || "inferred"}]`,
        color: "gray",
      });
    }
  }
  for (const journal of inner?.journal || []) {
    rows.push({ text: `${fmtTime(journal.time)} ${journal.event || ""}`, color: "white" });
  }
  return rows;
}

function isAtBottom(pane) {
  const max = Math.max(0, pane.scrollHeight - pane.viewport.height);
  return pane.scrollTop >= max - 1;
}

function stopKey(key) {
  key.preventDefault();
  key.stopPropagation();
}

export function createMonitorUi({
  renderer,
  monitorStore,
  port = DEFAULT_PORT,
  onExit = () => {},
}) {
  const state = {
    view: "overview",
    filterIdx: 0,
    selected: 0,
    fullInfo: false,
    rawJson: false,
    help: false,
    focus: "runs",
    logFollow: true,
  };
  let closed = false;
  let refreshTimer = null;
  let unsubscribe = () => {};

  const root = new BoxRenderable(renderer, {
    id: "monitor-root",
    width: "100%",
    height: "100%",
    flexDirection: "column",
    backgroundColor: "#111827",
  });
  const statusBar = new TextRenderable(renderer, {
    id: "monitor-status",
    width: "100%",
    height: 1,
    flexShrink: 0,
    truncate: true,
    content: "",
    fg: "#e5e7eb",
    bg: "#111827",
  });
  const body = new BoxRenderable(renderer, {
    id: "monitor-body",
    width: "100%",
    flexGrow: 1,
    position: "relative",
    backgroundColor: "#111827",
  });
  const footer = new TextRenderable(renderer, {
    id: "monitor-footer",
    width: "100%",
    height: 1,
    flexShrink: 0,
    truncate: true,
    content: "",
    fg: "#6b7280",
    bg: "#111827",
  });
  root.add(statusBar);
  root.add(body);
  root.add(footer);
  renderer.root.add(root);

  const panes = {};

  function focusPane(key) {
    if (state.help && key !== "help") return;
    const pane = panes[key]?.pane;
    if (!pane) return;
    state.focus = key;
    pane.focus();
    updateChrome();
    renderer.requestRender();
  }

  function bindPaneFocus(pane, key) {
    pane.onMouseDown = () => focusPane(key);
    pane.onMouseScroll = () => {
      focusPane(key);
      queueMicrotask(() => {
        if (key === "log") state.logFollow = isAtBottom(pane);
        updateChrome();
        renderer.requestRender();
      });
    };
    pane.on(RenderableEvents.FOCUSED, () => {
      if (!state.help || key === "help") state.focus = key;
      updateChrome();
    });
  }

  function createPane(key, title, { sticky = false } = {}) {
    const pane = new ScrollBoxRenderable(renderer, {
      id: `pane-${key}`,
      position: "absolute",
      visible: false,
      border: true,
      borderStyle: "single",
      borderColor: "#4b5563",
      focusedBorderColor: "#22d3ee",
      title: ` ${title} `,
      titleColor: "#d1d5db",
      focusable: true,
      scrollX: false,
      scrollY: true,
      scrollAcceleration: createScrollAcceleration(),
      viewportCulling: true,
      stickyScroll: sticky,
      stickyStart: sticky ? "bottom" : undefined,
      viewportOptions: {
        paddingLeft: 1,
        paddingRight: 1,
      },
      contentOptions: {
        flexDirection: "column",
      },
      verticalScrollbarOptions: {
        showArrows: false,
        trackOptions: {
          foregroundColor: "#22d3ee",
          backgroundColor: "#374151",
        },
      },
    });
    const text = new TextRenderable(renderer, {
      id: `pane-${key}-text`,
      width: "100%",
      height: "auto",
      flexShrink: 0,
      content: "",
      fg: "#e5e7eb",
      wrapMode: "word",
      selectable: true,
    });
    pane.add(text);
    body.add(pane);
    panes[key] = { key, title, pane, text };
    bindPaneFocus(pane, key);
    return panes[key];
  }

  const runsPane = new ScrollBoxRenderable(renderer, {
    id: "pane-runs",
    position: "absolute",
    visible: false,
    border: true,
    borderStyle: "single",
    borderColor: "#4b5563",
    focusedBorderColor: "#22d3ee",
    title: " Runs ",
    titleColor: "#d1d5db",
    focusable: true,
    scrollX: false,
    scrollY: true,
    scrollAcceleration: createScrollAcceleration(),
    viewportCulling: true,
    contentOptions: {
      flexDirection: "column",
    },
    verticalScrollbarOptions: {
      showArrows: false,
      trackOptions: {
        foregroundColor: "#22d3ee",
        backgroundColor: "#374151",
      },
    },
  });
  body.add(runsPane);
  panes.runs = { key: "runs", title: "Runs", pane: runsPane, text: null };
  bindPaneFocus(runsPane, "runs");

  const transcript = createPane("transcript", "Agent Transcript");
  const log = createPane("log", "Live Agent Log", { sticky: true });
  const session = createPane("session", "Session");
  const inner = createPane("inner", "Inner State");
  const raw = createPane("raw", "Trace Inspector");
  const proactivePane = createPane("proactive", "Proactive Message Monitor");
  const help = createPane("help", "Keymap");
  const paneKeys = Object.keys(panes);

  function filteredTraces() {
    return monitorStore.state.traces.filter(FILTERS[state.filterIdx].fn);
  }

  function selectedTrace() {
    const traces = filteredTraces();
    return traces[clamp(state.selected, 0, Math.max(0, traces.length - 1))];
  }

  function setPaneRows(target, rows, labelSuffix = "") {
    const oldScroll = target.pane.scrollTop;
    target.text.content = renderRows(rows);
    target.pane.title = ` ${target.title}${labelSuffix || ` (${rows.length}行)`} `;
    target.pane.scrollTop = oldScroll;
  }

  function selectRun(index, { resetDetail = true } = {}) {
    const traces = filteredTraces();
    const next = clamp(index, 0, Math.max(0, traces.length - 1));
    if (next === state.selected && !resetDetail) return;
    state.selected = next;
    updateRunList();
    updateDataPanes({ resetDetail });
    updateChrome();
    queueMicrotask(() => {
      runsPane.scrollChildIntoView(`run-row-${state.selected}`);
      renderer.requestRender();
    });
  }

  function updateRunList() {
    const traces = filteredTraces();
    const oldScroll = runsPane.scrollTop;
    state.selected = clamp(state.selected, 0, Math.max(0, traces.length - 1));
    for (const child of [...runsPane.getChildren()]) child.destroyRecursively();

    traces.forEach((trace, index) => {
      const selected = index === state.selected;
      const row = new BoxRenderable(renderer, {
        id: `run-row-${index}`,
        width: "100%",
        height: 1,
        flexShrink: 0,
        backgroundColor: selected ? "#164e63" : "#111827",
        onMouseDown: () => {
          focusPane("runs");
          queueMicrotask(() => selectRun(index));
        },
      });
      row.add(new TextRenderable(renderer, {
        id: `run-row-${index}-text`,
        width: "100%",
        height: 1,
        truncate: true,
        content: formatRun(trace),
        fg: selected ? "#f9fafb" : "#d1d5db",
        bg: selected ? "#164e63" : "#111827",
      }));
      runsPane.add(row);
    });
    runsPane.title = ` Runs (新→旧 ${traces.length}) `;
    runsPane.scrollTop = oldScroll;
  }

  function updateDataPanes({ resetDetail = false } = {}) {
    const trace = selectedTrace();
    if (resetDetail) {
      transcript.pane.scrollTo(0);
      raw.pane.scrollTo(0);
    }
    setPaneRows(
      transcript,
      buildTranscriptRows(trace, {
        full: state.fullInfo,
        compact: state.view === "overview",
      }),
    );
    raw.title = state.rawJson ? "Raw Trace JSON" : "Trace Inspector";
    setPaneRows(
      raw,
      state.rawJson
        ? buildRawRows(trace)
        : buildTraceInspectorRows(trace, { full: state.fullInfo }),
    );
    setPaneRows(session, formatSessionRows(monitorStore));
    const innerRows = formatInnerRows(monitorStore);
    const innerUpdated = monitorStore.state.inner?.updatedAt;
    setPaneRows(
      inner,
      innerRows,
      innerUpdated ? ` (更新 ${fmtTime(innerUpdated)})` : "",
    );
    setPaneRows(
      proactivePane,
      buildProactiveRows(monitorStore.state.proactive, {
        full: state.fullInfo,
        now: Date.now(),
      }),
    );

    const oldLogScroll = log.pane.scrollTop;
    const logRows = buildLogRows(monitorStore.state.agentLog, { full: state.fullInfo });
    log.text.content = renderRows(logRows);
    log.pane.title = ` Live Agent Log (SSE ${state.logFollow ? "跟随" : "暂停"} ${monitorStore.state.agentLog.length}条 ${state.fullInfo ? "完整" : "简略"}) `;
    if (!state.logFollow) log.pane.scrollTop = oldLogScroll;
    if (state.logFollow) {
      queueMicrotask(() => {
        log.pane.scrollTo(log.pane.scrollHeight);
        renderer.requestRender();
      });
    }
  }

  function updateChrome() {
    const store = monitorStore.state;
    const presence = store.presence || {};
    const presenceText = PRESENCE_TEXT[presence.kind] || presence.kind || "?";
    const viewText = state.help ? "帮助" : VIEWS[state.view] || state.view;
    const lastEvent = store.lastEvent ? ` │ ${store.lastEvent}` : "";
    const scrollMode = USE_SCROLL_ACCELERATION ? "惯性" : `×${DEFAULT_SCROLL_SPEED}`;
    statusBar.content =
      ` 决策监控 :${port}  ● ${presenceText}  SSE:${store.sseStatus} ` +
      `数据:${store.lastDataAt || "--"}  ${viewText}/${state.help ? "help" : state.focus}/` +
      `${state.fullInfo ? "完整" : "简略"}  滚动:${scrollMode}${lastEvent}`;
    const filter = FILTERS[state.filterIdx];
    footer.content =
      ` 1总览 2运行流 3实时日志 4上下文 5检查器 6主动消息 · Tab焦点(${state.focus}) · ` +
      `v${state.fullInfo ? "简略" : "完整"} · x${state.rawJson ? "结构" : "原文"} · 滚轮/↑↓/Pg滚动 · f过滤(${filter.label}) · ` +
      "c清日志 · r刷新 · h帮助 · q退出";
  }

  function setRect(target, left, top, width, height) {
    target.pane.left = left;
    target.pane.top = top;
    target.pane.width = Math.max(1, width);
    target.pane.height = Math.max(1, height);
    target.pane.visible = true;
  }

  function hideAllPanes() {
    for (const key of paneKeys) panes[key].pane.visible = false;
  }

  function layout() {
    hideAllPanes();
    const columns = Math.max(30, renderer.width);
    const rows = Math.max(8, renderer.height - 2);
    const narrow = columns < 110;

    if (state.help) {
      setRect(help, 0, 0, columns, rows);
      return;
    }
    if (state.view === "logs") {
      setRect(log, 0, 0, columns, rows);
      return;
    }
    if (state.view === "proactive") {
      setRect(proactivePane, 0, 0, columns, rows);
      return;
    }
    if (state.view === "context") {
      if (narrow) {
        const topHeight = Math.max(4, Math.floor(rows * 0.46));
        setRect(session, 0, 0, columns, topHeight);
        setRect(inner, 0, topHeight, columns, rows - topHeight);
      } else {
        const leftWidth = Math.floor(columns * 0.42);
        setRect(session, 0, 0, leftWidth, rows);
        setRect(inner, leftWidth, 0, columns - leftWidth, rows);
      }
      return;
    }
    if (state.view === "raw" || state.view === "transcript") {
      const detail = state.view === "raw" ? raw : transcript;
      if (narrow) {
        const runsHeight = Math.max(4, Math.floor(rows * 0.34));
        setRect(panes.runs, 0, 0, columns, runsHeight);
        setRect(detail, 0, runsHeight, columns, rows - runsHeight);
      } else {
        const ratio = state.view === "raw" ? 0.35 : 0.38;
        const leftWidth = Math.floor(columns * ratio);
        setRect(panes.runs, 0, 0, leftWidth, rows);
        setRect(detail, leftWidth, 0, columns - leftWidth, rows);
      }
      return;
    }
    if (narrow) {
      const runsHeight = Math.max(4, Math.floor(rows * 0.35));
      const remainingHeight = rows - runsHeight;
      const transcriptHeight = Math.max(4, Math.floor(remainingHeight * 0.62));
      setRect(panes.runs, 0, 0, columns, runsHeight);
      setRect(transcript, 0, runsHeight, columns, transcriptHeight);
      setRect(log, 0, runsHeight + transcriptHeight, columns, remainingHeight - transcriptHeight);
    } else {
      const leftWidth = Math.floor(columns * 0.42);
      const transcriptHeight = Math.max(6, Math.floor(rows * 0.62));
      setRect(panes.runs, 0, 0, leftWidth, rows);
      setRect(transcript, leftWidth, 0, columns - leftWidth, transcriptHeight);
      setRect(log, leftWidth, transcriptHeight, columns - leftWidth, rows - transcriptHeight);
    }
  }

  function focusCurrent(preferred = "") {
    if (state.help) {
      focusPane("help");
      return;
    }
    const allowed = focusListForView(state.view);
    state.focus = allowed.includes(preferred)
      ? preferred
      : allowed.includes(state.focus)
        ? state.focus
        : allowed[0];
    panes[state.focus]?.pane.focus();
  }

  function redraw(options = {}) {
    updateRunList();
    updateDataPanes(options);
    updateChrome();
    layout();
    focusCurrent();
    renderer.requestRender();
  }

  function switchView(view, preferred = "") {
    state.help = false;
    state.view = view;
    transcript.pane.scrollTo(0);
    raw.pane.scrollTo(0);
    proactivePane.pane.scrollTo(0);
    layout();
    focusCurrent(preferred);
    redraw();
  }

  function showHelp() {
    state.help = !state.help;
    const rows = [
      ["1", "总览: Runs + Agent Transcript + Live Agent Log"],
      ["2 / Enter", "运行流全屏"],
      ["3", "实时日志全屏"],
      ["4", "上下文: 当前会话 + 人物状态"],
      ["5", "当前 trace 结构化检查器"],
      ["6", "主动消息: 调度、决策、跳过、入队与投递时间线"],
      ["v", "切换简略/完整"],
      ["x", "结构化 Trace / 完整原始 JSON"],
      ["Tab", "切换焦点"],
      ["鼠标滚轮", `OpenTUI 原生滚动，默认每格 ×${DEFAULT_SCROLL_SPEED}`],
      ["↑↓ / j k", "选择回合或滚动当前面板"],
      ["PgUp/PgDn", "整页滚动"],
      ["Home/End", "顶部/底部"],
      ["f", "过滤: 全部/不回/重试/失败"],
      ["c", "清实时日志，不删数据库 trace"],
      ["r", "强制刷新"],
      ["q / Esc", "退出或关闭帮助"],
    ].map(([key, text]) => ({
      text: `${String(key).padEnd(14)} ${text}`,
      color: "cyan",
    }));
    setPaneRows(help, rows);
    layout();
    focusCurrent();
    updateChrome();
    renderer.requestRender();
  }

  function updateLogFollowAfterScroll() {
    if (state.focus !== "log") return;
    queueMicrotask(() => {
      state.logFollow = isAtBottom(log.pane);
      updateChrome();
      renderer.requestRender();
    });
  }

  function scrollFocused(delta, unit = "absolute") {
    if (state.focus === "runs") {
      selectRun(state.selected + delta);
      return;
    }
    const pane = panes[state.focus]?.pane;
    if (!pane) return;
    pane.scrollBy(delta, unit);
    updateLogFollowAfterScroll();
    updateChrome();
    renderer.requestRender();
  }

  function scrollFocusedToEnd(end) {
    if (state.focus === "runs") {
      const traces = filteredTraces();
      selectRun(end ? Math.max(0, traces.length - 1) : 0);
      return;
    }
    const pane = panes[state.focus]?.pane;
    if (!pane) return;
    pane.scrollTo(end ? pane.scrollHeight : 0);
    if (state.focus === "log") state.logFollow = end;
    updateChrome();
    renderer.requestRender();
  }

  function handleKey(key) {
    if (key.eventType === "release") return;
    const name = String(key.name || "").toLowerCase();

    if ((key.ctrl && name === "c") || name === "q") {
      stopKey(key);
      destroy();
      onExit();
      return;
    }
    if (name === "escape") {
      stopKey(key);
      if (state.help) showHelp();
      else {
        destroy();
        onExit();
      }
      return;
    }
    if (name === "h" || name === "?") {
      stopKey(key);
      showHelp();
      return;
    }
    if (name === "1") {
      stopKey(key);
      switchView("overview");
      return;
    }
    if (name === "2" || name === "d") {
      stopKey(key);
      switchView(
        state.view === "transcript" ? "overview" : "transcript",
        "transcript",
      );
      return;
    }
    if (name === "3") {
      stopKey(key);
      switchView("logs", "log");
      return;
    }
    if (name === "4") {
      stopKey(key);
      switchView("context", "session");
      return;
    }
    if (name === "5") {
      stopKey(key);
      switchView("raw", "raw");
      return;
    }
    if (name === "6") {
      stopKey(key);
      switchView("proactive", "proactive");
      return;
    }
    if (name === "return" || name === "linefeed") {
      if (state.focus === "runs") {
        stopKey(key);
        switchView(
          state.view === "transcript" ? "overview" : "transcript",
          "transcript",
        );
      }
      return;
    }
    if (name === "tab") {
      stopKey(key);
      const list = state.help ? ["help"] : focusListForView(state.view);
      const index = Math.max(0, list.indexOf(state.focus));
      state.focus = list[(index + 1) % list.length] || list[0];
      focusCurrent();
      updateChrome();
      renderer.requestRender();
      return;
    }
    if (name === "v") {
      stopKey(key);
      state.fullInfo = !state.fullInfo;
      updateDataPanes();
      updateChrome();
      renderer.requestRender();
      return;
    }
    if (name === "x") {
      stopKey(key);
      state.rawJson = !state.rawJson;
      raw.pane.scrollTo(0);
      updateDataPanes();
      updateChrome();
      renderer.requestRender();
      return;
    }
    if (name === "f") {
      stopKey(key);
      state.filterIdx = (state.filterIdx + 1) % FILTERS.length;
      state.selected = 0;
      redraw({ resetDetail: true });
      return;
    }
    if (name === "c") {
      stopKey(key);
      monitorStore.clearAgentLog();
      state.logFollow = true;
      return;
    }
    if (name === "r") {
      stopKey(key);
      monitorStore.refresh(true);
      return;
    }
    if (name === "up" || name === "k") {
      stopKey(key);
      scrollFocused(-1);
      return;
    }
    if (name === "down" || name === "j") {
      stopKey(key);
      scrollFocused(1);
      return;
    }
    if (name === "pageup") {
      stopKey(key);
      scrollFocused(-1, "viewport");
      return;
    }
    if (name === "pagedown") {
      stopKey(key);
      scrollFocused(1, "viewport");
      return;
    }
    if (name === "home") {
      stopKey(key);
      scrollFocusedToEnd(false);
      return;
    }
    if (name === "end") {
      stopKey(key);
      scrollFocusedToEnd(true);
    }
  }

  function cleanup() {
    if (closed) return;
    closed = true;
    if (refreshTimer) clearInterval(refreshTimer);
    unsubscribe();
    monitorStore.stop?.();
    renderer.keyInput.off("keypress", handleKey);
  }

  function destroy() {
    cleanup();
    if (!renderer.isDestroyed) renderer.destroy();
  }

  renderer.keyInput.on("keypress", handleKey);
  renderer.on("resize", () => {
    layout();
    renderer.requestRender();
  });
  renderer.on("destroy", cleanup);
  unsubscribe = monitorStore.subscribe(() => redraw());
  monitorStore.start();
  refreshTimer = setInterval(() => {
    monitorStore.refresh();
    if (state.view === "proactive") {
      updateDataPanes();
      updateChrome();
      renderer.requestRender();
    }
  }, 1000);
  refreshTimer.unref?.();
  redraw();

  return {
    destroy,
    panes,
    redraw,
    state,
  };
}

export async function startMonitor() {
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    clearOnShutdown: true,
    screenMode: "alternate-screen",
    consoleMode: "disabled",
    useMouse: true,
    enableMouseMovement: false,
    targetFps: 30,
    maxFps: 60,
  });
  renderer.setTerminalTitle("决策监控");
  const monitorStore = createMonitorStore({ port: DEFAULT_PORT });
  return createMonitorUi({
    renderer,
    monitorStore,
    port: DEFAULT_PORT,
  });
}
