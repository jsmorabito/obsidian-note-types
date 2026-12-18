import { getIcon, Notice, Plugin, TFile } from 'obsidian';
import { DEFAULT_SETTINGS, MyPluginSettingTab } from './settings.ts';
import { PluginSettings, NoteType, CommandSpec, RelationType } from './types.ts';
import {
  ensureRelationTypes, resolvedRelation, linkResolvesTo, resolveLinktext, RelationSides,
  relationLinkText, stripLinktext, toEntryArray, collapseEntries,
} from './relations.ts';
import { RelationTargetModal } from './ui/relation-target-modal.ts';
import { isUrl, nameToCommandSlug, uniqueCommandSlug, stringifyFrontmatterValue } from './utils/helpers.ts';
import { fetchPageTitle } from './utils/fetch-title.ts';
import { VALID_STATUSES, statusSvg } from './utils/status-svg.ts';
import { prependIconSpan } from './utils/icon-mask.ts';
import { FFW_VIEW_TYPE } from './utils/ffw-utils.ts';
import { FilteredFileModal } from './ui/filtered-file-modal.ts';
import { NewNoteModal } from './ui/new-note-modal.ts';
import { buildNoteType, effectiveSaveLocation } from './utils/note-type-factory.ts';
import { CreateNoteTypeModal } from './ui/create-note-type-modal.ts';
import { CombinedNewNoteModal } from './ui/combined-new-note-modal.ts';
import { NoteTypeSuggest } from './ui/note-type-suggest.ts';
import { NotePreviewPopup } from './ui/note-preview-popup.ts';
import { createApi, NoteTypesApi, RelationRef } from './api.ts';
import { registerCliHandlers } from './commands/cli.ts';
import { communityPluginSettings, corePlugins, hotkeyManager, submenuOf } from './utils/obsidian-internals.ts';
import { FilteredFilesWidgetView } from './views/filtered-files-widget.ts';
import { buildNoteLinkViewPlugin, refreshNoteLinkStylesEffect } from './views/note-link-view-plugin.ts';
import { buildNoteTagViewPlugin } from './views/note-tag-view-plugin.ts';
import { buildNoteLinkStackPlugin } from './views/note-link-stack-plugin.ts';
import { buildInlineTypedNote, startInlineTypedNote } from './views/inline-typed-note.ts';
import type { TriggerProvider } from './trigger-registry.ts';

// Command reference type returned by addCommand
type CommandRef = { name: string };

export class FilteredFileCommandsPlugin extends Plugin {
  settings!: PluginSettings;
  commandRefs: Record<string, CommandRef> = {};
  registeredCommandIds = new Set<string>();

  styledNoteBasenames:  Set<string> = new Set();
  styledNotePaths:      Set<string> = new Set();
  /** file path → link colour, for styled types that set `linkColor`. */
  styledNoteColors:     Map<string, string> = new Map();
  /** file path → link icon id, for styled types with `showLinkIcon` on. */
  styledNoteIcons:      Map<string, string> = new Map();
  previewNoteBasenames: Set<string> = new Set();
  previewNotePaths:     Set<string> = new Set();
  statusNoteMap:        Map<string, string> = new Map();

  private previewPopup!: NotePreviewPopup;

  /** Read by other plugins (such as Canvas Plus); see api.ts. */
  readonly api: NoteTypesApi = createApi(this);

  // ── Trigger provider registry ─────────────────────────────────────────────────

  /**
   * External plugins can contribute items to the @ trigger menu by calling
   * registerTriggerProvider(). They should call unregisterTriggerProvider()
   * in their own onunload() to avoid holding a dead reference.
   */
  readonly triggerProviders: Map<string, TriggerProvider> = new Map();

  registerTriggerProvider(provider: TriggerProvider): void {
    this.triggerProviders.set(provider.id, provider);
  }

