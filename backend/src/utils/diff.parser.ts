export interface ParsedFileDiff {
  filePath: string;
  previousFilePath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  patch: string;
  isIgnored: boolean;
  ignoreReason?: string;
  /** Set when a person should be told that this file was not reviewed. */
  unreviewedReason?: string;
}

export interface ParsedDiffSummary {
  totalFiles: number;
  reviewableFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  files: ParsedFileDiff[];
  /** Changed files that were never fetched because of MAX_DIFF_FILES. */
  filesBeyondLimit?: number;
}

export class DiffParser {
  private static readonly IGNORED_EXTENSIONS = [
    '.lock',
    '.svg',
    '.png',
    '.jpg',
    '.jpeg',
    '.gif',
    '.ico',
    '.pdf',
    '.zip',
    '.tar',
    '.gz',
    '.map',
    '.min.js',
    '.min.css',
  ];

  private static readonly IGNORED_FILENAMES = [
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'Cargo.lock',
    'composer.lock',
    'poetry.lock',
    'Gemfile.lock',
  ];

  /**
   * Files that are very likely to contain credentials. They are excluded from
   * the diff *before* it is sent to the AI provider so secrets never leave the
   * server, and they are never echoed back in review comments.
   */
  private static readonly SECRET_FILE_PATTERNS: RegExp[] = [
    /(^|\/)\.env(\..+)?$/i,
    /(^|\/)\.npmrc$/i,
    /(^|\/)\.netrc$/i,
    /(^|\/)\.pypirc$/i,
    /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
    /\.(pem|key|p12|pfx|keystore|jks)$/i,
    /(^|\/)secrets?\.(json|ya?ml|toml|ini|env)$/i,
    /(^|\/)credentials?(\.|$)/i,
    /(^|\/)service[-_]?account.*\.json$/i,
    /(^|\/)terraform\.tfstate(\.backup)?$/i,
    /(^|\/)kubeconfig$/i,
  ];

  private static readonly SECRET_CONTENT_PATTERNS: RegExp[] = [
    /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bgh[pousr]_[A-Za-z0-9]{36,}\b/,
    /\bsk-[A-Za-z0-9_-]{32,}\b/,
  ];

  /** Determine if a file should be ignored during AI code review. */
  public static shouldIgnoreFile(filePath: string): { ignore: boolean; reason?: string } {
    const fileName = filePath.split('/').pop() || filePath;

    if (this.IGNORED_FILENAMES.includes(fileName)) {
      return { ignore: true, reason: 'Generated package lock file' };
    }

    if (this.isSecretFile(filePath)) {
      return { ignore: true, reason: 'Potential secret or credential file' };
    }

    for (const ext of this.IGNORED_EXTENSIONS) {
      if (filePath.endsWith(ext)) {
        return { ignore: true, reason: `Ignored file type (${ext})` };
      }
    }

    return { ignore: false };
  }

  private static isSecretFile(filePath: string): boolean {
    return this.SECRET_FILE_PATTERNS.some((pattern) => pattern.test(filePath));
  }

  /** True when a patch appears to contain a credential that must not be sent to an LLM. */
  public static patchContainsSecret(patch: string | undefined): boolean {
    if (!patch) return false;
    return this.SECRET_CONTENT_PATTERNS.some((pattern) => pattern.test(patch));
  }

