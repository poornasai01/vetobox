import { useState } from "react";

import { Check, Copy, ShieldAlert } from "lucide-react";

import { Button } from "../ui/Button";

interface CodeViewerProps {
  code: string | null;
  pendingTool: string | null;
  unavailable?: boolean;
}

const TOKEN_PATTERN =
  /(\/\/.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:const|let|var|await|return|if|else|async|function|true|false|null|undefined|new)\b|\b\d+(?:\.\d+)?\b)/g;

function tokenClass(token: string): string {
  if (token.startsWith("//")) {
    return "syntax-comment";
  }

  if (token.startsWith('"') || token.startsWith("'")) {
    return "syntax-string";
  }

  if (/^\d/.test(token)) {
    return "syntax-number";
  }

  if (
    /^(const|let|var|await|return|if|else|async|function|true|false|null|undefined|new)$/.test(
      token,
    )
  ) {
    return "syntax-keyword";
  }

  return "";
}

function highlightLine(line: string) {
  return line.split(TOKEN_PATTERN).map((token, index) => (
    <span key={index} className={tokenClass(token)}>
      {token}
    </span>
  ));
}

export function CodeViewer({ code, pendingTool, unavailable = false }: CodeViewerProps) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">(
    "idle",
  );

  const lines = (code ?? (unavailable ? "// Original execution source is unavailable in this browser." : "// No submitted script yet.")).split("\n");

  async function copyCode(): Promise<void> {
    if (!code) {
      return;
    }

    try {
      await navigator.clipboard.writeText(code);

      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  }

  return (
    <div className="code-viewer">
      <div className="code-viewer-toolbar">
        <span className="muted-label">
          JavaScript · {code ? lines.length : 0} lines
        </span>

        <Button
          variant="ghost"
          disabled={!code}
          onClick={() => void copyCode()}
          aria-label="Copy execution JavaScript"
        >
          {copyStatus === "copied" ? <Check size={14} /> : <Copy size={14} />}

          {copyStatus === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>

      {copyStatus === "failed" && (
        <p className="code-copy-error" role="alert">
          Clipboard unavailable. Select the code to copy it manually.
        </p>
      )}

      {pendingTool && (
        <div className="code-pending-banner" role="status">
          <ShieldAlert size={16} />

          <div>
            <strong>Execution suspended</strong>

            <code>{pendingTool}</code>
          </div>
        </div>
      )}

      <div
        className="code-scroll"
        tabIndex={0}
        aria-label="Execution JavaScript source"
      >
        <pre>
          <code>
            {lines.map((line, index) => (
              <span className="code-line" key={index}>
                <span className="code-line-number" aria-hidden="true">
                  {index + 1}
                </span>

                <span className="code-line-content">{highlightLine(line)}</span>

                {"\n"}
              </span>
            ))}
          </code>
        </pre>
      </div>
    </div>
  );
}
