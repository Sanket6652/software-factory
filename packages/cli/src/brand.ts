/**
 * AgentRail CLI branding: Unicode Braille dot-matrix raccoon logo (from Group 18532.svg),
 * rounded welcome/status cards, and TTY-safe ANSI styling.
 *
 * Always stays silent for machine-readable output (`--json`, `--ready-json`, `--version`,
 * non-TTY pipes) and respects `NO_COLOR` and `TERM=dumb`.
 */

export interface BrandEnv {
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  columns?: number;
}

export interface Style {
  color: boolean;
  truecolor: boolean;
  reset: string;
  bold: string;
  dim: string;
  white: string;
  accent: string;
  muted: string;
  border: string;
  green: string;
  amber: string;
  red: string;
  fgWhite: string;
  fgAccent: string;
}

/**
 * Resolves terminal color capabilities from TTY state and standard environment variables
 * (`NO_COLOR`, `FORCE_COLOR`, `TERM`, `COLORTERM`).
 */
export function resolveStyle(options: BrandEnv = {}): Style {
  const env = options.env ?? process.env;
  const noColor =
    (env.NO_COLOR !== undefined && env.NO_COLOR !== "") || env.TERM?.toLowerCase() === "dumb";
  const forceColor =
    env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0";
  const color = !noColor && (forceColor || options.isTTY === true);
  const colorterm = (env.COLORTERM ?? "").toLowerCase();
  const truecolor = color && (colorterm.includes("truecolor") || colorterm.includes("24bit"));

  if (!color) {
    return {
      color: false,
      truecolor: false,
      reset: "",
      bold: "",
      dim: "",
      white: "",
      accent: "",
      muted: "",
      border: "",
      green: "",
      amber: "",
      red: "",
      fgWhite: "",
      fgAccent: "",
    };
  }

  // Matches the AgentRail periwinkle / ice-blue accent (#98ABD4) and crisp white vector mark.
  const fgAccent = truecolor ? "\x1b[38;2;152;171;212m" : "\x1b[38;5;146m";
  const fgWhite = truecolor ? "\x1b[38;2;242;245;250m" : "\x1b[97m";
  const muted = truecolor ? "\x1b[38;2;142;150;166m" : "\x1b[38;5;245m";
  const border = truecolor ? "\x1b[38;2;72;78;92m" : "\x1b[38;5;240m";

  return {
    color: true,
    truecolor,
    reset: "\x1b[0m",
    bold: "\x1b[1m",
    dim: "\x1b[2m",
    white: fgWhite,
    accent: fgAccent,
    muted,
    border,
    green: truecolor ? "\x1b[38;2;110;214;156m" : "\x1b[32m",
    amber: truecolor ? "\x1b[38;2;238;188;102m" : "\x1b[33m",
    red: truecolor ? "\x1b[38;2;238;116;116m" : "\x1b[31m",
    fgWhite,
    fgAccent,
  };
}

/**
 * 30×10 Unicode Braille dot-matrix render of the AgentRail jetpack raccoon mark
 * (exact 1.485:1 aspect ratio of the 154×103 SVG).
 */
export const AGENTRAIL_MASCOT_ART: readonly string[] = [
  "                     ⣼⣶⡄      ",
  "                ⠸⣿⣿⣶⣤⣽⣶⣿⠷⠖⡀   ",
  "                 ⢙⣿⣿⣿⡿⠋⣠⣶⣿⣻⡗⠲⡶",
  "            ⢀⣠⣴⣶⣶⣍⢿⣿⡧  ⣽⣿⠿⠋⢀⡴⠁",
  "          ⢠⣴⣿⣿⣛⢹⣿⣿⢸⣿⣿⣿⣶⣦ ⠠⠚⠁  ",
  "        ⢀⣠⣤⣄⠙⣿⣿⣿⠟⢡⣿⣿⣿⣿⣿⣟⢁⣀    ",
  "     ⢀⣠⣶⣿⣿⣿⣿⠂⠿⣋⣴⣶⣶⣦⡙⠻⣿⣿⣿⡜⠿    ",
  "  ⢀⣠⣶⠿⠛⣫⣽⡿⠟⠁⣠⠎⠉⣸⣿⣿⡿⠁ ⠈⠉⠁      ",
  "⠠⠒⠋⠁⣀⣴⠿⠛⠁ ⢀⣾⣿⡏ ⣽⠿⠋            ",
  "  ⠴⠚⠉     ⡾⠿⠛⠁                ",
];

