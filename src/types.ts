// ─── Shared TypeScript interfaces ─────────────────────────────────────────────

export interface FilterSpec {
  key: string;
  operator: 'equals' | 'not_equals' | 'contains' | 'exists' | 'in_folder' | 'not_in_folder';
  value: string;
}

export interface NoteField {
  key: string;
  label: string;
  type: 'text' | 'list';
}

export interface PreviewField {
  key: string;
  label: string;
}

export interface CanvasField {
  key: string;
  label: string;
}

export interface NoteType {
  id: string;
  commandSlug: string;
  name: string;
  description?: string;
  templatePath: string;
  saveFolder: string;
  /**
   * Where new notes of this type are created: the vault root, the folder of the
   * active file, or `saveFolder`. Undefined means `folder` when `saveFolder` is
   * set and `vault` otherwise (the behaviour before this option existed).
   */
  saveLocation?: 'vault' | 'current' | 'folder';
  fields: NoteField[];
  /**
   * Key of the creation field that receives a highlighted URL when a note of
   * this type is created from a selection. When set and the selection is a bare
   * URL, the URL is written into this field instead of becoming the title.
   */
  urlFieldKey?: string;
  matchFilters: FilterSpec[];
  matchMode: 'all' | 'any';
  enableFindCommand: boolean;
  showInTriggerMenu: boolean;
  /**
   * Optional tag (no leading `#`) that marks a line as a candidate note of this
   * type. The tag is recoloured with `linkColor` in the editor, and the icon shown
   * on hover opens the New note dialog to create the note and replace the line
   * with a link to it.
   */
  tag?: string;
  styledLinks?: boolean;
  /**
   * Optional CSS colour (any valid CSS colour string, typically a hex value)
   * applied to inline links of this type when `styledLinks` is on. The text
   * takes this colour and the pill background is a translucent tint of it.
   * Blank / undefined falls back to the theme's default tag colours.
   */
  linkColor?: string;
  /**
   * Lucide icon id (as returned by Obsidian's `getIconIds()`, e.g.
   * `lucide-check-circle`) assignable to this note type. Only shown on
   * styled links when `showLinkIcon` is also on.
   */
  linkIcon?: string;
  /** Toggles whether `linkIcon` is displayed on styled links of this type. */
  showLinkIcon?: boolean;
  showStatusInLinks?: boolean;
  previewFields: PreviewField[];
  canvasFields: CanvasField[];
  imageKey?: string;
  showImageInPreview?: boolean;
  /** How the key image sits on a canvas card too short for it: `fill` crops it (the default), `fit` shows it whole. */
  canvasImageFit?: 'fit' | 'fill';
}

export interface RelationType {
  /** Stable id. The built-in generic relation is always `'related-to'`. */
  id: string;
  /** Forward label, e.g. "Related to", "Blocks". */
  name: string;
  /** Frontmatter key written on the note you mark (the source), e.g. "related_to". */
  frontmatterKey: string;
  /**
   * Reverse label shown from the target's side, e.g. "Blocked by". Blank means
   * the relation reads the same both ways (falls back to `name` at use time).
   */
  reverseName: string;
  /**
   * Frontmatter key written on the target note. Blank means reuse
   * `frontmatterKey` (symmetric relation).
   */
  reverseKey: string;
  /** True only for the built-in "Related to" relation; blocks deletion. */
  builtin?: boolean;
}

export interface CommandSpec {
  id: string;
  name: string;
  matchMode: 'all' | 'any';
  filters: FilterSpec[];
  fileTypes?: string;
}

// ─── Filtered Files Widget filter types ───────────────────────────────────────

export interface FfwTagFilter {
  type: 'tag';
  tag: string;
  include: boolean;
}

export interface FfwFrontmatterFilter {
  type: 'frontmatter';
  key: string;
  value: string;
  comparison: 'equals' | 'not-equals' | 'contains' | 'exists';
}

export interface FfwPathFilter {
  type: 'path';
  pattern: string;
  matchMode: 'starts-with' | 'ends-with' | 'equals' | 'contains';
  negate: boolean;
}

export interface FfwNameFilter {
  type: 'name';
  pattern: string;
  matchMode: 'contains' | 'starts-with' | 'ends-with' | 'regex';
  caseSensitive: boolean;
  negate: boolean;
}

export type FfwFilter = FfwTagFilter | FfwFrontmatterFilter | FfwPathFilter | FfwNameFilter;
export type FfwFilterType = FfwFilter['type'];

export interface FfwSort {
  field: string;
  frontmatterKey?: string;
}

export interface FfwSection {
  id: string;
  title: string;
  filters: FfwFilter[];
  sort: FfwSort;
  collapsed: boolean;
  maxResults: number;
}

export interface PluginSettings {
  commands: CommandSpec[];
  filteredCommandsEnabled: boolean;
  filteredWidgetEnabled: boolean;
  filteredWidgetRibbon: boolean;
  noteTypes: NoteType[];
  relationTypes: RelationType[];
  templatesFolder: string;
  triggerKey: string;
  fetchUrlTitles: boolean;
  stackNoteLinks: boolean;
  ffwSections: FfwSection[];
  ffwDisplayNameKey: string;
}
