'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'

export interface CodeBlockProps {
  code: string
  language?: string
  filename?: string
}

type TokenKind = 'comment' | 'string' | 'number' | 'keyword'

const KEYWORDS = new Set([
  'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'default', 'def', 'defer', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'fn', 'for', 'from', 'func', 'function', 'if', 'import', 'in', 'interface', 'let', 'new', 'nil',
  'null', 'package', 'return', 'static', 'struct', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'type', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield',
])

const TOKEN_PATTERN =
  /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|#[^\n]*)|("(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|`(?:\\.|[^`\\])*`?)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][\w$]*\b)/g

const TOKEN_CLASS: Record<TokenKind, string> = {
  comment: 'text-muted-foreground italic',
  string: 'text-foreground',
  number: 'text-foreground',
  keyword: 'text-foreground font-semibold',
}

/** Splits code into plain strings and token spans. Output is React text nodes only. */
export function tokenizeCode(code: string): ReactNode[] {
  const nodes: ReactNode[] = []
  let last = 0
  let key = 0
  for (const match of code.matchAll(TOKEN_PATTERN)) {
    const index = match.index ?? 0
    let kind: TokenKind | null = null
    if (match[1] !== undefined) kind = 'comment'
    else if (match[2] !== undefined) kind = 'string'
    else if (match[3] !== undefined) kind = 'number'
    else if (match[4] !== undefined && KEYWORDS.has(match[4])) kind = 'keyword'
    if (kind === null) continue
    if (index > last) nodes.push(code.slice(last, index))
    nodes.push(
      <span key={key++} data-token={kind} className={TOKEN_CLASS[kind]}>
        {match[0]}
      </span>,
    )
    last = index + match[0].length
  }
  if (last < code.length) nodes.push(code.slice(last))
  return nodes
}

export function CodeBlock({ code, language, filename }: CodeBlockProps) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  const label = filename ?? language

  return (
    <div className="my-4 text-foreground" data-lexical-block="code">
      <div className="flex items-center justify-between gap-2 pb-2 text-xs text-muted-foreground">
        <span data-code-label>{label ?? ''}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy code to clipboard"
          className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground"
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <span className="sr-only" role="status" aria-live="polite">
          {copied ? 'Copied to clipboard' : ''}
        </span>
      </div>
      <pre className="rounded-lg border border-border bg-muted p-4 font-mono text-sm overflow-x-auto">
        <code data-language={language}>{tokenizeCode(code)}</code>
      </pre>
    </div>
  )
}