  unregisterTriggerProvider(id: string): void {
    this.triggerProviders.delete(id);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────────

  async onload(): Promise<void> {
    await this.loadSettings();

    this.addSettingTab(new MyPluginSettingTab(this.app, this));

    // ── Filtered Files Widget ───────────────────────────────────────────────────
    this.registerView(FFW_VIEW_TYPE, (leaf) => new FilteredFilesWidgetView(leaf, this));
    if (this.settings.filteredWidgetEnabled) {
      this.refreshWidgetRibbonIcon();
      this.addCommand({
        id:       'ffc-open-filtered-files-widget',
        name:     'Open filtered files widget',
        callback: () => this.activateWidgetView(),
      });
    }

    if (this.settings.filteredCommandsEnabled) {
      for (const cmd of this.settings.commands) this.registerFilterCommand(cmd);
    }
    for (const noteType of this.settings.noteTypes) {
      this.registerNoteTypeCommand(noteType);
      if (noteType.enableFindCommand) this.registerFindCommand(noteType);
    }
    this.registerNewNoteCommand();
    registerCliHandlers(this);

    this.registerEditorSuggest(new NoteTypeSuggest(this.app, this));

    // ── Note link styling ────────────────────────────────────────────────────────
    this.buildStyledNoteSet();

    this.previewPopup = new NotePreviewPopup(this);
    this.register(() => this.previewPopup.destroy());

    this.registerMarkdownPostProcessor((el, ctx) => {
      el.querySelectorAll('a.internal-link[data-href]').forEach((link) => {
        const href     = (link.getAttribute('data-href') ?? '').split('#')[0].trim();
        const basename = href.includes('/') ? href.split('/').pop() ?? href : href;
        const isStyled = this.styledNoteBasenames.has(href) || this.styledNoteBasenames.has(basename);
        if (isStyled) link.classList.add('ffc-note-link');
        if (this.previewNoteBasenames.has(href) || this.previewNoteBasenames.has(basename)) {
          link.classList.add('ffc-note-preview-link');
        }

        const { color, icon } = isStyled ? this.noteLinkStyle(href, ctx.sourcePath) : {};
        if (color) (link as HTMLElement).style.setProperty('--ffc-note-link-color', color);
        else       (link as HTMLElement).style.removeProperty('--ffc-note-link-color');

        // Type icon prepended first, status second: prepend() always inserts
        // as the new first child, so the *later* call ends up leftmost —
        // this keeps status visually first, matching the `order: -1` used
        // for the same pairing in the CM6 Live Preview path (see build() in
        // note-link-view-plugin.ts).
        if (icon) {
          const svg = getIcon(icon);
          if (svg) prependIconSpan(link as HTMLElement, svg, 'ffc-link-icon');
        }
        const status = this.statusNoteMap.get(basename) ?? this.statusNoteMap.get(href);
        if (status) {
          const svg = statusSvg(status);
          if (svg) prependIconSpan(link as HTMLElement, svg);
        }
      });
    });

    this.registerEditorExtension(buildNoteLinkViewPlugin(this));
    this.registerEditorExtension(buildInlineTypedNote(this));
    this.registerEditorExtension(buildNoteTagViewPlugin(this));
    this.registerEditorExtension(buildNoteLinkStackPlugin(this));

    this.registerEvent(
      this.app.metadataCache.on('resolved', () => {
        this.buildStyledNoteSet();
        this.refreshNoteLinkStyles();
      })
    );

    // ── "Note from selection" context menu ───────────────────────────────────────
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor) => {
        const selection = editor.getSelection()?.trim();
        if (!selection) return;
        const types = this.settings.noteTypes;
        if (types.length === 0) return;

        const from = editor.getCursor('from');
        const to   = editor.getCursor('to');

        menu.addItem((item) => {
          item.setTitle('Note from selection').setIcon('box-select');
          const submenu = submenuOf(item);
          for (const noteType of types) {
            submenu.addItem((subItem) => {
              subItem.setTitle(noteType.name)
                .onClick(() => {
                  const current = this.settings.noteTypes.find((o) => o.id === noteType.id);
                  if (!current) { new Notice('Note type not found. Try reloading.'); return; }
                  const selIsUrl = isUrl(selection);
                  const routeToField = selIsUrl && !!current.urlFieldKey;
                  const titlePromise = selIsUrl && this.settings.fetchUrlTitles
                    ? fetchPageTitle(selection)
                    : null;
                  new NewNoteModal(
                    this.app, current,
                    async (title, fv, desc) => {
                      editor.replaceRange(`[[${title}]]`, from, to);
                      await this.createNote(current, title, fv, desc);
                    },
                    routeToField ? '' : selection,
                    routeToField ? selection : '',
                    titlePromise,
                  ).open();
                });
            });
          }
        });
      })
    );

    // ── "Mark as…" / "Unmark…" relation menu ───────────────────────────────────
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile) || file.extension !== 'md') return;
        if (!this.getNoteTypeForFile(file)) return;
        const relTypes = this.settings.relationTypes ?? [];
        if (relTypes.length === 0) return;
        const noteTypes = this.settings.noteTypes;
        const existing  = this.listRelationsForFile(file);

        menu.addItem((item) => {
          item.setTitle('Mark as…').setIcon('link');
          const relMenu = submenuOf(item);
          for (const rt of relTypes) {
            relMenu.addItem((relItem) => {
              relItem.setTitle(rt.name || 'Untitled relation');
              const typeMenu = submenuOf(relItem);
              typeMenu.addItem((i) => {
                i.setTitle('Any note…')
                  .onClick(() => this.pickRelationTarget(file, rt, this.app.vault.getMarkdownFiles()));
              });
              if (noteTypes.length > 0) typeMenu.addSeparator();
              for (const nt of noteTypes) {
                typeMenu.addItem((i) => {
                  i.setTitle(nt.name || 'Untitled note type')
                    .onClick(() => this.pickRelationTarget(file, rt, this.getNoteTypeFiles(nt)));
                });
              }
            });
          }
        });

        if (existing.length > 0) {
          menu.addItem((item) => {
            item.setTitle('Unmark…').setIcon('unlink');
            const unmarkMenu = submenuOf(item);
            for (const rel of existing) {
              unmarkMenu.addItem((i) => {
                i.setTitle(`${rel.label}: ${rel.targetFile ? rel.targetFile.basename : rel.linktext}`)
                  .onClick(() => { void this.removeRelation(file, rel); });
              });
            }
          });
        }
      })
    );

  }

  // ── Filtered Files Widget helpers ─────────────────────────────────────────────

  private widgetRibbonEl: HTMLElement | null = null;

  /** Add or remove the widget ribbon icon to match the current settings. */
  refreshWidgetRibbonIcon(): void {
    const shouldShow = this.settings.filteredWidgetEnabled && this.settings.filteredWidgetRibbon;
    if (shouldShow && !this.widgetRibbonEl) {
      this.widgetRibbonEl = this.addRibbonIcon(
        'file-sliders',
        'Open filtered files widget',
        () => this.activateWidgetView(),
      );
    } else if (!shouldShow && this.widgetRibbonEl) {
      this.widgetRibbonEl.remove();
      this.widgetRibbonEl = null;
    }
  }

  async activateWidgetView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(FFW_VIEW_TYPE)[0] ?? null;
    if (!leaf) {
      const newLeaf = workspace.getLeftLeaf(false);
      if (newLeaf) {
        await newLeaf.setViewState({ type: FFW_VIEW_TYPE, active: true });
        leaf = newLeaf;
      }
    }
    if (leaf) await workspace.revealLeaf(leaf);
  }

  refreshWidgetViews(): void {
    this.app.workspace.getLeavesOfType(FFW_VIEW_TYPE).forEach((leaf) => {
      if (leaf.view instanceof FilteredFilesWidgetView) leaf.view.render();
    });
  }

  // ── Filtered file commands ────────────────────────────────────────────────────

  registerFilterCommand(cmd: CommandSpec): void {
    if (this.registeredCommandIds.has(cmd.id)) return;
    const registered = this.addCommand({
      id: cmd.id,
      name: cmd.name,
      callback: () => {
        const current = this.settings.commands.find((c) => c.id === cmd.id);
        if (!current) { new Notice('Note types: command not found. Try reloading.'); return; }
        const files = this.getFilteredFiles(current);
        if (files.length === 0) { new Notice('Note types: no files match the current filters.'); return; }
        new FilteredFileModal(this.app, files).open();
      },
    });
    this.commandRefs[cmd.id] = registered;
    this.registeredCommandIds.add(cmd.id);
  }

  getFilteredFiles(cmd: CommandSpec): TFile[] {
    const fileTypes = (cmd.fileTypes || '').split(',')
      .map((e) => e.trim().toLowerCase().replace(/^\./, '')).filter(Boolean);
    const allFiles = fileTypes.length > 0
      ? this.app.vault.getFiles().filter((f) => fileTypes.includes(f.extension.toLowerCase()))
      : this.app.vault.getMarkdownFiles();
    if (!cmd.filters || cmd.filters.length === 0) return allFiles;
    return allFiles.filter((file) => {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
      const results = cmd.filters.map((f) => this.evaluateFilter(fm, f, file));
      return cmd.matchMode === 'all' ? results.every(Boolean) : results.some(Boolean);
    });
  }

  /** True when `file` is an instance of `noteType` (detection filters, else save folder). */
  fileMatchesNoteType(file: TFile, noteType: NoteType): boolean {
    const filters   = noteType.matchFilters ?? [];
    const matchMode = noteType.matchMode ?? 'all';
    if (filters.length > 0) {
      const fm = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
      const results = filters.map((f) => this.evaluateFilter(fm, f, file));
      return matchMode === 'all' ? results.every(Boolean) : results.some(Boolean);
    }
    if (noteType.saveFolder?.trim() && effectiveSaveLocation(noteType) === 'folder') {
      const prefix = noteType.saveFolder.trim().replace(/\/$/, '') + '/';
      return file.path.startsWith(prefix);
    }
    return false;
  }

  getNoteTypeFiles(noteType: NoteType): TFile[] {
    return this.app.vault.getMarkdownFiles().filter((file) => this.fileMatchesNoteType(file, noteType));
  }

  /** The first note type whose detection rules match `file`, or undefined. */
  getNoteTypeForFile(file: TFile): NoteType | undefined {
    return this.settings.noteTypes.find((nt) => this.fileMatchesNoteType(file, nt));
  }

  evaluateFilter(fm: Record<string, unknown>, filter: { key: string; operator: string; value: string }, file?: TFile): boolean {
    const { key, operator, value } = filter;
    if (operator === 'in_folder' || operator === 'not_in_folder') {
      if (!file) return true;
      const folder   = value.trim().replace(/\/$/, '');
      const inFolder = file.path.startsWith(folder + '/') || file.path === folder;
      return operator === 'in_folder' ? inFolder : !inFolder;
    }
    if (!key?.trim()) return true;
    const raw = fm[key];
    switch (operator) {
      case 'exists':     return raw !== undefined && raw !== null && raw !== '';
      case 'equals':     return Array.isArray(raw) ? (raw as unknown[]).map(stringifyFrontmatterValue).includes(value) : stringifyFrontmatterValue(raw) === value;
      case 'not_equals': return Array.isArray(raw) ? !(raw as unknown[]).map(stringifyFrontmatterValue).includes(value) : stringifyFrontmatterValue(raw) !== value;
      case 'contains':   return Array.isArray(raw)
        ? (raw as unknown[]).some((v) => stringifyFrontmatterValue(v).toLowerCase().includes(value.toLowerCase()))
        : stringifyFrontmatterValue(raw).toLowerCase().includes(value.toLowerCase());
      default: return true;
    }
  }

  // ── Relations ─────────────────────────────────────────────────────────────────

  /** Open the note picker for a relation, then write the relation on both notes. */
  pickRelationTarget(source: TFile, rt: RelationType, candidates: TFile[]): void {
    const files = candidates.filter((f) => f.path !== source.path);
    if (files.length === 0) {
      new Notice('No notes available to relate to.');
      return;
    }
    const { forwardName } = resolvedRelation(rt);
    new RelationTargetModal(this.app, files, forwardName, (target) => {
      void this.addRelation(source, target, rt);
    }).open();
  }

  /** Add a link to `target` under `key` in `file`'s frontmatter. Returns true if written. */
  private async writeRelationLink(file: TFile, key: string, target: TFile): Promise<boolean> {
    let added = false;
    await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
      const entries = toEntryArray(fm[key]);
      if (entries.some((e) => linkResolvesTo(this.app, e, file.path, target))) return;
      entries.push(relationLinkText(this.app, target, file.path));
      fm[key] = collapseEntries(entries);
      added = true;
    });
    return added;
  }

  /** Write the relation on both notes. Reports which sides it actually wrote, so a caller can undo exactly that. */
  async addRelation(source: TFile, target: TFile, rt: RelationType): Promise<RelationSides> {
    const { forwardKey, reverseKey } = resolvedRelation(rt);
    if (!forwardKey) {
      new Notice('This relation type has no frontmatter key set.');
      return { forward: false, reverse: false };
    }
    const forward = await this.writeRelationLink(source, forwardKey, target);
    const reverse = await this.writeRelationLink(target, reverseKey, source);
    new Notice(
      forward || reverse
        ? `Related: ${source.basename} → ${target.basename}`
        : 'Already related.',
    );
    return { forward, reverse };
  }

  /** Remove `target` from `key` in `file`'s frontmatter. Returns true if a link was removed. */
  private async removeRelationLink(file: TFile, key: string, target: TFile): Promise<boolean> {
    let removed = false;
    await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
      if (!(key in fm)) return;
      const entries = toEntryArray(fm[key]);
      const kept = entries.filter((e) => !linkResolvesTo(this.app, e, file.path, target));
      if (kept.length === entries.length) return;
      removed = true;
      const collapsed = collapseEntries(kept);
      if (collapsed === undefined) delete fm[key];
      else fm[key] = collapsed;
    });
    return removed;
  }

  /** Whether `file`'s frontmatter holds a link to `target` under `key`. */
  hasRelationLink(file: TFile, key: string, target: TFile): boolean {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    return toEntryArray(fm?.[key]).some((e) => linkResolvesTo(this.app, e, file.path, target));
  }

  /** Write just the given sides of a relation (used to redo, or to undo a removal). */
  async writeRelationSides(source: TFile, target: TFile, rt: RelationType, sides: RelationSides): Promise<void> {
    const { forwardKey, reverseKey } = resolvedRelation(rt);
    if (sides.forward) await this.writeRelationLink(source, forwardKey, target);
    if (sides.reverse) await this.writeRelationLink(target, reverseKey, source);
  }

  /** Remove just the given sides of a relation, leaving any other link between the notes alone. */
  async removeRelationSides(source: TFile, target: TFile, rt: RelationType, sides: RelationSides): Promise<void> {
    const { forwardKey, reverseKey } = resolvedRelation(rt);
    if (sides.forward) await this.removeRelationLink(source, forwardKey, target);
    if (sides.reverse) await this.removeRelationLink(target, reverseKey, source);
  }

  /** Every relation entry in `file`'s frontmatter, across all relation types. */
  listRelationsForFile(file: TFile): RelationRef[] {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm) return [];
    const out: RelationRef[] = [];
    const seen = new Set<string>();
    const scan = (
      ownKey: string, otherKey: string, label: string, direction: 'forward' | 'reverse',
    ): void => {
      if (!ownKey) return;
      for (const raw of toEntryArray(fm[ownKey])) {
        const linktext = stripLinktext(raw);
        if (!linktext) continue;
        const targetFile = resolveLinktext(this.app, raw, file.path);
        const dedupe = `${ownKey}::${targetFile ? targetFile.path : linktext.toLowerCase()}`;
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        out.push({ ownKey, otherKey, label, direction, linktext, targetFile });
      }
    };
    for (const rt of this.settings.relationTypes ?? []) {
      const { forwardKey, reverseKey, forwardName, reverseName, symmetric } = resolvedRelation(rt);
      scan(forwardKey, reverseKey, forwardName, 'forward');
      if (!symmetric) scan(reverseKey, forwardKey, reverseName, 'reverse');
    }
    return out;
  }

  async removeRelation(file: TFile, rel: RelationRef): Promise<void> {
    const removeFrom = async (f: TFile, key: string, matchTarget: TFile | null, literal: string): Promise<void> => {
      await this.app.fileManager.processFrontMatter(f, (fm: Record<string, unknown>) => {
        if (!(key in fm)) return;
        const kept = toEntryArray(fm[key]).filter((e) =>
          matchTarget
            ? !linkResolvesTo(this.app, e, f.path, matchTarget)
            : stripLinktext(e).toLowerCase() !== literal.toLowerCase(),
        );
        const collapsed = collapseEntries(kept);
        if (collapsed === undefined) delete fm[key];
        else fm[key] = collapsed;
      });
    };
    await removeFrom(file, rel.ownKey, rel.targetFile, rel.linktext);
    if (rel.targetFile) await removeFrom(rel.targetFile, rel.otherKey, file, file.basename);
    new Notice('Relation removed.');
  }

  // ── Note type commands ────────────────────────────────────────────────────────

  registerNoteTypeCommand(noteType: NoteType): void {
    const cmdId = `ffc-notetype-${noteType.commandSlug}`;
    if (this.registeredCommandIds.has(cmdId)) return;
    const registered = this.addCommand({
      id: cmdId,
      name: `Create new ${noteType.name}`,
      callback: () => {
        const current = this.settings.noteTypes.find((o) => o.id === noteType.id);
        if (!current) { new Notice('Note type not found. Try reloading.'); return; }
        new NewNoteModal(this.app, current, async (title, fieldValues, description) => {
          await this.createNote(current, title, fieldValues, description);
        }
        ).open();
      },
    });
    this.commandRefs[cmdId] = registered;
    this.registeredCommandIds.add(cmdId);
  }

  registerFindCommand(noteType: NoteType): void {
    const cmdId = `ffc-notetype-${noteType.commandSlug}-find`;
    if (this.registeredCommandIds.has(cmdId)) return;
    const registered = this.addCommand({
      id: cmdId,
      name: `Find ${noteType.name}`,
      callback: () => {
        const current = this.settings.noteTypes.find((o) => o.id === noteType.id);
        if (!current) { new Notice('Note types: note type not found. Try reloading.'); return; }
        const files = this.getNoteTypeFiles(current);
        if (files.length === 0) { new Notice('Note types: no files match this note type.'); return; }
        new FilteredFileModal(this.app, files, current.name).open();
      },
    });
    this.commandRefs[cmdId] = registered;
    this.registeredCommandIds.add(cmdId);
  }

  /**
   * Carry a note type's user-bound hotkeys over to its new command IDs when its
   * slug is healed on load. Obsidian keys custom hotkeys by command ID, which is
   * fixed once a command is registered, so without this the bindings would point
   * at an ID that no longer exists. Called before the commands are registered, so
   * there is nothing to unregister — only the stored hotkey map to update.
   */
  private migrateCommandHotkeys(oldSlug: string, newSlug: string): void {
    try {
      const hkm    = hotkeyManager(this.app);
      const custom = hkm?.customKeys;
      if (!custom) return;
      let changed = false;
      for (const suffix of ['', '-find']) {
        const oldId = `ffc-notetype-${oldSlug}${suffix}`;
        const newId = `ffc-notetype-${newSlug}${suffix}`;
        const keys  = custom[oldId];
        if (keys && keys.length && !custom[newId]) {
          custom[newId] = keys;
          delete custom[oldId];
          changed = true;
        }
      }
      if (changed) hkm.save?.();
    } catch { /* a private-API shape change here must not break loading */ }
  }

  private registerNewNoteCommand(): void {
    this.addCommand({
      id: 'ffc-new-note',
      name: 'New note',
      callback: () => this.openNewNoteModal(async (noteType, title, fv, desc) => {
        await this.createNote(noteType, title, fv, desc);
      }),
    });

    this.addCommand({
      id: 'ffc-create-note-type',
      name: 'Create note type',
      callback: () => this.openCreateNoteTypeModal(),
    });

    this.addCommand({
      id: 'ffc-create-typed-note-inline',
      name: 'Create typed note inline',
      editorCallback: (editor) => { startInlineTypedNote(this, editor); },
    });

    this.addCommand({
      id: 'ffc-new-note-from-selection',
      name: 'New note from selection',
      editorCallback: (editor) => {
        const selection = editor.getSelection()?.trim() ?? '';
        const selectionIsUrl = selection !== '' && isUrl(selection);
        const from = editor.getCursor('from');
        const to   = editor.getCursor('to');
        const replaceWithLink = async (title: string) => {
          editor.replaceRange(`[[${title}]]`, from, to);
        };
        // Routing is decided against the first (default-selected) type; the
        // combined modal re-routes if the user switches to a type with its own
        // URL field.
        const routeToField = selectionIsUrl && !!this.settings.noteTypes[0]?.urlFieldKey;
        const initialTitle = routeToField ? '' : selection;
        const urlSelection = selectionIsUrl ? selection : '';
        const titlePromise = selectionIsUrl && this.settings.fetchUrlTitles
          ? fetchPageTitle(selection)
          : null;
        this.openNewNoteModal(async (noteType, title, fv, desc) => {
          await replaceWithLink(title);
          await this.createNote(noteType, title, fv, desc);
        }, initialTitle, urlSelection, titlePromise);
      },
    });

    // Note: we deliberately do NOT push this command into the text-formatting-toolbar
    // plugin ourselves. That toolbar's external-command registry is owned by Commander,
    // which manages it with setCommands() (a full replace) — an uncoordinated addCommand()
    // here produces a toolbar button that Commander wipes on its next sync and that the
    // user cannot remove or reorder from any settings UI. Anyone who wants
    // "New note from selection" on the floating toolbar can add the regular
    // `filtered-file-commands:ffc-new-note-from-selection` command via Commander's
    // "Text Toolbar" tab. The editor context menu ("Note from selection") also covers this.
  }

  // ── File creation ─────────────────────────────────────────────────────────────

  /** Open the Create note type dialog; `done` receives the new type, or null if dismissed. */
  openCreateNoteTypeModal(done?: (created: NoteType | null) => void): void {
    let created: NoteType | null = null;
    const modal = new CreateNoteTypeModal(this.app, this, async (values) => {
      const noteType = await this.createNoteType(values.name, {
        ...values, description: values.description || undefined,
      });
      created = noteType;
      new Notice(`Created note type "${noteType.name}".`);
    });
    modal.onClosed = () => done?.(created);
    modal.open();
  }

  /**
   * Open the New note dialog with an add-type button. With no note types yet,
   * it first asks the user to create one.
   */
  openNewNoteModal(
    onSubmit: (noteType: NoteType, title: string, fieldValues: Record<string, string>, description: string) => void | Promise<void>,
    initialTitle = '',
    urlSelection = '',
    titlePromise: Promise<string | null> | null = null,
    onDismiss?: () => void,
    initialType?: NoteType,
  ): void {
    const types = this.settings.noteTypes;
    if (types.length === 0) {
      this.openCreateNoteTypeModal((created) => {
        if (created) this.openNewNoteModal(onSubmit, initialTitle, urlSelection, titlePromise, onDismiss, initialType);
        else onDismiss?.();
      });
      return;
    }
    const modal = new CombinedNewNoteModal(this.app, types, onSubmit, initialTitle, urlSelection, titlePromise, initialType);
    modal.onAddType = (done) => this.openCreateNoteTypeModal(done);
    if (onDismiss) modal.onDismiss = onDismiss;
    modal.open();
  }

  /** Build a note type with defaults, persist it and register its command. */
  async createNoteType(name: string, overrides: Partial<NoteType> = {}): Promise<NoteType> {
    const noteType = buildNoteType(name, this.settings.noteTypes, overrides);
    await this.addNoteType(noteType);
    return noteType;
  }

  /** Persist a new note type and register its command; rolls back if saving fails. */
  async addNoteType(noteType: NoteType): Promise<void> {
    this.settings.noteTypes.push(noteType);
    try {
      await this.saveSettings();
    } catch (err) {
      this.settings.noteTypes.pop();
      throw err;
    }
    this.registerNoteTypeCommand(noteType);
  }

  /** Folder a new note of this type goes in, following the type's save location. */
  resolveSaveFolder(noteType: NoteType): string {
    const folder = noteType.saveFolder?.trim().replace(/\/$/, '') ?? '';
    const location = effectiveSaveLocation(noteType);
    if (location === 'current') {
      const parent = this.app.workspace.getActiveFile()?.parent;
      return parent && !parent.isRoot() ? parent.path : '';
    }
    return location === 'folder' ? folder : '';
  }

  async createNote(
    noteType: NoteType,
    title: string,
    fieldValues: Record<string, string> = {},
    description = '',
  ): Promise<TFile | null> {
    const saveFolder = this.resolveSaveFolder(noteType);
    const filePath   = saveFolder ? `${saveFolder}/${title}.md` : `${title}.md`;

    if (this.app.vault.getAbstractFileByPath(filePath)) {
      new Notice(`A file named "${title}" already exists at that location.`);
      return null;
    }

    let content = '';
    if (noteType.templatePath) {
      const tplFile = this.app.vault.getAbstractFileByPath(noteType.templatePath);
      if (tplFile instanceof TFile) {
        content = await this.app.vault.read(tplFile);
      } else {
        new Notice(`Template not found: ${noteType.templatePath}`);
      }
    }

    const now = new Date();
    content = content
      .replace(/\{\{title\}\}/gi, title)
      .replace(/\{\{date\}\}/gi, now.toISOString().split('T')[0])
      .replace(/\{\{time\}\}/gi, now.toTimeString().split(' ')[0]);

    content = this.injectFieldsIntoContent(content, noteType, fieldValues);
    if (description.trim()) {
      content = this.appendDescriptionToContent(content, description.trim());
    }

    if (saveFolder && !this.app.vault.getAbstractFileByPath(saveFolder)) {
      try { await this.app.vault.createFolder(saveFolder); } catch { /* race: already exists */ }
    }

    try {
      const newFile = await this.app.vault.create(filePath, content);
      const notice = new Notice('', 6000);
      const frag = notice.messageEl.createSpan();
      frag.appendText('Created: ');
      const link = frag.createEl('a', { text: title, href: '#', cls: 'ffc-notice-link' });
      link.addEventListener('click', (e) => {
        e.preventDefault();
        void this.app.workspace.getLeaf(false).openFile(newFile);
        notice.hide();
      });
      return newFile;
    } catch (err) {
      new Notice(`Failed to create file: ${(err as Error).message}`);
      return null;
    }
  }

  private injectFieldsIntoContent(
    content: string,
    noteType: NoteType,
    fieldValues: Record<string, string>,
  ): string {
    const fields = (noteType.fields ?? []).filter((f) => f.key?.trim());
    if (fields.length === 0) return content;
    for (const field of fields) {
      const raw = (fieldValues[field.key] ?? '').trim();
      if (!raw) continue;
      if (field.type === 'list') {
        const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
        content = this.upsertListInFrontmatter(content, field.key, items);
      } else {
        content = this.upsertTextInFrontmatter(content, field.key, raw);
      }
    }
    return content;
  }

  private appendDescriptionToContent(content: string, description: string): string {
    const fmMatch = content.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/);
    if (fmMatch) {
      const fmEnd = fmMatch.index! + fmMatch[0].length;
      const body  = content.slice(fmEnd);
      if (body.trim()) {
        return content.trimEnd() + '\n\n' + description + '\n';
      } else {
        return content.slice(0, fmEnd) + '\n' + description + '\n';
      }
    } else {
      return content.trim() ? content.trimEnd() + '\n\n' + description + '\n' : description + '\n';
    }
  }

  private keyBlockRegex(esc: string): RegExp {
    return new RegExp(`^${esc}:[^\\n]*((?:\\r?\\n  - [^\\r\\n]*)*)`, 'm');
  }

  private upsertListInFrontmatter(content: string, key: string, newItems: string[]): string {
    if (!newItems.length) return content;
    content = this.ensureFrontmatter(content);
    const esc      = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const yamlItem = (i: string): string => /^\[\[.*\]\]$/.test(i) ? `"${i}"` : i;

    const inlineRe = new RegExp(`(^${esc}:\\s*\\[)([^\\]]*)(\\])`, 'm');
    if (inlineRe.test(content)) {
      return content.replace(inlineRe, (_, open, body, close) => {
        const existing = (body as string).split(',').map((s: string) => s.trim()).filter(Boolean);
        const merged   = [...new Set([...existing, ...newItems])];
        return `${open}${merged.map(yamlItem).join(', ')}${close}`;
      });
    }

    const blockRe = this.keyBlockRegex(esc);
    const m       = content.match(blockRe);
    if (m) {
      const blockPart = m[1];
      let existing: string[] = [];
      if (blockPart.trim()) {
        existing = [...blockPart.matchAll(/- ([^\r\n]+)/g)].map((x) => x[1].trim());
      } else {
        const scalarVal = m[0].replace(new RegExp(`^${esc}:\\s*`), '').trim();
        if (scalarVal) existing = [scalarVal];
      }
      const merged      = [...new Set([...existing, ...newItems])];
      const replacement = `${key}:\n` + merged.map((i) => `  - ${yamlItem(i)}`).join('\n');
      return content.replace(blockRe, replacement);
    }

    return content.replace(/^(---\r?\n)/, `$1${key}: [${newItems.map(yamlItem).join(', ')}]\n`);
  }

  private upsertTextInFrontmatter(content: string, key: string, value: string): string {
    content = this.ensureFrontmatter(content);
    const esc       = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const yamlValue = /^\[\[.*\]\]$/.test(value) ? `"${value}"` : value;
    const blockRe   = this.keyBlockRegex(esc);
    if (blockRe.test(content)) {
      return content.replace(blockRe, `${key}: ${yamlValue}`);
    }
    return content.replace(/^(---\r?\n)/, `$1${key}: ${yamlValue}\n`);
  }

  private ensureFrontmatter(content: string): string {
    if (/^---\r?\n/.test(content)) return content;
    return `---\n---\n\n${content}`;
  }

  // ── Template helpers ──────────────────────────────────────────────────────────

  /**
   * Where Obsidian reads templates from: this plugin's override, else the core
   * Templates plugin's folder, else Templater's. Empty when none is configured;
   * "/" means the vault root.
   */
  getTemplatesFolder(): string {
    if (this.settings.templatesFolder) return this.settings.templatesFolder;
    try {
      const core = corePlugins(this.app)?.plugins?.['templates'];
      if (core?.enabled) {
        const options = (core.instance as { options?: { folder?: string } } | undefined)?.options;
        return options?.folder ?? '';
      }
    } catch { /* ignore */ }
    const templater = communityPluginSettings(this.app, 'templater-obsidian')?.templates_folder;
    return typeof templater === 'string' ? templater : '';
  }

  /** Folder new templates go in, without surrounding slashes. '' is the vault root; defaults to "Templates" when none is configured. */
  getNewTemplateFolder(): string {
    const configured = this.getTemplatesFolder();
    return configured ? configured.replace(/^\/+|\/+$/g, '') : 'Templates';
  }

  /** Creates an empty template note in the templates folder (making the folder if needed). */
  async createTemplateFile(rawName: string): Promise<TFile> {
    const name = rawName.trim().replace(/\.md$/i, '');
    if (!name) throw new Error('Enter a name for the template.');
    if (/[\\/:*?"<>|]/.test(name)) throw new Error('Template names cannot contain \\ / : * ? " < > |');
    if (name.startsWith('.') || name.endsWith('.')) throw new Error('Template names cannot start or end with a dot.');

    const folder = this.getNewTemplateFolder();
    if (folder && !this.app.vault.getFolderByPath(folder)) await this.app.vault.createFolder(folder);

    const path = folder ? `${folder}/${name}.md` : `${name}.md`;
    if (this.app.vault.getAbstractFileByPath(path)) throw new Error(`"${path}" already exists.`);
    return this.app.vault.create(path, '');
  }

  getTemplateFiles(): TFile[] {
    const folder = this.getTemplatesFolder().replace(/^\/+|\/+$/g, '');
    const allMd  = this.app.vault.getMarkdownFiles();
    if (!folder) return allMd;
    return allMd.filter((f) => f.path.startsWith(folder + '/'));
  }

  // ── Persistence ───────────────────────────────────────────────────────────────

  async loadSettings(): Promise<void> {
    const raw = ((await this.loadData()) ?? {}) as Record<string, unknown>;
    if (raw.noteTypes === undefined && Array.isArray(raw.objectTypes)) {
      raw.noteTypes = raw.objectTypes;
    }
    delete raw.objectTypes;

    this.settings = Object.assign({}, DEFAULT_SETTINGS, raw);
    // Object.assign is shallow: when data.json omits a key the value is still the
    // shared DEFAULT_SETTINGS reference. Detach the ones we mutate in place.
    if (this.settings.relationTypes === DEFAULT_SETTINGS.relationTypes) this.settings.relationTypes = [];
    if (!this.settings.noteTypes)                     this.settings.noteTypes = [];
    if (this.settings.templatesFolder === undefined)  this.settings.templatesFolder = '';
    if (this.settings.triggerKey === undefined)       this.settings.triggerKey = '';
    if (!Array.isArray(this.settings.ffwSections))   this.settings.ffwSections = [];
    if (this.settings.ffwDisplayNameKey === undefined) this.settings.ffwDisplayNameKey = '';

    this.settings.ffwSections = this.settings.ffwSections.filter((s) =>
      s && typeof s === 'object' &&
      typeof s.id === 'string' && typeof s.title === 'string' &&
      Array.isArray(s.filters) && !!s.sort
    );

    const takenSlugs = new Set(
      this.settings.noteTypes.filter((o) => o.commandSlug).map((o) => o.commandSlug)
    );

    let needsSave = false;
    for (const obj of this.settings.noteTypes) {
      if (!obj.fields)                           { obj.fields = [];         needsSave = true; }
      if (!obj.matchFilters)                     { obj.matchFilters = [];   needsSave = true; }
      if (!obj.matchMode)                        { obj.matchMode = 'all';   needsSave = true; }
      if (obj.enableFindCommand === undefined)   { obj.enableFindCommand = false; needsSave = true; }
      if (obj.showInTriggerMenu === undefined)   { obj.showInTriggerMenu = false; needsSave = true; }
      if (obj.styledLinks === undefined)         { obj.styledLinks = false; needsSave = true; }
      if (obj.showLinkIcon === undefined)        { obj.showLinkIcon = false; needsSave = true; }
      if (!obj.previewFields)                    { obj.previewFields = [];  needsSave = true; }
      if (!obj.canvasFields)                     { obj.canvasFields = [];   needsSave = true; }
      if (!obj.imageKey)                         { obj.imageKey = '';       needsSave = true; }
      if (obj.showImageInPreview === undefined)  { obj.showImageInPreview = false; needsSave = true; }

      if (!obj.commandSlug) {
        obj.commandSlug = uniqueCommandSlug(obj.name, takenSlugs);
        takenSlugs.add(obj.commandSlug);
        needsSave = true;
      } else if (obj.commandSlug !== nameToCommandSlug(obj.name)) {
        // Keep the command slug in step with the current name. Obsidian command
        // IDs are immutable once registered and hotkeys are keyed by that ID, so
        // a rename would otherwise strand the slug (and the old warning about it).
        // This runs before onload() registers the commands, so healing here just
        // means moving any bound hotkeys across to the fresh ID. Free the current
        // slug before searching so a name whose base is taken by a *different*
        // type keeps its existing `-N` suffix instead of being rewritten (and
        // re-saved) on every load.
        takenSlugs.delete(obj.commandSlug);
        const slug = uniqueCommandSlug(obj.name, takenSlugs);
        if (slug !== obj.commandSlug) {
          this.migrateCommandHotkeys(obj.commandSlug, slug);
          obj.commandSlug = slug;
          needsSave = true;
        }
        takenSlugs.add(obj.commandSlug);
      }
    }

    if (ensureRelationTypes(this.settings)) needsSave = true;

    if (needsSave) await this.saveSettings();
  }

  async saveSettings(): Promise<void> { await this.saveData(this.settings); }

  // ── Note link styling ─────────────────────────────────────────────────────────

  buildStyledNoteSet(): void {
    this.styledNoteBasenames  = new Set();
    this.styledNotePaths      = new Set();
    this.styledNoteColors     = new Map();
    this.styledNoteIcons      = new Map();
    this.previewNoteBasenames = new Set();
    this.previewNotePaths     = new Set();
    this.statusNoteMap        = new Map();
    for (const noteType of this.settings.noteTypes) {
      const hasPreview = (noteType.previewFields ?? []).length > 0;
      if (!noteType.styledLinks && !hasPreview && !noteType.showStatusInLinks) continue;
      for (const file of this.getNoteTypeFiles(noteType)) {
        if (noteType.styledLinks) {
          this.styledNoteBasenames.add(file.basename);
          this.styledNotePaths.add(file.path);
          const color = noteType.linkColor?.trim();
          // Keyed by path only: the colour is resolved against the link's actual
          // target (see noteLinkColor), so a basename shared by another note
          // doesn't borrow this type's colour.
          if (color) this.styledNoteColors.set(file.path, color);
          const icon = noteType.showLinkIcon ? noteType.linkIcon?.trim() : '';
          if (icon) this.styledNoteIcons.set(file.path, icon);
        }
        if (hasPreview) {
          this.previewNoteBasenames.add(file.basename);
          this.previewNotePaths.add(file.path);
        }
        if (noteType.showStatusInLinks) {
          const raw: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.['status'];
          if (typeof raw === 'string' && VALID_STATUSES.has(raw)) {
            this.statusNoteMap.set(file.basename, raw);
          }
        }
      }
    }
  }

/**
   * Link colour and icon for a wikilink, resolved against its *actual*
   * target file (once, shared between both) so a basename shared with
   * another note can't borrow this type's styling. Empty when the target
   * isn't a styled note.
   */
  noteLinkStyle(linkpath: string, sourcePath = ''): { color?: string; icon?: string } {
    if (!linkpath || (this.styledNoteColors.size === 0 && this.styledNoteIcons.size === 0)) return {};
    const dest = this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
    if (!dest) return {};
    return { color: this.styledNoteColors.get(dest.path), icon: this.styledNoteIcons.get(dest.path) };
  }

  /** Convenience wrapper around `noteLinkStyle()` for color-only call sites. */
  noteLinkColor(linkpath: string, sourcePath = ''): string | undefined {
    return this.noteLinkStyle(linkpath, sourcePath).color;
  }

  /** Convenience wrapper around `noteLinkStyle()` for icon-only call sites. */
  noteLinkIcon(linkpath: string, sourcePath = ''): string | undefined {
    return this.noteLinkStyle(linkpath, sourcePath).icon;
  }

  refreshNoteLinkStyles(): void {
    document.querySelectorAll('a.internal-link[data-href]').forEach((link) => {
      const href      = (link.getAttribute('data-href') ?? '').split('#')[0].trim();
      const basename  = href.includes('/') ? href.split('/').pop() ?? href : href;
      const isStyled  = this.styledNoteBasenames.has(href)  || this.styledNoteBasenames.has(basename);
      const isPreview = this.previewNoteBasenames.has(href)  || this.previewNoteBasenames.has(basename);
      (link as HTMLElement).classList.toggle('ffc-note-link',         isStyled);
      (link as HTMLElement).classList.toggle('ffc-note-preview-link', isPreview);
      const color = isStyled ? this.noteLinkColor(href) : undefined;
      if (color) (link as HTMLElement).style.setProperty('--ffc-note-link-color', color);
      else       (link as HTMLElement).style.removeProperty('--ffc-note-link-color');
    });

    // Nudge every open editor so the CM6 view plugin rebuilds decorations for
    // links the caret is currently inside (it otherwise waits for the next edit).
    this.app.workspace.iterateAllLeaves((leaf) => {
      const cm = (leaf.view as { editor?: { cm?: { dispatch: (spec: unknown) => void } } }).editor?.cm;
      cm?.dispatch({ effects: refreshNoteLinkStylesEffect.of(null) });
    });
  }
}

export default FilteredFileCommandsPlugin;
