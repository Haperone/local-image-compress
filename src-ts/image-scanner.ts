import * as obsidian from "obsidian";
import { getLogTag, getVaultFileByPath, getVaultFolderPath, isExternalFile, normalizeVaultPath, resolveVaultDotSegments, vaultBasename, vaultFileExtension } from "./utils";
import type LocalImageCompressPlugin from "./plugin";

type ImageLookup = {
  byName: Map<string, obsidian.TFile[]>;
};

const MARKDOWN_IMAGE_TARGET_MAX_PAREN_DEPTH = 100;
const MARKDOWN_IMAGE_TARGET_MAX_LENGTH = 4096;

function isEscaped(content: string, index: number) {
  let start = index;
  while (start > 0 && content[start - 1] === "\\") {
    start--;
  }
  return (index - start) % 2 !== 0;
}

export class ImageScanner {
  private readonly plugin: LocalImageCompressPlugin;
  private imageLookupCache: { source: obsidian.TFile[]; lookup: ImageLookup } | null;

  constructor(plugin: LocalImageCompressPlugin) {
    this.plugin = plugin;
    this.imageLookupCache = null;
  }

  isCompressibleImageTarget(imagePath: string | null | undefined) {
    const extension = vaultFileExtension(imagePath || "").toLowerCase();
    return ["png", "jpg", "jpeg"].includes(extension);
  }