/** Compact 18×6 Braille mark for tight headers (`factory --help`). */
export const AGENTRAIL_MINI_ART: readonly string[] = [
  "          ⣤⣀⢰⣶⣀⡀  ",
  "          ⢹⣿⡿⠋⣵⣾⠖⠶",
  "      ⢀⣴⣾⣻⣿⣿⣧⣤⡋⠩⠒⠁",
  "    ⣀⣴⣶⡝⡿⣛⣑⠿⣿⣿⣥⡄  ",
  " ⣀⠴⢞⣻⠿⠛⣴⡊⣽⣿⠃⠈⠉⠁   ",
  " ⠠⠖⠋⠁ ⡾⠟ ⠋        ",
];

function visibleLength(text: string): number {
  let len = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 27 && text[i + 1] === "[") {
      while (i < text.length && text[i] !== "m") i++;
      continue;
    }
    len++;
  }
  return len;
}

function padRight(text: string, width: number): string {
  const pad = Math.max(0, width - visibleLength(text));
  return `${text}${" ".repeat(pad)}`;
}

/** Styles the Braille logo lines with crisp white when color is enabled. */
export function renderMascot(art: readonly string[], style: Style): string[] {
  if (!style.color) return [...art];
  return art.map((line) => `${style.fgWhite}${line}${style.reset}`);
}

function renderCard(
  title: string,
  left: readonly string[],
  right: readonly string[],
  style: Style,
  columns?: number,
): string {
  const leftWidth = left.reduce((m, l) => Math.max(m, visibleLength(l)), 0);
  const rightWidth = right.reduce((m, l) => Math.max(m, visibleLength(l)), 0);
  const gap = "   ";
  const sideBySideWidth = Math.max(leftWidth + gap.length + rightWidth, visibleLength(title) + 4);
  const stacked = columns !== undefined && columns > 0 && sideBySideWidth + 4 > columns;
  const innerWidth = stacked
    ? Math.max(leftWidth, rightWidth, visibleLength(title) + 4)
    : sideBySideWidth;
  const b = (s: string) => `${style.border}${s}${style.reset}`;
  const headerDash = Math.max(1, innerWidth - visibleLength(title) - 1);
  const top = `${b("╭─")} ${title} ${b(`${"─".repeat(headerDash)}╮`)}`;
  const bottom = b(`╰${"─".repeat(innerWidth + 2)}╯`);

  const body: string[] = [];
  if (stacked) {
    for (const l of left) body.push(`${b("│")} ${padRight(l, innerWidth)} ${b("│")}`);
    body.push(`${b("│")} ${" ".repeat(innerWidth)} ${b("│")}`);
    for (const r of right) body.push(`${b("│")} ${padRight(r, innerWidth)} ${b("│")}`);
  } else {
    const count = Math.max(left.length, right.length);
    const topPadRight = Math.floor((count - right.length) / 2);
    const topPadLeft = Math.floor((count - left.length) / 2);
    for (let i = 0; i < count; i++) {
      const l = left[i - topPadLeft] ?? "";
      const r = right[i - topPadRight] ?? "";
      const row = `${padRight(l, leftWidth)}${gap}${r}`;
      body.push(`${b("│")} ${padRight(row, innerWidth)} ${b("│")}`);
    }
  }
  return [top, ...body, bottom].join("\n");
}

/** Interactive welcome screen shown when running `factory` with no arguments on a TTY. */
export function renderWelcome(version: string, options: BrandEnv = {}): string {
  const s = resolveStyle(options);
  const mascot = renderMascot(AGENTRAIL_MASCOT_ART, s);
  const dot = `${s.accent}▪${s.reset}`;
  const title = `${s.bold}${s.white}AgentRail${s.reset} ${s.muted}· Software Factory v${version}${s.reset}`;

  const info = [
    `${s.bold}${s.white}AGENTRAIL${s.reset}  ${s.accent}FACTORY${s.reset} ${s.muted}v${version}${s.reset}`,
    `${s.muted}Local-first orchestration & verification for coding agents${s.reset}`,
    "",
    `${dot} ${s.white}zero write creds in sandboxes${s.reset}   ${s.muted}scoped model/git/MCP gateways${s.reset}`,
    `${dot} ${s.white}deterministic offline gates${s.reset}     ${s.muted}tests, lint, secrets, diff limits${s.reset}`,
    `${dot} ${s.white}exact-hash human approvals${s.reset}      ${s.muted}web UI, Mac app, Slack, GitHub${s.reset}`,
    "",
    `${s.muted}docs${s.reset} ${s.accent}https://agentrail.co${s.reset}   ${s.muted}full ref${s.reset} ${s.white}factory --help${s.reset}`,
  ];

  const cmd = (text: string, desc: string) =>
    `  ${s.accent}▪${s.reset} ${s.bold}${s.white}${padRight(text, 28)}${s.reset} ${s.muted}${desc}${s.reset}`;

  const sections = [
    renderCard(title, mascot, info, s, options.columns),
    "",
    `${s.bold}${s.white}Quickstart${s.reset}`,
    cmd("factory up --demo", "Start local UI with sample runs, gates & approvals"),
    cmd("factory init", "Detect repo commands and generate .factory/ config"),
    cmd("factory validate", "Check .factory/ schemas, CEL rules & workflows offline"),
    cmd("factory simulate", "Dry-run a workflow to preview stages & human checkpoints"),
    cmd("factory baseline", "Run deterministic verification gates on the current repo"),
    "",
    `${s.bold}${s.white}Live Agents, Team & Runners${s.reset}`,
    cmd("factory up --agents", "Run local coordinator, web UI & sandboxed agents"),
    cmd("factory runner login", "Connect this machine as a hosted local runner"),
    cmd("factory team init", "Initialize a multi-machine team coordinator"),
    cmd("factory upgrade", "Update factory to the latest release"),
    "",
    `${s.muted}Tip: run ${s.white}factory --help${s.muted} for every command, flag, and exit code.${s.reset}`,
  ];

  return `${sections.join("\n")}\n`;
}