  /**
   * Parse GitHub pulls.listFiles response into structured diff objects.
   */
  public static parseGitHubFiles(
    files: Array<{
      filename: string;
      previous_filename?: string;
      status: string;
      additions: number;
      deletions: number;
      changes: number;
      patch?: string;
    }>
  ): ParsedDiffSummary {
    let totalAdditions = 0;
    let totalDeletions = 0;
    let reviewableCount = 0;

    const parsedFiles: ParsedFileDiff[] = files.map((file) => {
      totalAdditions += file.additions;
      totalDeletions += file.deletions;

      const ignoreCheck = this.shouldIgnoreFile(file.filename);
      const isDeleted = file.status === 'removed' || file.status === 'deleted';
      const hasSecret = this.patchContainsSecret(file.patch);

      const isIgnored = ignoreCheck.ignore || isDeleted || !file.patch || hasSecret;
      const ignoreReason =
        ignoreCheck.reason ||
        (isDeleted
          ? 'Deleted file'
          : !file.patch
            ? 'No text diff'
            : hasSecret
              ? 'Diff contains potential credentials'
              : undefined);

      if (!isIgnored) {
        reviewableCount++;
      }

      // Lock files, images and deletions are skipped on purpose and need no notice.
      const unreviewedReason = isDeleted
        ? undefined
        : hasSecret || this.isSecretFile(file.filename)
          ? 'may contain credentials, so it was not sent to the AI'
          : !ignoreCheck.ignore && !file.patch && file.additions + file.deletions > 0
            ? 'GitHub provides no diff for it, usually because it is too large'
            : undefined;

      return {
        filePath: file.filename,
        previousFilePath: file.previous_filename,
        status: (file.status === 'removed' ? 'deleted' : file.status) as ParsedFileDiff['status'],
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch || '',
        isIgnored,
        ignoreReason,
        unreviewedReason,
      };
    });

    return {
      totalFiles: files.length,
      reviewableFiles: reviewableCount,
      totalAdditions,
      totalDeletions,
      files: parsedFiles,
    };
  }

  /**
   * Extract line number map from a patch hunk (added lines only).
   */
  public static extractHunkLines(patch: string): Array<{ newNumber: number; content: string }> {
    const lines = patch.split('\n');
    const result: Array<{ newNumber: number; content: string }> = [];
    let currentNewLine = 0;

    for (const line of lines) {
      // Look for hunk header @@ -start,len +start,len @@
      const hunkHeader = line.match(/^@@\s+-[0-9]+(?:,[0-9]+)?\s+\+([0-9]+)(?:,[0-9]+)?\s+@@/);
      if (hunkHeader && hunkHeader[1]) {
        currentNewLine = parseInt(hunkHeader[1], 10);
        continue;
      }

      // "\ No newline at end of file" is metadata, not a diff line.
      if (line.startsWith('\\')) {
        continue;
      }

      if (line.startsWith('+')) {
        result.push({ newNumber: currentNewLine, content: line.substring(1) });
        currentNewLine++;
      } else if (line.startsWith('-')) {
        // Deletions do not increment the new-file line counter.
        continue;
      } else {
        // Context line
        currentNewLine++;
      }
    }

    return result;
  }

  /**
   * Cuts the real diff lines around a finding, with a correct hunk header.
   * Returns null when the line is not in the diff.
   */
  public static extractContext(
    patch: string | undefined,
    lineNumber: number,
    side: 'LEFT' | 'RIGHT' = 'RIGHT',
    radius = 4
  ): string | null {
    if (!patch) return null;

    let oldNo = 0;
    let newNo = 0;
    let hunk: Array<{ text: string; oldNo: number; newNo: number }> = [];
    let hit = -1;

    for (const text of patch.split('\n')) {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
      if (header) {
        if (hit >= 0) break;
        hunk = [];
        oldNo = Number(header[1]);
        newNo = Number(header[2]);
        continue;
      }
      if (text.startsWith('\\')) continue; // "\ No newline at end of file"

      const added = text.startsWith('+');
      const removed = text.startsWith('-');
      if (hit < 0 && (side === 'LEFT' ? removed && oldNo === lineNumber : !removed && newNo === lineNumber)) {
        hit = hunk.length;
      }
      hunk.push({ text, oldNo, newNo });
      if (!added) oldNo += 1;
      if (!removed) newNo += 1;
    }

    if (hit < 0) return null;

    const lines = hunk.slice(Math.max(0, hit - radius), hit + radius + 1);
    const count = (skip: string) => lines.filter((line) => !line.text.startsWith(skip)).length;
    const first = lines[0]!;
    return [
      `@@ -${first.oldNo},${count('+')} +${first.newNo},${count('-')} @@`,
      ...lines.map((line) => line.text),
    ].join('\n');
  }

