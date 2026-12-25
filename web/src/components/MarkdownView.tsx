import { isValidElement, memo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy } from "lucide-react";
import { copyText, cx } from "../lib/utils";

function CodeBlock({ children }: { children?: ReactNode }) {
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  let language = "";
  if (isValidElement(children)) {
    const className = (children.props as { className?: unknown }).className;
    if (typeof className === "string") {
      const match = /language-([\w+#.-]+)/u.exec(className);
      if (match) language = match[1];
    }
  }
  const copy = async () => {
    const text = preRef.current?.textContent ?? "";
    if (await copyText(text)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };
  return (
    <div className="code-block">
      <div className="code-block-bar">
        <span className="code-lang">{language || "code"}</span>
        <button type="button" className="code-copy" onClick={copy} title="Copy code" aria-label="Copy code">
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre ref={preRef}>{children}</pre>
    </div>
  );
}

const components: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  a: ({ children, href, title }) => (
    <a href={href} title={title} target="_blank" rel="noopener noreferrer nofollow">
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="table-wrap">
      <table>{children}</table>
    </div>
  ),
};

interface MarkdownViewProps {
  content: string;
  className?: string;
}

function MarkdownViewImpl({ content, className }: MarkdownViewProps) {
  return (
    <div className={cx("markdown", className)} dir="auto">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
}

export const MarkdownView = memo(MarkdownViewImpl);
export default MarkdownView;