/** Compact branded banner prepended to `factory --help` on an interactive TTY. */
export function renderHelpHeader(version: string, options: BrandEnv = {}): string {
  const s = resolveStyle(options);
  const mascot = renderMascot(AGENTRAIL_MINI_ART, s);
  const title = `${s.bold}${s.white}AgentRail${s.reset} ${s.muted}v${version}${s.reset}`;
  const info = [
    `${s.bold}${s.white}AGENTRAIL${s.reset} ${s.accent}SOFTWARE FACTORY${s.reset} ${s.muted}v${version}${s.reset}`,
    `${s.muted}Open-source orchestration & verification for AI coding agents${s.reset}`,
    `${s.accent}▪${s.reset} ${s.muted}https://agentrail.co  ·  github.com/agentrail-co/software-factory${s.reset}`,
  ];
  return `${renderCard(title, mascot, info, s, options.columns)}\n\n`;
}

export interface UpBannerInfo {
  version: string;
  url: string;
  store: string;
  agents?: string;
  hooks?: string;
  workers?: string;
  daemon?: string;
  webApp: string;
  webMissing?: boolean;
}

/** Interactive status card shown when `factory up` starts on a TTY (without `--ready-json`). */
export function renderUpCard(info: UpBannerInfo, options: BrandEnv = {}): string {
  const s = resolveStyle(options);
  const mascot = renderMascot(AGENTRAIL_MASCOT_ART, s);
  const dot = `${s.accent}▪${s.reset}`;
  const live = `${s.green}●${s.reset}`;
  const title = `${live} ${s.bold}${s.white}AgentRail Factory${s.reset} ${s.muted}v${info.version}${s.reset}`;

  const row = (label: string, value: string) =>
    `${dot} ${s.muted}${padRight(label, 8)}${s.reset} ${value}`;

  const lines: string[] = [
    `${s.bold}${s.white}factory up${s.reset} ${s.green}ready${s.reset}`,
    "",
    row("url", `${s.bold}${s.accent}${info.url}${s.reset}`),
    row("store", `${s.white}${info.store}${s.reset}`),
  ];
  if (info.agents) lines.push(row("agents", `${s.white}${info.agents}${s.reset}`));
  if (info.hooks) lines.push(row("hooks", `${s.white}${info.hooks}${s.reset}`));
  if (info.workers) lines.push(row("workers", `${s.white}${info.workers}${s.reset}`));
  if (info.daemon) lines.push(row("daemon", `${s.white}${info.daemon}${s.reset}`));
  lines.push(
    row(
      "web app",
      info.webMissing ? `${s.amber}${info.webApp}${s.reset}` : `${s.white}${info.webApp}${s.reset}`,
    ),
  );
  lines.push("");
  lines.push(`${s.muted}Press ${s.white}Ctrl+C${s.muted} to stop.${s.reset}`);

  return `${renderCard(title, mascot, lines, s, options.columns)}\n`;
}

/** Highlights `factory validate` human output on an interactive TTY without changing its text. */
export function styleValidateOutput(plain: string, _ok: boolean, options: BrandEnv = {}): string {
  const s = resolveStyle(options);
  if (!s.color) return plain;
  return plain
    .split("\n")
    .map((line) => {
      if (line.startsWith("factory validate: ok.")) {
        return `${s.green}✓${s.reset} ${s.bold}${s.green}${line}${s.reset}`;
      }
      if (line.startsWith("factory validate: failed.")) {
        return `${s.red}✕${s.reset} ${s.bold}${s.red}${line}${s.reset}`;
      }
      if (line.includes("  error  ")) {
        return line.replace("  error  ", `  ${s.red}error${s.reset}  `);
      }
      if (line.includes("  warning  ")) {
        return line.replace("  warning  ", `  ${s.amber}warning${s.reset}  `);
      }
      return line;
    })
    .join("\n");
}
