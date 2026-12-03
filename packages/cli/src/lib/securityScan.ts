import { execFile } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ALLOWED_PACKAGE_LICENSE_SET } from './validateManifest';

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low';

export interface SecurityFinding {
  code:
    | 'EVAL'
    | 'NEW_FUNCTION'
    | 'CHILD_PROCESS'
    | 'FS_ACCESS'
    | 'PROCESS_ENV'
    | 'OBFUSCATION'
    | 'ENTERPRISE_IMPORT'
    | 'FRAMER_MOTION'
    | 'NETWORK_URL'
    | 'MISSING_SOURCE'
    | 'SYMLINK'
    | 'CVE'
    | 'LICENSE';
  severity: SecuritySeverity;
  file?: string;
  line?: number;
  message: string;
}

export interface CveFinding {
  id: string;
  packageName: string;
  severity: SecuritySeverity;
  title?: string;
}

export interface SecurityScanInput {
  packageDir: string;
  runtime: 'wasm' | 'trusted';
  kind: 'theme' | 'plugin';
  networkAllowlist?: readonly string[];
  checkAudit?: boolean;
  isCoreTheme?: boolean;
  auditHook?: (packageDir: string) => Promise<CveFinding[]>;
}

export interface SecurityScanReport {
  passed: boolean;
  findings: SecurityFinding[];
  cveFindings: CveFinding[];
  licenseViolations: string[];
  scannedFiles: string[];
}

const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts']);
const SKIP_DIRS = new Set(['node_modules', '.git']);
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Hosts that appear in markup and docs but are never fetched. */
const IGNORED_URL_HOSTS = new Set(['www.w3.org', 'w3.org', 'schema.org', 'json-schema.org']);

async function walk(root: string, rel = '', out: { files: string[]; symlinks: string[] } = { files: [], symlinks: [] }) {
  const entries = await readdir(path.join(root, rel), { withFileTypes: true });
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      out.symlinks.push(childRel);
      continue;
    }
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(root, childRel, out);
      continue;
    }
    if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) out.files.push(childRel);
  }
  return out;
}

/** Removes comments so commented-out code is not flagged, keeping line numbers stable. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (m, p1: string) => p1 + ' '.repeat(m.length - p1.length));
}

/** Folds `'ev' + 'al'` style concatenations into one literal so split names are still caught. */
function foldConcatenations(src: string): string {
  let prev: string;
  let cur = src;
  do {
    prev = cur;
    cur = cur.replace(/(['"`])([^'"`\n]*)\1\s*\+\s*(['"`])([^'"`\n]*)\3/g, (_m, q: string, a: string, _q2: string, b: string) => `${q}${a}${b}${q}`);
  } while (cur !== prev);
  return cur;
}

function lineOf(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src.charCodeAt(i) === 10) line++;
  return line;
}

interface Rule {
  code: SecurityFinding['code'];
  severity: SecuritySeverity;
  pattern: RegExp;
  message: string;
  applies?: (input: SecurityScanInput) => boolean;
}

