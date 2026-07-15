import {
  type Fiber,
  getDisplayName,
  getFiberFromHostInstance,
  getNearestHostFibers,
  isCompositeFiber,
} from "bippy";
import { getFiberSource } from "../lite/fiber-source";
import { isCompilerMemoized } from "./is-compiler-memoized";

const MEMOIZED_COLOR = "61,220,132";
const UNMEMOIZED_COLOR = "238,65,65";
const XRAY_SWEEP_INTERVAL_MS = 250;
const XRAY_OVERLAY_ID = "react-scan-compiler-xray";
const MAX_BOX_VIEWPORT_RATIO = 0.9;

interface XrayMark {
  name: string;
  rect: DOMRect;
  isMemoized: boolean;
}

interface SweepResult {
  marks: XrayMark[];
  compositeTotal: number;
  memoizedTotal: number;
}

const getRootFiber = (): Fiber | null => {
  const container = document.getElementById("root") ?? document.body;
  const anchor = container.firstElementChild ?? container;
  let fiber = getFiberFromHostInstance(anchor);
  while (fiber?.return) {
    fiber = fiber.return;
  }
  return fiber ?? null;
};

const unionRects = (elements: Element[]): DOMRect | null => {
  let minX: number | undefined;
  let minY: number | undefined;
  let maxX: number | undefined;
  let maxY: number | undefined;

  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    minX = minX == null ? rect.left : Math.min(minX, rect.left);
    minY = minY == null ? rect.top : Math.min(minY, rect.top);
    maxX = maxX == null ? rect.right : Math.max(maxX, rect.right);
    maxY = maxY == null ? rect.bottom : Math.max(maxY, rect.bottom);
  }

  if (minX == null || minY == null || maxX == null || maxY == null) {
    return null;
  }
  return new DOMRect(minX, minY, maxX - minX, maxY - minY);
};

const isTooLarge = (rect: DOMRect): boolean => {
  const viewportArea = window.innerWidth * window.innerHeight;
  if (viewportArea === 0) return false;
  return (rect.width * rect.height) / viewportArea > MAX_BOX_VIEWPORT_RATIO;
};

// Own code = defined in your source, not node_modules. A fiber's OWN source is
// only its instantiation site (a MUI <Box> you place is created in your file
// but defined in a library), so instead we read the source of the elements it
// renders: a component's children are created inside its own render, so the
// child's source location is where THIS component is defined. Library
// components (MUI, etc.) never run through your compiler — hiding them leaves
// only the components you can actually act on.
//
// getFiberSource parses an Error stack on React 19 — far too costly to run on
// every fiber every sweep. A component's definition file never changes, so the
// result is cached per fiber.
const ownCodeCache = new WeakMap<Fiber, boolean>();

const isOwnCode = (fiber: Fiber): boolean => {
  const cached = ownCodeCache.get(fiber);
  if (cached !== undefined) {
    return cached;
  }
  const source = getFiberSource(fiber.child ?? fiber);
  const result = source != null && !source.fileName.includes("node_modules");
  ownCodeCache.set(fiber, result);
  return result;
};

const sweep = (
  showMemoized: boolean,
  showUnmemoized: boolean,
  ownCodeOnly: boolean,
): SweepResult => {
  const marks: XrayMark[] = [];
  let compositeTotal = 0;
  let memoizedTotal = 0;

  const root = getRootFiber();
  if (!root) {
    return { marks, compositeTotal, memoizedTotal };
  }

  const stack: Fiber[] = [root];
  while (stack.length) {
    const fiber = stack.pop() as Fiber;
    if (isCompositeFiber(fiber) && (!ownCodeOnly || isOwnCode(fiber))) {
      compositeTotal += 1;
      const isMemoized = isCompilerMemoized(fiber);
      if (isMemoized) memoizedTotal += 1;

      const shouldShow = isMemoized ? showMemoized : showUnmemoized;
      if (shouldShow) {
        const elements = getNearestHostFibers(fiber)
          .map((hostFiber) => hostFiber.stateNode)
          .filter((node): node is Element => node instanceof Element);
        const rect = unionRects(elements);
        if (rect && !isTooLarge(rect)) {
          marks.push({ name: getDisplayName(fiber) ?? "Anonymous", rect, isMemoized });
        }
      }
    }
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
  }

  return { marks, compositeTotal, memoizedTotal };
};

interface ReportEntry {
  name: string;
  location: string;
  count: number;
}