  /**
   * Finds the exact lines a suggested fix replaces, and returns the fix ready
   * to be committed. The model quotes the code it wants to replace; the quote
   * must match the new file line for line, otherwise null is returned. Models
   * miscount lines, so the match nearest to `lineNumber` wins.
   */
  public static locateReplacement(
    patch: string | undefined,
    lineNumber: number,
    original: string | null | undefined,
    suggestion: string | null | undefined
  ): { startLine: number; endLine: number; code: string } | null {
    if (!patch || !original?.trim() || suggestion === null || suggestion === undefined) return null;

    const toLines = (code: string) =>
      code
        .replace(/^\s*```[^\n]*\n([\s\S]*?)\n?```\s*$/, '$1')
        .replace(/\r/g, '')
        .replace(/^(?:[ \t]*\n)+|\s+$/g, '')
        .split('\n');
    const wanted = toLines(original);
    const replacement = toLines(suggestion);

    // New-file lines of the patch. A hunk header leaves a gap in the numbers.
    const lines: Array<{ no: number; text: string; added: boolean }> = [];
    let no = 0;
    for (const raw of patch.split('\n')) {
      const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (header) no = Number(header[1]);
      else if (!raw.startsWith('-') && !raw.startsWith('\\')) {
        lines.push({ no, text: raw.slice(1).replace(/\r$/, ''), added: raw.startsWith('+') });
        no += 1;
      }
    }

    // `const rows = await …` and `const rows = db …` are the same statement.
    const statementHead = (text: string) => text.trim().split(/[=({]/)[0]!.trim();
    const indentOf = (text: string) => /^\s*/.exec(text)![0];
    let best: { startLine: number; endLine: number; code: string } | null = null;
    let bestDistance = Infinity;

    for (let start = 0; start + wanted.length <= lines.length; start += 1) {
      const run = lines.slice(start, start + wanted.length);
      const startLine = run[0]!.no;
      const endLine = run[run.length - 1]!.no;
      if (endLine - startLine !== run.length - 1 || !run.some((line) => line.added)) continue;

      // Models often drop the common indentation; restore it, but only when
      // the same amount is missing from every line.
      const actualIndent = indentOf(run[0]!.text);
      const quotedIndent = indentOf(wanted[0]!);
      if (!actualIndent.endsWith(quotedIndent)) continue;
      const missing = actualIndent.slice(0, actualIndent.length - quotedIndent.length);
      const matches = run.every(
        (line, index) => line.text.trimEnd() === (wanted[index]!.trim() ? missing + wanted[index]!.trimEnd() : '')
      );
      if (!matches) continue;

      const distance = lineNumber < startLine ? startLine - lineNumber : Math.max(0, lineNumber - endLine);
      if (distance < bestDistance) {
        const code = replacement.map((line) => (line.trim() ? missing + line : '')).join('\n');
        // A fix that changes nothing is not worth a button.
        if (code === run.map((line) => line.text.trimEnd()).join('\n')) return null;
        // Quoting one line but rewriting two would leave the second one in the
        // file twice. Such a fix may be shown, but never committed.
        const neighbours = [...lines.slice(Math.max(0, start - 3), start), ...lines.slice(start + run.length, start + run.length + 3)];
        const untouched = new Set(neighbours.map((line) => statementHead(line.text)));
        const quoted = new Set(run.map((line) => statementHead(line.text)));
        const repeats = replacement.map(statementHead).some((head) => head.length > 3 && untouched.has(head) && !quoted.has(head));
        best = repeats ? null : { startLine, endLine, code };
        bestDistance = distance;
      }
    }
    return best;
  }

  /**
   * Builds the set of `path:line` positions that GitHub will accept as inline
   * review comments (added lines on the RIGHT side).
   */
  public static buildValidRightLines(
    files: Array<{ filename: string; patch?: string; status?: string }>
  ): Set<string> {
    const valid = new Set<string>();

    for (const file of files) {
      if (!file.patch) continue;
      for (const line of this.extractHunkLines(file.patch)) {
        valid.add(`${file.filename}:${line.newNumber}`);
      }
    }

    return valid;
  }
}