const RULES: Rule[] = [
  { code: 'EVAL', severity: 'critical', pattern: /\beval\s*\(/g, message: 'eval() is not allowed' },
  {
    code: 'EVAL',
    severity: 'critical',
    pattern: /\[\s*(['"`])eval\1\s*\]/g,
    message: 'Dynamic eval access is not allowed',
  },
  { code: 'NEW_FUNCTION', severity: 'critical', pattern: /\bnew\s+Function\s*\(/g, message: 'new Function() is not allowed' },
  {
    code: 'NEW_FUNCTION',
    severity: 'critical',
    pattern: /(?<![\w$.])Function\s*\(\s*['"`]|\[\s*(['"`])Function\1\s*\]/g,
    message: 'Function constructor is not allowed',
  },
  {
    code: 'CHILD_PROCESS',
    severity: 'critical',
    pattern: /(['"`])(?:node:)?child_process\1/g,
    message: 'child_process is not allowed',
  },
  {
    code: 'FS_ACCESS',
    severity: 'high',
    pattern: /(?:from\s*|require\s*\(\s*|import\s*\(\s*)(['"`])(?:node:)?fs(?:\/promises)?\1/g,
    message: 'Filesystem access is not allowed in this runtime',
    applies: (i) => i.runtime === 'wasm' || i.kind === 'theme',
  },
  {
    code: 'FS_ACCESS',
    severity: 'high',
    pattern: /\b(?:readFile|readFileSync|writeFile|writeFileSync|readdir|readdirSync|rm|rmSync|unlink|unlinkSync|createReadStream|createWriteStream|open|openSync)\s*\(\s*(['"`])(?:\/|[A-Za-z]:\\|\.\.\/)/g,
    message: 'Filesystem access outside the package is not allowed',
  },
  {
    code: 'PROCESS_ENV',
    severity: 'high',
    pattern: /process\s*(?:\.\s*env|\[\s*(['"`])env\1\s*\])(?!\s*(?:\.\s*[A-Za-z_$][\w$]*|\[\s*(['"`])[A-Za-z_][\w]*\2\s*\]))/g,
    message: 'Bulk process.env access (secret harvesting) is not allowed',
  },
  {
    code: 'PROCESS_ENV',
    severity: 'high',
    pattern: /process\s*\.\s*env\s*\.\s*[A-Za-z_$][\w$]*/g,
    message: 'process.env is not available in this runtime',
    applies: (i) => i.runtime === 'wasm' || i.kind === 'theme',
  },
  {
    code: 'ENTERPRISE_IMPORT',
    severity: 'critical',
    pattern: /(['"`])@mastra\/[^'"`\n]*\/ee(?:\/[^'"`\n]*)?\1/g,
    message: 'Enterprise (ee/) imports are not allowed',
  },
  {
    code: 'FRAMER_MOTION',
    severity: 'high',
    pattern: /(['"`])framer-motion(?:\/[^'"`\n]*)?\1/g,
    message: 'framer-motion is not allowed in core themes',
    applies: (i) => i.kind === 'theme' && i.isCoreTheme === true,
  },
  {
    code: 'OBFUSCATION',
    severity: 'high',
    pattern: /(?:\\x[0-9a-fA-F]{2}){24,}|(?:\\u[0-9a-fA-F]{4}){16,}/g,
    message: 'Escaped payload looks obfuscated',
  },
  {
    code: 'OBFUSCATION',
    severity: 'high',
    pattern: /(['"`])[A-Za-z0-9+/=]{400,}\1/g,
    message: 'Long encoded string looks obfuscated',
  },
  {
    code: 'OBFUSCATION',
    severity: 'high',
    pattern: /String\s*\.\s*fromCharCode\s*\((?:\s*\d+\s*,){16,}/g,
    message: 'Character-code payload looks obfuscated',
  },
  {
    code: 'OBFUSCATION',
    severity: 'medium',
    pattern: /\batob\s*\(\s*(['"`])[A-Za-z0-9+/=]{40,}\1/g,
    message: 'Decoded base64 payload looks obfuscated',
  },
];

function scanSource(rel: string, src: string, input: SecurityScanInput, allowlist: ReadonlySet<string>): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  const code = foldConcatenations(stripComments(src));
  for (const rule of RULES) {
    if (rule.applies && !rule.applies(input)) continue;
    rule.pattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.pattern.exec(code)) !== null) {
      findings.push({ code: rule.code, severity: rule.severity, file: rel, line: lineOf(code, m.index), message: rule.message });
      if (m[0].length === 0) rule.pattern.lastIndex++;
    }
  }
  const urlRe = /https?:\/\/([A-Za-z0-9.-]+)(?::\d+)?/g;
  let u: RegExpExecArray | null;
  while ((u = urlRe.exec(code)) !== null) {
    const host = (u[1] ?? '').toLowerCase();
    if (IGNORED_URL_HOSTS.has(host) || allowlist.has(host)) continue;
    findings.push({
      code: 'NETWORK_URL',
      severity: 'high',
      file: rel,
      line: lineOf(code, u.index),
      message: `Network target ${host} is not on the networkAllowlist`,
    });
  }
  const longest = code.split('\n').reduce((max, l) => Math.max(max, l.length), 0);
  if (longest > 5000 && !rel.startsWith('dist/')) {
    findings.push({ code: 'OBFUSCATION', severity: 'medium', file: rel, message: 'Source has an unreadably long line' });
  }
  return findings;
}

function runPnpmAudit(packageDir: string): Promise<CveFinding[]> {
  return new Promise((resolve) => {
    execFile('pnpm', ['audit', '--json'], { cwd: packageDir, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (_err, stdout) => {
      try {
        const parsed = JSON.parse(stdout) as { advisories?: Record<string, { github_advisory_id?: string; id?: number; module_name?: string; severity?: string; title?: string }> };
        const out: CveFinding[] = Object.values(parsed.advisories ?? {}).map((a) => ({
          id: a.github_advisory_id ?? String(a.id ?? 'unknown'),
          packageName: a.module_name ?? 'unknown',
          severity: (['critical', 'high', 'medium', 'low'].includes(a.severity ?? '') ? a.severity : 'high') as SecuritySeverity,
          title: a.title,
        }));
        resolve(out);
      } catch {
        // An audit that cannot be read is treated as a failure: fail closed.
        resolve([{ id: 'AUDIT_UNAVAILABLE', packageName: '*', severity: 'high', title: 'Dependency audit could not be completed' }]);
      }
    });
  });
}

async function readLicenseViolations(packageDir: string): Promise<string[]> {
  const violations: string[] = [];
  for (const file of ['manifest.json', 'package.json']) {
    try {
      const raw = JSON.parse(await readFile(path.join(packageDir, file), 'utf8')) as { license?: unknown };
      if (raw.license !== undefined && (typeof raw.license !== 'string' || !ALLOWED_PACKAGE_LICENSE_SET.has(raw.license))) {
        violations.push(`${file}: ${String(raw.license)}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') violations.push(`${file}: unreadable`);
    }
  }
  return violations;
}

export async function runSecurityScan(input: SecurityScanInput): Promise<SecurityScanReport> {
  const root = path.resolve(input.packageDir);
  const allowlist = new Set((input.networkAllowlist ?? []).map((h) => h.toLowerCase()));
  const { files, symlinks } = await walk(root);
  const findings: SecurityFinding[] = symlinks.map((rel) => ({
    code: 'SYMLINK',
    severity: 'high',
    file: rel,
    message: 'Symlinks are not allowed inside a package',
  }));

  for (const rel of files) {
    const abs = path.join(root, rel);
    const info = await lstat(abs);
    if (info.size > MAX_FILE_BYTES) {
      findings.push({ code: 'OBFUSCATION', severity: 'medium', file: rel, message: 'File is too large to review' });
      continue;
    }
    findings.push(...scanSource(rel, await readFile(abs, 'utf8'), input, allowlist));
  }

  const sourceFiles = files.filter((f) => !f.startsWith('dist/'));
  if (input.runtime === 'trusted' && input.kind === 'plugin' && sourceFiles.length === 0) {
    findings.push({ code: 'MISSING_SOURCE', severity: 'critical', message: 'Trusted plugins must ship readable source for review' });
  }

  const licenseViolations = await readLicenseViolations(root);
  for (const v of licenseViolations) findings.push({ code: 'LICENSE', severity: 'high', message: `License not allowed: ${v}` });

  let cveFindings: CveFinding[] = [];
  if (input.checkAudit) {
    cveFindings = await (input.auditHook ?? runPnpmAudit)(root);
    for (const c of cveFindings) {
      if (c.severity === 'critical' || c.severity === 'high') {
        findings.push({ code: 'CVE', severity: c.severity, message: `${c.id} in ${c.packageName}${c.title ? `: ${c.title}` : ''}` });
      }
    }
  }

  return { passed: findings.length === 0, findings, cveFindings, licenseViolations, scannedFiles: files };
}
