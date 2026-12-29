/**
 * QUACK Phase 3 - Observation Layer: Diff Collector
 *
 * Captures file modifications, added/removed files, and structural content diffs.
 */

export interface FileDiff {
  readonly path: string;
  readonly changeType: "ADDED" | "MODIFIED" | "DELETED";
  readonly oldContent?: string;
  readonly newContent?: string;
  readonly lineCountDelta?: number;
}

export class DiffCollector {
  private _fileSnapshots: Map<string, string> = new Map();

  public recordSnapshot(path: string, content: string): void {
    this._fileSnapshots.set(path, content);
  }

  public computeDiff(path: string, currentContent?: string): FileDiff | undefined {
    const previous = this._fileSnapshots.get(path);

    if (previous === undefined && currentContent !== undefined) {
      const lineCount = currentContent.split("\n").length;
      return {
        path,
        changeType: "ADDED",
        newContent: currentContent,
        lineCountDelta: lineCount,
      };
    }

    if (previous !== undefined && currentContent === undefined) {
      const lineCount = previous.split("\n").length;
      return {
        path,
        changeType: "DELETED",
        oldContent: previous,
        lineCountDelta: -lineCount,
      };
    }

    if (previous !== undefined && currentContent !== undefined) {
      if (previous === currentContent) {
        return undefined; // No change
      }
      const oldLines = previous.split("\n").length;
      const newLines = currentContent.split("\n").length;
      return {
        path,
        changeType: "MODIFIED",
        oldContent: previous,
        newContent: currentContent,
        lineCountDelta: newLines - oldLines,
      };
    }

    return undefined;
  }

  public clear(): void {
    this._fileSnapshots.clear();
  }
}