  normalizeEmbeddedImageTarget(rawTarget: unknown): string | null {
    let target = typeof rawTarget === "string" ? rawTarget.trim() : "";
    if (!target) {
      return null;
    }
    if (target.startsWith("<")) {
      const closingIndex = target.indexOf(">");
      if (closingIndex === -1) {
        return null;
      }
      target = target.slice(1, closingIndex);
    } else {
      target = target.replace(/\s+(['"]).*\1\s*$/, "").trim();
    }
    const targetBeforeHash = target.split("#")[0] || "";
    target = (targetBeforeHash.split("?")[0] || "").trim();
    target = target.replace(/^\.\/+/, "");
    try {
      target = decodeURIComponent(target);
    } catch (error) {
      console.debug(getLogTag(this.plugin), "Failed to decode embedded image target:", error);
    }
    target = target.replace(/\\([() |])/g, "$1");
    // Validate after decoding, before path normalization can hide a URI or UNC prefix.
    if (/^(?:[a-z][a-z0-9+.-]*:|[/\\]{2})/i.test(target.trimStart())) {
      return null;
    }
    return this.isCompressibleImageTarget(target) ? target : null;
  }

  stripMarkdownCode(content: string): string {
    const lines = String(content || "").split("\n");
    let fence: { marker: string; length: number } | null = null;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index] || "";
      const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
      const marker = match?.[2] || "";
      const suffix = match?.[3] || "";
      if (fence) {
        if (marker[0] === fence.marker && marker.length >= fence.length && /^[ \t\r]*$/.test(suffix)) {
          fence = null;
        }
        lines[index] = line.replace(/[^\r]/g, " ");
        continue;
      }
      if (marker && !(marker[0] === "`" && suffix.includes("`"))) {
        fence = { marker: marker[0] || "", length: marker.length };
        lines[index] = line.replace(/[^\r]/g, " ");
      }
    }

    const withoutFences = lines.join("\n");
    const runs: Array<{ start: number; length: number; nextSame: number }> = [];
    for (let index = 0; index < withoutFences.length;) {
      if (withoutFences[index] !== "`") {
        index++;
        continue;
      }
      const start = index;
      while (withoutFences[index] === "`") {
        index++;
      }
      runs.push({ start, length: index - start, nextSame: -1 });
    }
    const nextRunByLength = new Map<number, number>();
    for (let index = runs.length - 1; index >= 0; index--) {
      const run = runs[index];
      if (!run) {
        continue;
      }
      run.nextSame = nextRunByLength.get(run.length) ?? -1;
      nextRunByLength.set(run.length, index);
    }

    let cursor = 0;
    let stripped = "";
    for (let runIndex = 0; runIndex < runs.length;) {
      const openingRun = runs[runIndex];
      if (!openingRun || openingRun.nextSame === -1) {
        runIndex++;
        continue;
      }
      const closingRun = runs[openingRun.nextSame];
      if (!closingRun) {
        runIndex++;
        continue;
      }
      stripped += withoutFences.slice(cursor, openingRun.start);
      const codeEnd = closingRun.start + closingRun.length;
      stripped += withoutFences.slice(openingRun.start, codeEnd).replace(/[^\r\n]/g, " ");
      cursor = codeEnd;
      runIndex = openingRun.nextSame + 1;
    }
    return stripped + withoutFences.slice(cursor);
  }

  getWikiTargetBeforeAlias(rawTarget: string): string {
    let escaped = false;
    for (let index = 0; index < rawTarget.length; index++) {
      const char = rawTarget[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === "|") {
        return rawTarget.slice(0, index);
      }
    }
    return rawTarget;
  }

  buildImageLookup(allFiles: obsidian.TFile[]): ImageLookup {
    if (this.imageLookupCache?.source === allFiles) {
      return this.imageLookupCache.lookup;
    }
    const byName = new Map<string, obsidian.TFile[]>();
    for (const file of allFiles) {
      if (!this.plugin.isImageFile(file)) {
        continue;
      }
      const namedFiles = byName.get(file.name) || [];
      namedFiles.push(file);
      byName.set(file.name, namedFiles);
    }
    const lookup = { byName };
    this.imageLookupCache = { source: allFiles, lookup };
    return lookup;
  }

  invalidateImageLookupCache() {
    this.imageLookupCache = null;
  }

  resolveNoteRelativeTarget(target: string, notePath: string): string | null {
    const normalizedTarget = String(target || "").replace(/\\/g, "/");
    if (!normalizedTarget || normalizedTarget.startsWith("/") || /^[a-zA-Z]:/.test(normalizedTarget)) {
      return null;
    }
    const normalizedNotePath = String(notePath || "").replace(/\\/g, "/");
    const noteDir = getVaultFolderPath(normalizedNotePath);
    const resolved = resolveVaultDotSegments(noteDir ? `${noteDir}/${normalizedTarget}` : normalizedTarget);
    if (!resolved || resolved === "." || resolved === ".." || resolved.startsWith("../")) {
      return null;
    }
    return resolved;
  }

  resolveImageTarget(target: string, getLookup: () => ImageLookup, notePath = "", preferNoteRelative = false): obsidian.TFile | null {
    const normalizedTarget = normalizeVaultPath(target);
    if (!normalizedTarget || normalizedTarget.startsWith("/")) {
      return null;
    }
    const relative = preferNoteRelative ? this.resolveNoteRelativeTarget(normalizedTarget, notePath) : null;
    if (relative && relative !== normalizedTarget) {
      const file = getVaultFileByPath(this.plugin.app.vault, relative);
      if (file && this.plugin.isImageFile(file)) {
        return file;
      }
    }
    if (normalizedTarget.split("/").includes("..")) {
      return null;
    }
    const directFile = getVaultFileByPath(this.plugin.app.vault, normalizedTarget);
    if (directFile && this.plugin.isImageFile(directFile)) {
      return directFile;
    }
    const namedFiles = getLookup().byName.get(vaultBasename(normalizedTarget)) || [];
    const candidates = normalizedTarget.includes("/")
      ? namedFiles.filter((file) => file.path === normalizedTarget || file.path.endsWith(`/${normalizedTarget}`))
      : namedFiles;
    if (candidates.length === 1) {
      return candidates[0] ?? null;
    }
    if (candidates.length > 1) {
      console.warn(getLogTag(this.plugin), "Ambiguous image embed target skipped:", normalizedTarget, candidates.map((file) => file.path));
    }
    return null;
  }

  extractMarkdownImageTargets(content: string): string[] {
    const targets: string[] = [];
    let cursor = 0;
    while (cursor < content.length) {
      const start = content.indexOf("![", cursor);
      if (start === -1) {
        break;
      }
      cursor = start + 2;
      if (isEscaped(content, start)) {
        continue;
      }

      // Only a destination immediately following this label can be its image.
      let brackets = 1;
      while (cursor < content.length && brackets > 0) {
        const char = content[cursor];
        if (char === "!" && content[cursor + 1] === "[") {
          break;
        }
        cursor++;
        if (char === "\\") {
          cursor++;
        } else if (char === "[") {
          brackets++;
        } else if (char === "]") {
          brackets--;
        }
      }
      if (brackets !== 0 || content[cursor] !== "(") {
        continue;
      }

      const targetStart = ++cursor;
      let depth = 0;
      let nextImage = -1;
      while (cursor < content.length && cursor - targetStart <= MARKDOWN_IMAGE_TARGET_MAX_LENGTH) {
        const char = content[cursor];
        if (char === "\\") {
          cursor += 2;
          continue;
        }
        if (nextImage === -1 && char === "!" && content[cursor + 1] === "[") {
          nextImage = cursor;
        }
        if (char === "(") {
          if (++depth > MARKDOWN_IMAGE_TARGET_MAX_PAREN_DEPTH) {
            break;
          }
        } else if (char === ")") {
          if (depth === 0) {
            targets.push(content.slice(targetStart, cursor));
            nextImage = -1;
            cursor++;
            break;
          }
          depth--;
        }
        cursor++;
      }
      if (nextImage !== -1) {
        cursor = nextImage;
      }
    }
    return targets;
  }

  async getImagesInNote(file: obsidian.TFile): Promise<obsidian.TFile[]> {
    if (isExternalFile(file)) {
      return [];
    }
    try {
      const content = await this.plugin.app.vault.cachedRead(file);
      if (this.plugin.isUnloading) {
        return [];
      }
      const searchableContent = this.stripMarkdownCode(content);
      const targets: Array<{ target: string; preferNoteRelative: boolean }> = [];
      let match: RegExpExecArray | null;
      const wikiImageRegex = /!\[\[([^\][\r\n]+)\]\]/g;
      while ((match = wikiImageRegex.exec(searchableContent)) !== null) {
        const rawWikiTarget = match[1];
        if (!rawWikiTarget || isEscaped(searchableContent, match.index)) {
          continue;
        }
        const wikiTarget = this.normalizeEmbeddedImageTarget(this.getWikiTargetBeforeAlias(rawWikiTarget));
        if (wikiTarget) {
          targets.push({ target: wikiTarget, preferNoteRelative: false });
        }
      }
      for (const markdownRawTarget of this.extractMarkdownImageTargets(searchableContent)) {
        const markdownTarget = this.normalizeEmbeddedImageTarget(markdownRawTarget);
        if (markdownTarget) {
          targets.push({ target: markdownTarget, preferNoteRelative: true });
        }
      }
      if (targets.length === 0) {
        return [];
      }
      const imageFiles: obsidian.TFile[] = [];
      const seenPaths = new Set<string>();
      let lookup: ImageLookup | undefined;
      const getLookup = () => lookup ??= this.buildImageLookup(this.plugin.app.vault.getFiles());
      for (const { target, preferNoteRelative } of targets) {
        const foundFile = this.resolveImageTarget(target, getLookup, file.path, preferNoteRelative);
        if (foundFile && !seenPaths.has(foundFile.path)) {
          seenPaths.add(foundFile.path);
          imageFiles.push(foundFile);
        }
      }
      return imageFiles;
    } catch {
      return [];
    }
  }
}
