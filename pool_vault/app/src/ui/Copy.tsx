// A copy-to-clipboard control for values that must be pasted exactly.

import { useState } from "react";
import { Icon } from "./components";

export function Copy({ text, label = "Copy", variant = "link" }: { text: string; label?: string; variant?: "link" | "button" }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 1500);
  }

  const shown = state === "copied" ? "Copied" : state === "failed" ? "Select it by hand" : label;
  if (variant === "button") {
    return (
      <button className="btn" onClick={() => void copy()}>
        <Icon name={state === "copied" ? "check" : "copy"} size={15} />
        {shown}
      </button>
    );
  }
  return (
    <button className="link copy" onClick={() => void copy()}>
      {shown}
    </button>
  );
}