const formatSource = (fiber: Fiber): string => {
  const source = getFiberSource(fiber.child ?? fiber);
  if (!source) return "unknown location";
  const file = source.fileName.replace(/^https?:\/\/[^/]+\//, "");
  return source.lineNumber != null ? `${file}:${source.lineNumber}` : file;
};

// Walk the tree and collect own-code components the compiler did NOT memoize,
// deduped by name+location with an instance count. This is what the AI prompt
// hands off to a coding agent.
const collectUnmemoizedReport = (): ReportEntry[] => {
  const root = getRootFiber();
  if (!root) return [];

  const byKey = new Map<string, ReportEntry>();
  const stack: Fiber[] = [root];
  while (stack.length) {
    const fiber = stack.pop() as Fiber;
    if (isCompositeFiber(fiber) && isOwnCode(fiber) && !isCompilerMemoized(fiber)) {
      const name = getDisplayName(fiber) ?? "Anonymous";
      const location = formatSource(fiber);
      const key = `${name}@${location}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        byKey.set(key, { name, location, count: 1 });
      }
    }
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
  }

  return [...byKey.values()].sort((a, b) => b.count - a.count);
};

const buildPrompt = (entries: ReportEntry[]): string => {
  const list = entries
    .map((entry) => `- <${entry.name}> — ${entry.location}${entry.count > 1 ? ` (×${entry.count})` : ""}`)
    .join("\n");
  return `I'm using the React Compiler (babel-plugin-react-compiler, infer mode). React Scan's Compiler X-ray found these components in my own code that the compiler did NOT auto-memoize. A component goes unmemoized either because the compiler bailed on a Rules-of-React violation, or because it had nothing worth memoizing.

For each component below: open the file, determine which it is, and where it's a genuine bail-out, apply the minimal fix so the compiler can optimize it. Common bail-out causes to check: writing a ref during render, mutating props/state/module-level values during render, conditional or wrapped hook calls, or reading a ref in render. Skip thin wrappers around library components (e.g. an MUI Tooltip re-rendered with your children) — those aren't yours to compile. Report anything unfixable and why.

Unmemoized components (${entries.length} unique):
${list}`;
};

const copyPrompt = (button: HTMLButtonElement): void => {
  const entries = collectUnmemoizedReport();
  const prompt = buildPrompt(entries);
  // eslint-disable-next-line no-console
  console.log("[compiler-xray] AI prompt:\n\n" + prompt);
  const restore = () => {
    button.textContent = "📋 copy AI prompt";
  };
  void navigator.clipboard
    ?.writeText(prompt)
    .then(() => {
      button.textContent = `✓ copied ${entries.length}`;
      window.setTimeout(restore, 1500);
    })
    .catch(() => {
      button.textContent = "✓ logged to console";
      window.setTimeout(restore, 1500);
    });
};

let overlay: HTMLDivElement | null = null;
let panel: HTMLDivElement | null = null;
let intervalId: number | null = null;
let showMemoized = false;
let showUnmemoized = true;
let ownCodeOnly = true;

const ensureStyles = () => {
  if (document.getElementById(`${XRAY_OVERLAY_ID}-style`)) return;
  const style = document.createElement("style");
  style.id = `${XRAY_OVERLAY_ID}-style`;
  style.textContent = `
    #${XRAY_OVERLAY_ID} .react-scan-xray-box {
      position: absolute;
      pointer-events: none;
      box-sizing: border-box;
    }
    #${XRAY_OVERLAY_ID} .react-scan-xray-box.is-memoized {
      outline: 1px solid rgba(${MEMOIZED_COLOR},0.9);
      background: rgba(${MEMOIZED_COLOR},0.04);
    }
    #${XRAY_OVERLAY_ID} .react-scan-xray-box.is-unmemoized {
      outline: 1px dashed rgba(${UNMEMOIZED_COLOR},0.95);
      background: rgba(${UNMEMOIZED_COLOR},0.05);
    }
    #${XRAY_OVERLAY_ID} .react-scan-xray-badge {
      position: absolute;
      top: 0;
      left: 0;
      transform: translateY(-100%);
      font: 10px/1.5 ui-monospace, Menlo, monospace;
      color: #fff;
      padding: 0 4px;
      white-space: nowrap;
      border-radius: 2px 2px 0 0;
    }
    #${XRAY_OVERLAY_ID} .is-memoized .react-scan-xray-badge { background: rgba(${MEMOIZED_COLOR},1); color: #06240f; }
    #${XRAY_OVERLAY_ID} .is-unmemoized .react-scan-xray-badge { background: rgba(${UNMEMOIZED_COLOR},1); }
    #${XRAY_OVERLAY_ID}-panel {
      position: fixed; top: 8px; left: 8px; z-index: 2147483641;
      display: flex; gap: 6px; align-items: center;
      font: 11px/1.4 ui-monospace, Menlo, monospace; color: #fff;
      background: rgba(0,0,0,0.85); padding: 5px 8px; border-radius: 6px;
      border: 1px solid #333;
    }
    #${XRAY_OVERLAY_ID}-panel button {
      font: inherit; cursor: pointer; border-radius: 4px; padding: 2px 8px;
      border: 1px solid transparent; background: #1c1c1c; color: #888;
    }
    #${XRAY_OVERLAY_ID}-panel button.active.memo { background: rgba(${MEMOIZED_COLOR},0.2); color: rgb(${MEMOIZED_COLOR}); border-color: rgba(${MEMOIZED_COLOR},0.6); }
    #${XRAY_OVERLAY_ID}-panel button.active.unmemo { background: rgba(${UNMEMOIZED_COLOR},0.2); color: rgb(${UNMEMOIZED_COLOR}); border-color: rgba(${UNMEMOIZED_COLOR},0.6); }
    #${XRAY_OVERLAY_ID}-panel button.active.own { background: #2a2a2a; color: #fff; border-color: #666; }
    #${XRAY_OVERLAY_ID}-panel button.prompt { background: #2d2a4a; color: #cdb4ff; border-color: #5a4a8a; }
    #${XRAY_OVERLAY_ID}-panel button.prompt:hover { background: #3a3560; }
  `;
  document.head.appendChild(style);
};

const renderPanel = (memoizedTotal: number, compositeTotal: number, unmemoizedShown: number) => {
  if (!panel) return;
  const percent = compositeTotal ? Math.round((memoizedTotal / compositeTotal) * 100) : 0;
  panel.replaceChildren();

  const stat = document.createElement("span");
  stat.textContent = `⚛ x-ray · ${memoizedTotal}/${compositeTotal} memoized (${percent}%)`;

  const memoButton = document.createElement("button");
  memoButton.className = `memo${showMemoized ? " active" : ""}`;
  memoButton.textContent = "✨ memoized";
  memoButton.onclick = () => {
    showMemoized = !showMemoized;
    render();
  };

  const unmemoButton = document.createElement("button");
  unmemoButton.className = `unmemo${showUnmemoized ? " active" : ""}`;
  unmemoButton.textContent = `⊘ unmemoized (${unmemoizedShown})`;
  unmemoButton.onclick = () => {
    showUnmemoized = !showUnmemoized;
    render();
  };

  const ownCodeButton = document.createElement("button");
  ownCodeButton.className = `own${ownCodeOnly ? " active" : ""}`;
  ownCodeButton.textContent = ownCodeOnly ? "own code only" : "all components";
  ownCodeButton.onclick = () => {
    ownCodeOnly = !ownCodeOnly;
    render();
  };

  const promptButton = document.createElement("button");
  promptButton.className = "prompt";
  promptButton.textContent = "📋 copy AI prompt";
  promptButton.onclick = () => copyPrompt(promptButton);

  panel.append(stat, memoButton, unmemoButton, ownCodeButton, promptButton);
};

const render = () => {
  if (!overlay) return;
  const { marks, compositeTotal, memoizedTotal } = sweep(showMemoized, showUnmemoized, ownCodeOnly);

  overlay.replaceChildren();
  let unmemoizedShown = 0;
  for (const { name, rect, isMemoized } of marks) {
    if (!isMemoized) unmemoizedShown += 1;
    const box = document.createElement("div");
    box.className = `react-scan-xray-box ${isMemoized ? "is-memoized" : "is-unmemoized"}`;
    box.style.left = `${rect.left}px`;
    box.style.top = `${rect.top}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${rect.height}px`;
    const badge = document.createElement("span");
    badge.className = "react-scan-xray-badge";
    badge.textContent = isMemoized ? `✨ ${name}` : `⊘ ${name}`;
    box.appendChild(badge);
    overlay.appendChild(box);
  }

  renderPanel(memoizedTotal, compositeTotal, unmemoizedShown);
};

const enable = () => {
  if (overlay) return;
  ensureStyles();

  overlay = document.createElement("div");
  overlay.id = XRAY_OVERLAY_ID;
  overlay.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483640;";

  panel = document.createElement("div");
  panel.id = `${XRAY_OVERLAY_ID}-panel`;

  document.body.appendChild(overlay);
  document.body.appendChild(panel);

  render();
  intervalId = window.setInterval(render, XRAY_SWEEP_INTERVAL_MS);
};

const disable = () => {
  if (intervalId !== null) window.clearInterval(intervalId);
  intervalId = null;
  overlay?.remove();
  panel?.remove();
  overlay = null;
  panel = null;
};

const toggle = () => {
  if (overlay) {
    disable();
  } else {
    enable();
  }
};

export const installCompilerXray = () => {
  window.__reactScanCompilerXray = { toggle, on: enable, off: disable };
  window.addEventListener("keydown", (event) => {
    if (event.altKey && (event.key === "x" || event.key === "X")) {
      toggle();
    }
  });
};

declare global {
  var __reactScanCompilerXray: {
    toggle: () => void;
    on: () => void;
    off: () => void;
  };
}
