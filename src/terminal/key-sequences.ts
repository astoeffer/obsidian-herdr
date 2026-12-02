/**
 * Byte sequences for keys that xterm.js cannot tell apart on its own.
 *
 * xterm.js sends "\r" for Enter and Shift+Enter alike, so TUI agents such as
 * Claude Code see a submit where the user wanted a line break. Native terminals
 * (Ghostty, kitty, iTerm2) send a distinct sequence. ESC + CR is the sequence
 * Claude Code's own `/terminal-setup` binds for editors with an xterm.js
 * terminal (VS Code, Cursor); agents read it as Alt/Option+Enter, i.e. "insert
 * a newline".
 */
export const SHIFT_ENTER_SEQUENCE = "\x1b\r";

type KeyLike = Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">;

/** Returns the bytes to send instead of xterm's default, or null to keep the default. */
export function terminalKeyOverride(ev: KeyLike): string | null {
  if (ev.key === "Enter" && ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
    return SHIFT_ENTER_SEQUENCE;
  }
  return null;
}
